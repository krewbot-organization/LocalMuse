"""Two independent tar shards. Each completed extraction is checkpointed before unlink.
Crash between any two steps. The final verified rename is atomic. Excludes media damage.
"""
from itertools import permutations


def peak(order):
    used = high = 0
    for size in order:
        high = max(high, used + 2 * size)
        used += size
    return high


def check(early=False):
    # completed count, current archive present, published, verified
    pending = [(0, False, False, False)]
    seen = set()
    while pending:
        state = pending.pop()
        if state in seen:
            continue
        seen.add(state)
        done, archive, published, verified = state
        assert not published or (verified and done == 2 and not archive)
        if published:
            continue
        if archive:
            pending.append((done + 1, False, early, False))
        elif done < 2:
            pending.append((done, True, False, False))
        elif verified:
            pending.append((done, False, True, True))
        else:
            pending.extend([(0, False, False, False), (done, False, False, True)])
        # A partial download/extraction or lost verification can be repeated.
        pending.append((done, archive, False, False))
    assert (2, False, True, True) in seen


check()
try:
    check(early=True)
except AssertionError:
    pass
else:
    raise AssertionError("published an incomplete model")
sizes = (61, 61, 5, 4, 3)
assert peak(sizes) == min(map(peak, permutations(sizes))) < 2 * sum(sizes)
