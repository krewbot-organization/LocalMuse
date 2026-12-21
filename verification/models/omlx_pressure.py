"""One two-slot engine starts with A active, B and C waiting to arrive.
Atomic pressure readings, admissions, completion and cancellation. One tick
represents the entire hold interval. No claims about actual memory usage.
"""
from itertools import permutations


def safe(ignore_busy=False, skip_wakeup=False):
    for order in permutations(("warn", "normal", "tick", "B", "C", "finish", "cancel")):
        running, waiting = {"A"}, []
        pressure = held = cancelled = False
        for event in order:
            previous = running.copy()
            if event == "warn":
                pressure = held = True
            elif event == "normal":
                pressure = False
            elif event == "tick":
                if not pressure:
                    held = False
            elif event == "finish":
                running.discard("A")
            elif event == "cancel":
                cancelled = True
                if "B" in waiting:
                    waiting.remove("B")
            elif event != "B" or not cancelled:
                waiting.append(event)
            limit = 1 if held else 2
            if event != "tick" or not skip_wakeup:
                while waiting and len(running) < (2 if ignore_busy else limit):
                    running.add(waiting.pop(0))
            if running - previous and len(running) > limit:
                return False
            if waiting and len(running) < limit:
                return False
            if cancelled and "B" in running - previous:
                return False
            if event != "finish" and not previous <= running:
                return False
    return True


assert safe()
assert not safe(ignore_busy=True)
assert not safe(skip_wakeup=True)

# Either of two concurrent calls may have long history. A queued short call
# must also wait for a long one to drain. Releases and grants are atomic.
def serial_long(check_current=True, check_incoming=True):
    for long in ("A", "B", "C"):
        for order in permutations(("A", "B", "C", "-A", "-B", "-C")):
            running, pending = set(), []
            for item in order:
                if item.startswith("-"):
                    if item[1:] not in running:
                        break
                    running.remove(item[1:])
                else:
                    pending.append(item)
                while pending and len(running) < 2:
                    if running and ((check_current and long in running) or
                                    (check_incoming and pending[0] == long)):
                        break
                    running.add(pending.pop(0))
                if long in running and len(running) > 1:
                    return False
                if pending and not running:
                    return False
    return True


assert serial_long()
assert not serial_long(check_current=False)
assert not serial_long(check_incoming=False)
