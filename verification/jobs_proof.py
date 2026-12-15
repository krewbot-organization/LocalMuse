"""One schedule ID and one background pass instance. See jobs_scope.md."""

from collections import namedtuple
from z3 import And, Or, Not, Implies, If, Int, Bool, BoolVal, IntVal, simplify

S = namedtuple(
    "S",
    "seq owner revision snapshot accepted tries resumed exists task paused future started owed first stopped",
)
zero = S(*([IntVal(0)] * 7 + [BoolVal(False)] * 8))


def state():
    return S(*(Int("job_" + k) if i < 7 else Bool("job_" + k) for i, k in enumerate(S._fields)))


def inv(s):
    return And(
        s.seq >= 0,
        s.revision >= 0,
        s.accepted >= 0,
        s.accepted <= s.seq,
        s.tries >= 0,
        s.tries <= 2,
        s.tries == s.resumed,
        Implies(Not(s.owed), s.tries == 0),
        Implies(s.owed, And(s.exists, s.task, Or(s.stopped, s.owner != 0))),
        Implies(s.started, s.owner != 0),
        Or(
            s.owner == 0,
            And(s.owner == s.seq, s.owner > s.accepted, s.exists, s.task, s.snapshot == s.revision),
        ),
    )


def choose(cond, a, b):
    return S(*(If(cond, x, y) for x, y in zip(a, b)))


def step(s, n, r, more, mutant=""):
    # more abstracts nextRun != undefined. r names the callback's run object.
    live = s.owner != 0
    current = And(live, Or(r == s.owner, mutant == "id-only"))
    idle = s._replace(owner=0, started=False)
    clean = idle._replace(owed=False, tries=0, resumed=0)
    gone = clean._replace(exists=False, future=False)
    finished = choose(And(s.owed, Not(s.future), Not(s.paused), Not(more)), gone, clean)

    def queue(t):
        return t._replace(seq=t.seq + 1, owner=t.seq + 1, snapshot=t.revision, started=False)

    if n in ("create", "reminder"):
        return And(Not(s.exists), s.revision == 0), s._replace(
            exists=True, revision=1, task=n == "create", first=n == "create", future=True
        )
    if n == "delete":
        return s.exists, gone
    if n == "edit":
        return And(s.exists, s.task, Or(more, s.paused)), clean._replace(
            revision=s.revision + 1, first=True, future=more
        )
    if n == "pause":
        return And(s.exists, Not(s.paused)), choose(And(live, Not(s.started)), clean, s)._replace(paused=True)
    if n == "unpause":
        return And(s.exists, s.paused), s._replace(paused=False, future=True)
    if n == "manual":
        return And(s.exists, s.task), choose(live, s, queue(s))
    if n == "fire":
        t = s._replace(future=more, owed=s.task, tries=If(And(live, mutant != "reset"), s.tries, 0))
        return And(s.exists, s.future, Not(s.paused), Not(s.stopped)), choose(
            s.task, choose(live, t, queue(t)), choose(more, t, gone)
        )
    if n == "start":
        return And(r > 0, r <= s.seq), choose(And(current, Not(s.started)), s._replace(started=True), s)
    if n in ("success", "error"):
        t = choose(s.stopped, idle, finished)
        if n == "success":
            t = t._replace(first=False, accepted=r)
        return And(r > 0, r <= s.seq, Implies(r == s.owner, s.started if n == "success" else True)), choose(
            current, t, s
        )
    if n == "stop":
        return Not(s.stopped), s._replace(stopped=True)
    if n == "restart":
        t = queue(idle)._replace(tries=s.tries + 1, resumed=s.resumed + 1)
        return BoolVal(True), choose(s.owed, choose(s.tries >= 2, finished, t), idle)._replace(stopped=False)
    if n == "skip":
        return BoolVal(True), s
    raise ValueError(n)


