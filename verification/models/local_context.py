"""One chat, a committed prefix, one incoming message and a queued successor.
The prefix can be summarized before dispatch. Stop, replacement, duplicate
completion and queue arrival may race. Each transition is atomic. No claim
about summary fidelity or the engine's tokenizer.
"""
from itertools import permutations


def check(*, fence=True, check_owner=True, once=True):
    for order in permutations(("queue", "stop", "replace", "summary", "duplicate")):
        owner = True
        stopped = False
        end = 2  # row 1 is committed, row 2 is the unsent paste
        calls = 0
        for event in order:
            if event == "queue":
                end = 3
            elif event == "stop":
                stopped = True
            elif event == "replace":
                owner = False
            elif not stopped and (owner or not check_owner) and not (once and calls):
                through = 1 if fence else end
                calls += 1
                if through != 1 or calls > 1 or not owner:
                    return False
    return True


assert check()
assert not check(fence=False)
assert not check(check_owner=False)
assert not check(once=False)
