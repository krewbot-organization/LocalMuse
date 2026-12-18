"""One weekly idle check, one intervening writer or pressure event and one crash.
SQLite transactions are atomic. Backup publication follows verification and sync.
Disk bounds assume WAL frames for at most one copy and no unrelated allocations
after the last check. This models admission, not FUSE, heap use or SQLite recovery.
"""
from itertools import product

SIZE, RESERVE = 167, 64  # synthetic MiB
WAL = SIZE + (SIZE + 15) // 16


def explore(recheck):
    outcomes = set()
    for initial, copy, event, crash in product(
        (WAL + RESERVE - 1, 357, 580), (90, 160), ("none", "write", "disk", "ram", "bad"), range(5)
    ):
        if initial < WAL + RESERVE or crash == 0:
            continue
        free = initial - copy
        assert free >= RESERVE
        verified = event != "bad"
        if not verified or crash == 1:
            continue
        if event == "disk":
            free -= 64
        if recheck and (free < WAL + RESERVE or event in ("ram", "write")):
            outcomes.add("skip")
            continue
        assert verified and free >= WAL + RESERVE and event not in ("ram", "write")
        # A kill before committing or during post-check leaves the durable backup.
        backup = crash in (2, 3)
        assert backup or crash == 4
        outcomes.add("run")
    return outcomes


def checkpoint(reader_ms, wait_ms):
    # Once VACUUM commits, a concurrent snapshot can still pin the WAL.
    return "verified" if reader_ms <= wait_ms else "retain"


if __name__ == "__main__":
    assert checkpoint(200, 1500) == "verified"
    assert checkpoint(1600, 1500) == "retain"
    assert checkpoint(200, 0) != "verified"
    assert explore(True) == {"skip", "run"}
    try:
        explore(False)
    except AssertionError:
        pass
    else:
        raise AssertionError("admitting based on the original free space should fail")
