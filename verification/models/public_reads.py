"""A read batch has one or two literal URLs. Each entry is classified atomically.
History (first call, prior search or unrelated tool) must not affect classification.
Assumes no standing grants, a correct parser and correct private-data detection.
"""
from itertools import product


def decide(batch, history):
    if "private" in batch:
        return "private"
    return "allow" if all(item == "read" for item in batch) else "review"


def check(policy):
    for n in (1, 2):
        for batch in product(("read", "unknown", "private"), repeat=n):
            for history in ("first", "search", "other"):
                answer = policy(batch, history)
                if (answer == "private") != ("private" in batch):
                    return False
                if (answer == "allow") != (set(batch) == {"read"}):
                    return False
                if answer != policy(batch[::-1], history):
                    return False
    return True


assert check(decide)
assert not check(lambda batch, history: decide(batch, history) if history == "search" else "review")
assert not check(lambda batch, history: decide(batch[:1], history))
assert not check(lambda batch, history: "allow" if "read" in batch else decide(batch, history))
print("Public reads: all operations checked, independent of order and search history")
