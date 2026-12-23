"""One physical slot being prepared for a worker, one foreground arrival.
Each event is atomic. Preparation eventually settles, including on failure.
A second stop and caller cancellation may occur on either side of completion.
"""
from itertools import permutations


def check(hold):
    for order in permutations(("person", "stop", "cancel", "prepared")):
        preparing, busy, waiting, yielded, admitted = True, True, False, False, False
        for event in order:
            if event == "prepared":
                preparing = False
            if event == "person":
                waiting = True
            if event != "prepared":
                yielded = True
            if yielded and (not preparing or not hold):
                busy = False
            if waiting and not busy and not admitted:
                if preparing:
                    return False
                admitted = True
        assert admitted
    return True


assert check(True)
assert not check(False)
