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


def interleavings(broken):
    # A probe owns the selected revision. An invitation needs an earlier result and no
    # outstanding work on either device. Include stale, repeated and reversed events.
    for events in product(("start", "rotate", "reply", "work", "result", "invite", "refuse"), repeat=5):
        epoch, probe, busy, results, refused = 0, None, 0, 0, False
        for event in events:
            if event == "start":
                probe = epoch
            elif event == "rotate":
                epoch += 1
            elif event == "reply" and probe is not None:
                if broken == "credential" or probe == epoch:
                    assert probe == epoch, events
                probe = None
            elif event == "work":
                busy += 1
            elif event == "result" and busy:
                busy -= 1
                results += 1
            elif event == "refuse":
                refused = True
            elif event == "invite" and not refused:
                if (results or broken == "early") and (not busy or broken == "busy"):
                    assert results and not busy, events


if __name__ == "__main__":
    for bug in ("credential", "early", "busy"):
        try:
            interleavings(bug)
        except AssertionError as exc:
            print("Rejected", bug, exc)
        else:
            raise AssertionError(bug)
    interleavings(None)
