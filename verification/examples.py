"""Generate decision-order cases from the very same rules as the proof."""

import itertools
import json
from pathlib import Path
from z3 import IntVal, simplify, is_true
from spec import S, E, rule, initial, ASK, YES, NO


def advance(s, event, i=1):
    e = E(*map(IntVal, (i, int(event != "review"), 1, 1, 1)))
    guard, t = rule(s, e, event)
    g = simplify(guard)
    if not (is_true(g) or str(g) == "False"):
        raise ValueError(g)
    return (S(*(simplify(v) for v in t)), True) if is_true(g) else (s, False)


def cases():
    s = initial()
    for name, i in [("admit", 1), ("open", 1), ("review", 1), ("review", 2)]:
        s, ok = advance(s, name, i)
        assert ok
    labels = {ASK: "pending", YES: "approved", NO: "rejected"}
    for first, second in itertools.product(("approve", "reject"), repeat=2):
        for i, j in [(1, 2), (2, 1)]:
            other = "approve" if first == "reject" else "reject"
            steps = []
            t = s
            for event, key in [(first, i), (other, i), (second, j), (second, j)]:
                t, ok = advance(t, event, key)
                steps.append(
                    dict(
                        decision=event,
                        index=key - 1,
                        accepted=ok,
                        statuses=[labels[simplify(t.status[k]).as_long()] for k in (1, 2)],
                    )
                )
            yield steps


if __name__ == "__main__":
    expected = "[\n" + ",\n".join("  " + json.dumps(case) for case in cases()) + "\n]" + "\n"
    fixture = Path(__file__).with_name("decisions.json")
    import sys

    if "--write" in sys.argv:
        fixture.write_text(expected)
    if fixture.read_text() != expected:
        raise RuntimeError("Model examples changed. Inspect python examples.py --write diff.")
    print("Decision traces match the specification.")
