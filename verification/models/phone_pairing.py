"""One Devices presentation, two assistants. Run with python3, assertions enabled.

Each main-actor action is atomic. Pairing and the notification prompt may suspend.
Cancel and completion may race. Only the first terminal action wins. A new
presentation owns a fresh task. No camera, transport or credential store modeled.
"""
from itertools import product


def run(events, *, invite=False, late_commit=False):
    screen = "devices"
    active = "original"
    for event in events:
        if screen == "devices" and event in ("camera", "unsupported"):
            screen = "invite" if invite else ("scanner" if event == "camera" else "form")
        elif screen == "scanner" and event == "close":
            screen = "form"
        elif screen in ("scanner", "form") and event == "submit":
            screen = "pairing"
        elif screen == "pairing" and event == "expired":
            screen = "form"
        elif screen == "pairing" and event == "credentials":
            screen = "permission"
        elif event == "cancel" and screen != "done":
            screen = "stale" if late_commit and screen == "permission" else "cancelled"
        elif event == "resume" and screen in ("permission", "stale"):
            active, screen = "new", "done"
    return screen, active


if __name__ == "__main__":
    for start, expected in (("camera", "scanner"), ("unsupported", "form")):
        assert run([start]) == (expected, "original")
        assert run([start], invite=True)[0] != expected
        for retry in ([], ["submit", "expired"]):
            prefix = [start, *retry, "submit", "credentials"]
            assert run(prefix + ["resume", "cancel"]) == ("done", "new")
            assert run(prefix + ["cancel", "resume"], late_commit=True)[1] == "new"
            for i in range(1, len(prefix) + 1):
                for suffix in product(("submit", "credentials", "resume", "cancel"), repeat=3):
                    assert run(prefix[:i] + ["cancel", *suffix]) == ("cancelled", "original")
    assert run(["camera", "close"]) == ("form", "original")
