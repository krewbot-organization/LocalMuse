"""One release, three serialized final decisions, including restarts.
The GitHub marker is persistent and visible before the next decision.
Apple can omit a run. External actors can still start builds independently.
"""
from itertools import product


def check(unsafe=False):
    for history in product(("missing", "idle", "run", "upload", "error", "interrupted"), repeat=3):
        marked = False
        submitted = 0
        for event in history:
            if event in ("idle", "interrupted") and (not marked or unsafe):
                marked = True
                if event == "idle":
                    submitted += 1
            assert submitted <= 1


check()
try:
    check(unsafe=True)
except AssertionError:
    pass
else:
    raise AssertionError("accepted duplicate starts with stale Apple responses")
