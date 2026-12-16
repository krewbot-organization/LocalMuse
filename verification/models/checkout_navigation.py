"""One tab, two checkout targets. Each load, return and replacement is atomic.
The broken version treats every query on a familiar path as previously visited.
"""
from itertools import product


def check(loose=False):
    for events in product(("load A", "load B", "return A", "return B", "leave", "close"), repeat=4):
        history = set()
        local = True
        for step in events:
            if step == "close":
                history.clear()
                local = True
            elif step == "leave":
                local = False
            elif step.startswith("load"):
                history.add(step[-1])
                local = True
            elif local and history and (loose or step[-1] in history):
                if step[-1] not in history:
                    return events
    return None


assert check(True)
assert check() is None
