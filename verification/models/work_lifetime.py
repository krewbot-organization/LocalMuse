"""Offline design check. No product imports. Python 3.9+.
Two independent requests. Each cell represents one committed state. Review all
pairs of reachable positions, with two owner assignments and a host/guest chat.
The oracle is the request lifetime (accept to terminal), independent of the
execution facts. Receipt of a result and ownership transfer must be one step.
This tests that requirement, not production event atomicity.
"""

from itertools import product
from collections import Counter

# Each position lists execution facts, with separate terminal outcomes.
paths = {
    "ordinary": ["queued", "turn", "done"],
    "worker-first": ["turn", "turn worker", "turn return", "turn", "done"],
    "parent-first": ["turn", "turn worker", "worker", "return", "synthesis", "done"],
    "blocked": ["queued", "worker", "input", "worker", "return", "synthesis", "done"],
    "parallel": [
        "turn",
        "worker worker",
        "input worker",
        "input return",
        "input",
        "worker",
        "return",
        "synthesis",
        "done",
    ],
    "schedule": ["queued", "worker", "report", "synthesis", "done"],
    "cancel": ["turn", "worker", "input", "cancelled"],
    "fail": ["worker", "return", "synthesis", "failed"],
    "restart": ["worker", "interrupted"],
}
terminal = {"done", "cancelled", "failed", "interrupted"}


def view(rows, person, bug=None):
    seen = {}
    for key, owner, facts in rows:
        if (owner if bug != "last speaker" else "host") != person:
            continue
        work = set(facts.split()) - terminal - {"absent"}
        if bug == "reply only":
            work &= {"turn", "synthesis"}
        if bug == "drop handoff":
            work -= {"return", "report"}
        if bug == "omit queue":
            work -= {"queued"}
        if work:
            seen[key] = (
                "blocked"
                if work == {"input"} or (bug == "any question" and "input" in work)
                else "working"
            )
    return seen


killed = Counter()
checks = 0
states = [("none", "absent", False)]
for name, steps in paths.items():
    states.extend((name, s, i < len(steps) - 1) for i, s in enumerate(steps))
for a, b, other, person in product(
    states, states, ["host", "guest"], ["host", "guest"]
):
    pairs = [("A", "host", a), ("B", other, b)]
    expected = {
        k: ("blocked" if s == "input" else "working")
        for k, o, (_, s, active) in pairs
        if o == person and active
    }
    facts = [(k, o, s) for k, o, (_, s, _) in pairs]
    assert view(facts, person) == expected
    for bug in (
        "reply only",
        "drop handoff",
        "last speaker",
        "any question",
        "omit queue",
    ):
        if view(facts, person, bug) != expected:
            killed[bug] += 1
    checks += 1
assert len(killed) == 5
print(
    "PASS",
    checks,
    "position/identity combinations. Broken designs rejected:",
    dict(killed),
)
# No inference can distinguish these equivalent visible facts if the handoff is split.
assert view([("A", "host", "done")], "host") == view([], "host") == {}
assert view([("A", "host", "return")], "host") == {"A": "working"}
print("PASS split handoff requires a pending fact at publication.")
