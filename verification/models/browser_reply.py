"""One chat reply, one offered tab, atomic events. No reply carries account data.
Test both action orders and expiry, including an unsafe cross-requester variant.
"""
from itertools import product


def check(unscoped=False):
    for events in product(("show", "reply", "other", "expire", "challenge", "close"), repeat=4):
        open_tab = True
        blocked = shown = allowed = False
        for event in events:
            if event == "show" and open_tab and not blocked:
                shown, allowed = True, False
            if event in ("expire", "challenge", "close"):
                blocked |= event == "challenge"
                open_tab &= event != "close"
                shown = allowed = False
            if event in ("reply", "other"):
                allowed = shown and (unscoped or event == "reply")
                if allowed != (open_tab and shown and not blocked and event == "reply"):
                    return events
    return None


assert check(True)
assert check() is None
