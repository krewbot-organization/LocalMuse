"""Generate and solve the negations of the inductive proof obligations.
Run under Python with z3-solver. --smt also exports each query to SMT-LIB.
Only UNSAT counts as proof. SAT and UNKNOWN both fail the build.
"""

import sys
from pathlib import Path
from spec import *

labels = set()


def check(label, assumptions, claim):
    if label in labels or Path(label).name != label:
        raise ValueError(label)
    labels.add(label)
    q = Solver()
    q.set(timeout=15000)
    q.add(*assumptions)
    if assumptions:
        if q.check() != sat:
            raise RuntimeError(f"Vacuous or unknown premises: {label}")
    q.add(Not(claim))
    if "--smt" in sys.argv:
        Path("smt").mkdir(exist_ok=True)
        Path("smt", label + ".smt2").write_text(q.to_smt2())
    result = q.check()
    if result != unsat:
        raise RuntimeError((label, result, q.model() if result == sat else q.reason_unknown()))
    return label


def requirements(s, e, n, t, j):
    i, v, r, p, d = e
    # Properties are checked against the BEFORE state and the actual effect.
    # No help from the inductive hypothesis on the poststate.
    yield "induction", inv(t, j)
    yield (
        "history",
        And(
            t.now >= s.now,
            t.attempt >= s.attempt,
            t.page >= s.page,
            t.version[j] >= s.version[j],
            t.sends[j] >= s.sends[j],
            Implies(s.status[j] >= UNKNOWN, And(t.version[j] == s.version[j], t.target[j] == s.target[j])),
            Implies(s.status[j] >= CONFIRMED, t.status[j] == s.status[j]),
            Implies(And(s.status[j] == UNKNOWN, n not in ("confirmed", "no_effect")), t.status[j] == UNKNOWN),
            Implies(s.mode == END, t.mode == END),
            Implies(t.now >= LIFE, Not(live(t))),
            Implies(s.now >= LIFE, Not(live(t))),
        ),
    )
    yield (
        "frame",
        Implies(
            i != j,
            And(
                *[
                    getattr(s, a)[j] == getattr(t, a)[j]
                    for a in ("status", "target", "version", "until", "sends")
                ]
            ),
        ),
    )
    yield "handoff", t.sends[j] == s.sends[j] + If(And(n == "issue", i == j), 1, 0)
    if n in ("issue", "notify"):
        yield (
            "authority",
            And(
                s.mode == RUN,
                s.attempt == r,
                s.now < s.due,
                s.opened,
                s.page == p,
                s.target[i] == p,
                s.version[i] == v,
                s.status[i] == YES,
                s.sends[i] == 0,
                s.now < s.until[i] if n == "issue" else s.until[i] == 0,
            ),
        )
    if n in ("approve", "reject"):
        yield (
            "decision",
            And(
                s.mode != END,
                s.now < s.due,
                s.opened,
                s.target[i] == s.page,
                s.version[i] == v,
                s.status[i] == ASK,
                t.mode != WAIT,
            ),
        )
    if n in ("review", "finish", "interrupt", "pause"):
        yield "execution", And(s.mode == RUN, s.attempt == r, live(s))
    if n in ("auto_close", "finish"):
        yield "retain", Not(valid(s, j))
    if n == "read":
        yield "retain", And(t.opened == s.opened, t.page == s.page)
    if n == "admit":
        yield "slot", And(live(s), s.mode == QUEUED, t.attempt == s.attempt + 1)
    if n == "pause":
        yield "deadline", And(t.due <= s.now + INPUT, t.due <= LIFE)
    if n == "expire":
        yield "expiry", t.mode == END
    if n in ("confirmed", "no_effect"):
        yield "receipt", And(s.status[i] == UNKNOWN, s.sends[i] == 1, v == s.version[i], t.mode == s.mode)
    if n in ("approve", "reject", "issue", "notify", "confirmed", "no_effect", "revoke"):
        yield "sibling", Implies(And(i != j, valid(s, j)), valid(t, j))


def rank(s, i):
    return If(s.mode == QUEUED, 1, 0) + If(s.until[i] == 0, 1, 0) + 1


def prove():
    print("Z3", get_version_string())
    i, j, v, r, p, d = Ints("i j v r p dt")
    s = symbols()
    e = E(i, v, r, p, d)
    checks = [check("initial", [], inv(initial(), j))]
    for n in RULES:
        g, t = rule(s, e, n)
        assumptions = [inv(s, i), inv(s, j), g]
        checked = []
        for prop, formula in requirements(s, e, n, t, j):
            checks.append(check(n + "-" + prop, assumptions, formula))
            checked.append(prop)
        print(n, ", ".join(checked))
    # A constructive path: given a valid approval, a stable environment
    # and immediate scheduling, the selected next step is enabled and
    # strictly decreases a rank in 1..3, or hands off the action.
    focused = E(i, s.version[i], s.attempt, s.page, IntVal(0))
    cases = {
        "admit": s.mode == QUEUED,
        "notify": And(s.mode == RUN, s.until[i] == 0),
        "issue": And(s.mode == RUN, s.until[i] > 0),
    }
    base = [inv(s, i), ready(s, i)]
    checks.append(check("progress-cover", base, Or(*cases.values())))
    for n, cond in cases.items():
        g, t = rule(s, focused, n)
        end = t.sends[i] == 1 if n == "issue" else And(ready(t, i), rank(t, i) < rank(s, i))
        checks.append(check("progress-" + n, base + [cond], And(g, rank(s, i) >= 1, rank(s, i) <= 3, end)))
    expiry, _ = rule(s, e, "expire")
    checks.append(check("expiry-enabled", [inv(s, i), s.now >= LIFE, s.mode != END], expiry))
    print(len(checks), "UNSAT obligations. No step bound, no bound on Int action indices.")
    print("Progress is constructive under stable scheduling. No unconditional liveness claim.")


if __name__ == "__main__":
    from jobs_proof import verify as jobs
    from sync_proof import verify as sync
    from application import verify as application
    from edits import verify as edits

    prove()
    for part in (jobs, sync, application, edits):
        before = len(labels)
        part(check)
        print(part.__module__, len(labels) - before, "obligations")
    print(len(labels), "total obligations")
    if "--smt" in sys.argv:
        Path("manifest.txt").write_text("".join(n + "\n" for n in sorted(labels)))
