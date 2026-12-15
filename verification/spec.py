"""One interactive worker. One current page, arbitrarily many page generations,
logical actions indexed by Int and reviews per action. Time in seconds.
Each rule is an atomic local transition. Unmet guards reject without change.
'issue' is irrevocable local handoff, not a claim about a remote effect.
No external retry of the same logical operation after handoff in this model.
"""

from typing import NamedTuple
from z3 import *

QUEUED, RUN, WAIT, END = range(4)
EMPTY, ASK, YES, NO, UNKNOWN, CONFIRMED, NO_EFFECT = range(7)
LIFE, INPUT, GRANT = 21600, 1800, 600
RULES = (
    "delay",
    "admit",
    "pause",
    "interrupt",
    "finish",
    "stop",
    "expire",
    "restart",
    "open",
    "close",
    "auto_close",
    "read",
    "review",
    "approve",
    "reject",
    "revoke",
    "notify",
    "issue",
    "confirmed",
    "no_effect",
    "noop",
)


class S(NamedTuple):
    now: object
    mode: object
    attempt: object
    due: object
    page: object
    opened: object
    status: object
    version: object
    target: object
    until: object
    sends: object


class E(NamedTuple):
    i: object
    rev: object
    run: object
    page: object
    dt: object


def initial():
    a = K(IntSort(), IntVal(0))
    return S(IntVal(0), IntVal(QUEUED), IntVal(0), IntVal(LIFE), IntVal(0), BoolVal(False), a, a, a, a, a)


def symbols():
    arr = lambda x: Array(x, IntSort(), IntSort())
    return S(
        *Ints("now mode attempt due page"),
        Bool("opened"),
        *(arr(x) for x in "status version target until sends".split()),
    )


def live(s):
    return And(s.mode != END, s.now < s.due)


def valid(s, i):
    return And(
        live(s),
        s.opened,
        s.target[i] == s.page,
        Or(s.status[i] == ASK, And(s.status[i] == YES, Or(s.until[i] == 0, s.now < s.until[i]))),
    )


def ready(s, i):
    return And(valid(s, i), s.status[i] == YES)


def answerable(s):
    k = Int("pending_witness")
    return Exists(k, And(s.opened, s.target[k] == s.page, s.status[k] == ASK))


def reassess(t, fault):
    if fault == "orphan":
        return t
    wake = And(t.mode == WAIT, t.now < t.due, Not(answerable(t)))
    return t._replace(mode=If(wake, QUEUED, t.mode), due=If(wake, LIFE, t.due))


def inv(s, j):
    # Pointwise schema. The checker assumes instances i,j, proves arbitrary j.
    z = s.status[j]
    return And(
        s.now >= 0,
        s.mode >= QUEUED,
        s.mode <= END,
        s.attempt >= 0,
        Implies(s.mode == RUN, s.attempt > 0),
        s.due > 0,
        s.due <= LIFE,
        Implies(s.mode != WAIT, s.due == LIFE),
        Implies(And(s.mode == WAIT, live(s)), answerable(s)),
        s.page >= 0,
        Implies(s.opened, s.page > 0),
        z >= EMPTY,
        z <= NO_EFFECT,
        s.until[j] >= 0,
        s.version[j] >= 0,
        s.target[j] >= 0,
        s.target[j] <= s.page,
        (z == EMPTY) == (s.version[j] == 0),
        Implies(z != EMPTY, s.target[j] > 0),
        s.sends[j] == If(z >= UNKNOWN, 1, 0),
        Implies(ready(s, j), Or(s.mode == RUN, s.mode == QUEUED)),
    )


def rule(s, e, name, fault=""):
    i, v, r, p, d = e
    z = s.status[i]
    update = s._replace

    def mark(k):
        return Store(s.status, i, k)

    def accept(b, t):
        return And(b), t

    current = And(live(s), s.mode == RUN, Or(s.attempt == r, fault == "old_attempt"))
    q = Int("all_actions")
    if name == "delay":
        return accept(d > 0, update(now=s.now + d))
    if name == "admit":
        return accept(
            And(s.mode == QUEUED, Or(live(s), fault == "late_start")),
            update(mode=IntVal(RUN), attempt=s.attempt + 1),
        )
    if name == "pause":
        deadline = If(s.now + INPUT < LIFE, s.now + INPUT, LIFE)
        return accept(
            And(current, answerable(s), ForAll(q, Not(ready(s, q)))), update(mode=IntVal(WAIT), due=deadline)
        )
    if name == "interrupt":
        return accept(current, update(mode=IntVal(QUEUED)))
    if name in ("finish", "stop", "expire", "restart"):
        g = {
            "finish": And(current, ForAll(q, Not(valid(s, q)))),
            "stop": s.mode != END,
            "restart": s.mode != END,
            "expire": And(s.mode != END, s.now >= s.due),
        }[name]
        return accept(g, update(mode=IntVal(END), opened=BoolVal(False), due=IntVal(LIFE)))
    if name == "open":
        return accept(And(current, Not(s.opened)), update(page=s.page + 1, opened=BoolVal(True)))
    if name in ("close", "auto_close", "read"):
        g = And(s.opened, p == s.page)
        if name == "read" and fault != "read_closes":
            return accept(g, s)
        if name == "auto_close":
            protected = And(valid(s, q), z3_pending(s, q, fault))
            g = And(g, ForAll(q, Not(protected)))
        return accept(g, reassess(update(opened=BoolVal(False)), fault))
    if name == "review":
        return accept(
            And(current, s.opened, p == s.page, v == s.version[i], Or(z < UNKNOWN, fault == "recycle")),
            update(
                status=mark(ASK),
                version=Store(s.version, i, s.version[i] + 1),
                target=Store(s.target, i, s.page),
            ),
        )
    if name in ("approve", "reject"):
        g = And(
            z == ASK,
            s.opened,
            s.target[i] == s.page,
            Or(s.version[i] == v, fault == "old_review"),
            Or(live(s), And(fault == "late_reply", s.mode != END)),
        )
        # Unpicked grants are bounded here by the shorter worker lifetime.
        return accept(
            g,
            update(
                status=mark(YES if name == "approve" else NO),
                until=Store(s.until, i, 0),
                due=IntVal(LIFE),
                mode=If(s.mode == WAIT, QUEUED, s.mode),
            ),
        )
    if name == "revoke":
        return accept(
            And(s.version[i] == v, Or(z == ASK, z == YES)), reassess(update(status=mark(NO)), fault)
        )
    if name in ("notify", "issue"):
        g = And(
            current,
            Or(z == YES, And(fault == "repeat", z == UNKNOWN)),
            s.version[i] == v,
            p == s.target[i],
            (s.until[i] == 0 if name == "notify" else s.now < s.until[i]),
            Or(And(s.opened, p == s.page), fault == "lost_page"),
        )
        if name == "notify":
            return accept(g, update(until=Store(s.until, i, s.now + GRANT)))
        return accept(g, update(status=mark(UNKNOWN), sends=Store(s.sends, i, s.sends[i] + 1)))
    if name in ("confirmed", "no_effect"):
        return accept(
            And(z == UNKNOWN, s.version[i] == v),
            update(status=mark(CONFIRMED if name == "confirmed" else NO_EFFECT)),
        )
    if name == "noop":
        return accept(True, s)
    raise ValueError(name)


def z3_pending(s, q, fault):
    return s.status[q] == ASK if fault == "pending_only" else BoolVal(True)
