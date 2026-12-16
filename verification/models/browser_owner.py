"""One worker and tab, four events. The synchronous idle decision precedes
completion. Pause leaves ownership alone. Close also models expiry or restart.
Stop before completion removes the tab. Each event is atomic.
"""
from itertools import product


def check(orphan=False):
    for kept in (False, True):
        for events in product(("idle", "done", "close", "pause", "stop"), repeat=4):
            owner = "worker"
            ended = idle = False
            for event in events:
                if event == "close" or (event == "stop" and not ended):
                    owner = None
                if event == "idle":
                    idle = True
                    if not kept:
                        owner = None
                if event == "done" and idle:
                    ended = True
                if owner and idle and ended and not orphan:
                    owner = "parent"
                if owner and (owner == "parent") != (idle and ended and kept):
                    return events
    return None


assert check(orphan=True)
assert check() is None