def verify(check):
    s = state()
    r, more = Int("job_callback"), Bool("job_more")
    check("jobs-base", [], inv(zero))
    for n in (
        "create reminder delete edit pause unpause manual fire start success error stop restart skip".split()
    ):
        g, t = step(s, n, r, more)
        facts = [
            inv(t),
            t.seq >= s.seq,
            t.seq <= s.seq + 1,
            t.accepted >= s.accepted,
            Implies(
                t.accepted != s.accepted,
                And(
                    n == "success",
                    s.owner == r,
                    s.started,
                    s.snapshot == s.revision,
                    t.accepted == r,
                    Not(t.first),
                ),
            ),
            Implies(And(s.revision > 0, Not(s.exists)), Not(t.exists)),
            Implies(And(s.owed, t.owed), t.resumed == s.resumed + If(n == "restart", 1, 0)),
        ]
        if n in ("start", "success", "error"):
            facts.append(Implies(r != s.owner, And(*(a == b for a, b in zip(s, t)))))
        if n == "start":
            facts.append(Implies(r == s.owner, t.started))
        if n == "success":
            facts.append(Implies(r == s.owner, And(t.owner == 0, t.accepted == r)))
        if n == "edit":
            facts.append(And(t.first, t.owner == 0, Not(t.owed), t.revision > s.revision))
        if n == "pause":
            facts.extend(
                [
                    Implies(And(s.owner != 0, Not(s.started)), And(t.owner == 0, Not(t.owed))),
                    Implies(s.started, And(t.owner == s.owner, t.started, t.owed == s.owed)),
                ]
            )
        if n in ("manual", "fire"):
            facts.extend(
                [
                    Implies(s.owner != 0, And(t.owner == s.owner, t.tries == s.tries)),
                    Implies(And(s.task, s.owner == 0), t.owner == s.seq + 1),
                ]
            )
        if n == "fire":
            facts.extend(
                [Not(s.paused), t.owed == s.task, Implies(Not(s.task), And(t.owner == 0, t.exists == more))]
            )
        if n == "restart":
            facts.extend(
                [
                    Implies(And(s.owed, s.tries < 2), And(t.owner == s.seq + 1, t.tries == s.tries + 1)),
                    Implies(Or(Not(s.owed), s.tries >= 2), And(t.owner == 0, Not(t.owed))),
                ]
            )
        if n in ("error", "success"):
            facts.extend(
                [
                    Implies(And(r == s.owner, Not(s.stopped)), Not(t.owed)),
                    Implies(
                        And(r == s.owner, s.owed, Not(s.stopped), Not(s.paused), Not(s.future), Not(more)),
                        Not(t.exists),
                    ),
                ]
            )
        check("jobs-step-" + n, [inv(s), g], And(*facts))

    # Ground paths have no assumptions. Every guard must actually hold.
    def path(name, events, goal, mutant=""):
        t = zero
        guards = []
        for event in events.split():
            op, _, arg = event.partition("/")
            token = IntVal(int(arg) if arg.isdigit() else 1)
            g, t = step(t, op, token, BoolVal(arg != "end"), mutant)
            guards.append(simplify(g))
            t = S(*(simplify(If(True, x, x)) for x in t))
        check("jobs-trace-" + name, [], And(*guards, goal(t)))

    path("reminder", "reminder fire fire/end", lambda t: And(Not(t.exists), t.seq == 0))
    path(
        "manual",
        "create pause manual start success unpause skip delete",
        lambda t: And(t.accepted == 1, Not(t.exists)),
    )
    path("cancel", "create fire pause start", lambda t: And(t.owner == 0, t.accepted == 0, Not(t.owed)))
    path("once", "create fire/end start success/end", lambda t: And(Not(t.exists), t.accepted == 1))
    path("error", "create fire error", lambda t: And(t.exists, t.first, Not(t.owed)))
    path(
        "paused-recovery",
        "create fire start pause restart start/2 success/2",
        lambda t: And(t.paused, t.accepted == 2),
    )
    path(
        "shutdown",
        "create fire start stop success restart",
        lambda t: And(t.accepted == 1, t.owner == 2, t.owed),
    )
    aba = "create fire start edit edit manual success"
    path("stale", aba, lambda t: And(t.owner == 2, t.first, t.accepted == 0))
    path("bad-id-only", aba, lambda t: And(t.owner == 0, t.accepted == 1, Not(t.first)), "id-only")
    churn = "create fire restart fire restart fire restart"
    path("exhausted", churn, lambda t: And(t.seq == 3, t.owner == 0, Not(t.owed)))
    path("bad-reset", churn, lambda t: And(t.seq == 4, t.resumed == 3, t.owed), "reset")
    background(check)


def background(check):
    # One fixed local day, one service. k tracks unfinished calls independently.
    busy, marked, eligible, interrupted, slot = [
        Bool("bg_" + x) for x in "busy marked eligible interrupted slot".split()
    ]
    k, count = Int("bg_active"), Int("bg_admissions")

    def ok(b, m, a, c):
        return And(a == If(b, 1, 0), c == If(m, 1, 0))

    check("jobs-bg-base", [], ok(False, False, 0, 0))
    base = [ok(busy, marked, k, count)]
    take = And(eligible, Not(marked), Not(busy))
    check(
        "jobs-bg-daily",
        base,
        And(
            ok(Or(busy, take), Or(marked, take), k + If(take, 1, 0), count + If(take, 1, 0)),
            Implies(take, And(k == 0, count == 0)),
        ),
    )
    check("jobs-bg-finally", base + [busy], ok(False, marked, k - 1, count))
    # CheckIn marks the slot after normal return, and skips that write on interruption.
    begin = And(eligible, Not(slot), Not(busy))
    check(
        "jobs-bg-checkin",
        base,
        And(ok(Or(busy, begin), marked, k + If(begin, 1, 0), count), Implies(begin, And(k == 0, Not(slot)))),
    )
    written = If(interrupted, slot, True)
    check(
        "jobs-bg-slot",
        base + [busy],
        And(
            ok(False, marked, k - 1, count),
            Implies(And(interrupted, Not(slot)), Not(written)),
            Implies(Not(interrupted), written),
        ),
    )
    from z3 import substitute

    def at(f, b, m):
        return substitute(
            f, (busy, BoolVal(b)), (marked, BoolVal(m)), (eligible, BoolVal(True)), (slot, BoolVal(m))
        )

    check(
        "jobs-bg-examples",
        [],
        And(
            at(take, False, False),
            Not(at(take, False, True)),
            at(begin, False, False),
            Not(at(begin, True, False)),
            at(And(eligible, Not(slot)), True, False),
        ),
    )
