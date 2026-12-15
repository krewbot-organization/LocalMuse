"""One open page and two launch replies. Exhaust orders after launch A.
Assume loaded history, ordered timestamps and atomic notifications. A worker
owns the page even when another worker starts before the first page opens.
Card rendering and identity recovery are separately tested in Swift.
"""
from itertools import permutations


def check(place):
    count = 0
    for events in permutations(("page", "finish", "summary", "launch B", "reuse", "reconnect")):
        if events.index("reuse") < events.index("page"):
            continue
        count += 1
        replies = ["A"]
        for step, event in enumerate(events):
            seen = events[:step + 1]
            if event in ("launch B", "summary", "reuse"):
                replies.append(event)
            if "page" not in seen:
                continue
            # Rebuild from history on every event, as happens on reconnect.
            direct = replies.index("reuse") if "reuse" in replies else None
            launches = [i for i, reply in enumerate(replies) if reply in ("A", "launch B")]
            slot = place(direct, launches, "finish" not in seen)
            expected = "reuse" if "reuse" in seen else "A"
            if slot is None or replies[slot] != expected:
                return False
    return count == 360


# Worker A started at reply 0. Later launches cannot claim its page.
assert check(lambda direct, launches, active: direct if direct is not None else max(i for i in launches if i <= 0))
assert not check(lambda direct, launches, active: direct if direct is not None else 0 if active else None)
assert not check(lambda direct, launches, active: direct if direct is not None else launches[-1])
assert not check(lambda direct, launches, active: 0)
