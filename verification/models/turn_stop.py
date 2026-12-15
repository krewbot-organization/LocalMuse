"""One cancelled turn with a queued successor. The timer may beat the
result or the end of the stream. Either engine event may never arrive.
Each callback is atomic. Assume the grace timer runs and closing the query
returns. No claim about when a subprocess exits or a tool side effect ends.
"""
from itertools import permutations


def check(*, force=True, scoped=True, once=True):
    for order in permutations(("result", "end", "timer")):
        owner = "first"
        retirements = 0
        for event in order:
            stale = event == "timer" and owner == "next" and not retirements
            if event == "result" and owner == "first":
                owner = "next"
            if event == "end" or (event == "timer" and force and (owner == "first" or not scoped)):
                if not once or not retirements:
                    retirements += 1
                    if owner == "first":
                        owner = "next"
            # Every prefix can be the last event delivered by this stream.
            if event == "timer" and owner == "first":
                return False
            if retirements > 1 or (stale and retirements):
                return False
    return True


assert check()
assert not check(force=False)
assert not check(scoped=False)
assert not check(once=False)
print("PASS stalled output, late result, stale timer and duplicate close")
