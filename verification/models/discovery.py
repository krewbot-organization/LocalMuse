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


def first_tap(broken=False):
    # Both devices send the same starter ID. A normal message closes the window.
    for events in product(("tap", "task", "mail", "dismiss"), repeat=5):
        offered = answered = 0
        fresh, mail, dismissed = True, False, False
        for e in events:
            if e == "mail":
                mail = True
            if e == "task":
                fresh = False
            if e == "dismiss" and offered:
                dismissed = True
            if e == "tap" and (fresh or broken):
                answered += 1
                offered += int(not mail)
                assert fresh and not dismissed and offered <= answered <= 1, events
                fresh = False


if __name__ == "__main__":
    try:
        first_tap(True)
    except AssertionError as exc:
        print("Rejected stale starter", exc)
    else:
        raise AssertionError("stale starter passed")
    first_tap()


def inbox(broken):
    # Settings and chat share sign-in state. Pending sign-in still needs a card.
    for events in product(("tap", "begin", "connected", "dismiss"), repeat=4):
        state, tapped, dismissed, visible = "absent", False, False, False
        for e in events:
            if e == "begin" and state == "absent":
                state = "pending"
            if e == "connected" and state == "pending":
                state = "ready"
                if broken != "stale":
                    visible = False
            if e == "tap" and not tapped:
                tapped = True
                visible = state == "absent" or (state == "pending" and broken != "early")
            if e == "dismiss" and visible:
                dismissed, visible = True, False
            assert visible == (tapped and not dismissed and state != "ready"), events


if __name__ == "__main__":
    for bug in ("early", "stale"):
        try:
            inbox(bug)
        except AssertionError as exc:
            print("Rejected inbox", bug, exc)
        else:
            raise AssertionError(bug)
    inbox(None)
