"""One release, serialized polls. Apple snapshots are complete and tag IDs stable.
Three observations include a delay, a final check and a possible restart.
An automatic run may appear between polls. Apple has no atomic check-and-start.
"""
from itertools import product


def check(unsafe=False):
    for history in product(("missing", "idle", "run", "upload", "error"), repeat=3):
        sent = False
        for index, event in enumerate(history):
            if event == "error":
                break
            if index == 0:
                continue
            start = event == "idle" and not sent
            if unsafe and event == "missing":
                start = True
            if start:
                assert not sent and event == "idle"
                sent = True
            if event in ("run", "upload"):
                break


check()
try:
    check(unsafe=True)
except AssertionError:
    pass
else:
    raise AssertionError("accepted starting without a tag")
