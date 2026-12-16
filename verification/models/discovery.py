"""One assistant, two devices. Each serialized finish and check-in publication is atomic.
Enumerate up to five events, including retries, duplicate decisions and client restart.
"""
from itertools import product


def check(broken=False):
    for events in product(("invalid", "ready", "send", "restart", "decline", "offer", "urgent"), repeat=5):
        ready = sent = declined = False
        welcomes = offers = alerts = 0
        for e in events:
            if e == "ready" and (broken or not ready):
                ready = True
                welcomes += 1
            if ready and e == "send":
                sent = True
            if e == "decline":
                declined = True
            if ready and e == "offer" and not declined and not offers:
                offers += 1
            if e == "urgent":
                alerts += 1
            assert welcomes == int(ready), events
            assert offers <= 1 and alerts <= events.count("urgent")
            if sent:
                assert ready and welcomes == 1


if __name__ == "__main__":
    try:
        check(True)
    except AssertionError as exc:
        print("Rejected duplicate welcome", exc)
    else:
        raise AssertionError("broken model passed")
    check()
    print("Discovery model passed")
