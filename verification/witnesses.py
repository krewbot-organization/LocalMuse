"""Reachability, adverse traces and a liveness counterexample."""

from prove import *

if not __debug__:
    raise RuntimeError("Assertions required")
seen = set()


def event(n, i=1, v=1, r=1, p=1, d=1):
    return n, E(*map(IntVal, (i, v, r, p, d)))


def holds(x):
    q = Solver()
    q.set(timeout=5000)
    q.add(x)
    result = q.check()
    if result == unknown:
        raise RuntimeError(q.reason_unknown())
    return result == sat


def replay(path):
    s = initial()
    for x in path:
        name, e = event(x) if isinstance(x, str) else x
        g, s = rule(s, e, name)
        assert holds(g), (name, path)
        seen.add(name)
        s = S(*(simplify(v) for v in s))
    return s


base = ["admit", "open", event("review", v=0)]
allow = base + ["approve"]
sent = allow + ["notify", "issue"]
replay(sent + ["stop", "confirmed"])
replay(sent + ["restart", "no_effect"])
replay(base + ["read", "reject", "auto_close", "finish"])
replay(allow + ["revoke", "close"])
replay(base + ["pause", event("delay", d=INPUT), "expire"])
replay(base + ["pause", "approve", "admit", event("notify", r=2), event("issue", r=2)])
replay(base + ["interrupt", "admit", "noop"])
replay(base + [event("review", i=2, v=0), "approve", event("reject", i=2), "notify", "issue"])
assert seen == set(RULES), set(RULES) - seen
print("Reachable transitions:", len(seen))
bad = [
    ("orphan", base + ["pause"], "close", "induction"),
    ("old_review", base + ["review"], "approve", "decision"),
    ("old_attempt", base + ["interrupt", "admit"], "pause", "execution"),
    ("late_reply", base + ["pause", event("delay", d=INPUT)], "approve", "decision"),
    ("late_start", [event("delay", d=LIFE)], "admit", "slot"),
    ("pending_only", allow, "auto_close", "retain"),
    ("read_closes", base, "read", "retain"),
    ("lost_page", allow + ["close"], "notify", "authority"),
    ("repeat", sent, "issue", "authority"),
    ("recycle", sent, "review", "history"),
]
for flaw, prefix, n, expected in bad:
    s = replay(prefix)
    _, e = event(n)
    good, _ = rule(s, e, n)
    g, t = rule(s, e, n, flaw)
    assert holds(g) and (flaw in ("read_closes", "orphan") or not holds(good)), flaw
    checks = dict(requirements(s, e, n, t, e.i))
    assert holds(Not(checks[expected])), (flaw, expected)
    print(flaw, "detected by", expected)
s = replay(allow)
g, t = rule(s, event("noop")[1], "noop")
assert holds(And(g, ready(s, 1), *[x == y for x, y in zip(s, t)]))
print("Liveness counterexample: approved state can stutter forever without scheduler fairness.")
s = replay(base + ["pause", "close"])
assert holds(And(s.mode == QUEUED, Not(s.opened)))
s = replay(base + ["pause", "revoke"])
assert holds(s.mode == QUEUED)
s = replay(base + [event("review", i=2, v=0), "pause", event("delay", d=20), "revoke"])
assert holds(And(s.mode == WAIT, s.due == INPUT, valid(s, 2)))
print("Last page or review lost: reassess. Sibling remaining: keep original wait deadline.")
# Same observable intent, two different IDs. This trace is a limitation,
# not a violation of the per-ID theorem. The environment supplies identity.
s = replay(
    sent + [event("review", i=2, v=0), event("approve", i=2), event("notify", i=2), event("issue", i=2)]
)
assert holds(And(s.sends[1] == 1, s.sends[2] == 1))
print("Identity counterexample: two issued actions are allowed if given different IDs.")
