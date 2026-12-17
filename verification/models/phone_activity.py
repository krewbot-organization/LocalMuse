"""One chat, two sending phones, one accepted message each. Each action is atomic.
Enumerate token, disconnect, reconnect, removal, duplicate settlement and stop.
A restart drops all pending activity state. Already submitted APNs requests are outside scope.
"""
from itertools import permutations


def check(broken=None):
    for events in permutations("tdcrxxs"):
        owner = {"first": "phone", "second": "other"}
        tokens, alerts, ends = set(), [], []
        online = paired = True
        for event in events:
            if event == "t":
                if paired and "first" in owner:
                    tokens.add("first")
            elif event == "r":
                paired = False
                if broken != "retain token":
                    tokens.discard("first")
            elif event in "dc":
                online = event == "c"
            else:
                key = "first" if event == "x" else "second"
                before = owner.copy()
                if owner.pop(key, None):
                    if broken == "chat-wide":
                        owner.clear()
                    if key in tokens:
                        assert paired, "push after removal"
                        ends.append(key)
                        tokens.remove(key)
                    if key == "first" and paired and not online:
                        alerts.append(key)
                assert owner == {k: v for k, v in before.items() if k != key}
                assert len(alerts) <= 1 and len(ends) <= 1
                assert tokens <= owner.keys()


if __name__ == "__main__":
    check()
    for fault in ("retain token", "chat-wide"):
        try:
            check(fault)
        except AssertionError:
            print("Rejected", fault)
        else:
            raise AssertionError("Missing counterexample")

    # Two sessions may have the same message id. Changing the foreground session
    # or its color cannot change an already started activity's identity.
    for order in permutations(("switch", "recolor", "update")):
        faces = {"a": ("Ada", "ocean"), "b": ("Bea", "forest")}
        front = "a"
        activity = faces[front]
        for event in order:
            if event == "switch":
                front = "b"
            elif event == "recolor":
                faces[front] = (faces[front][0], "mono")
            else:
                assert activity == ("Ada", "ocean")
        assert faces[front] != activity  # Reading the current face would fail.

    # Acceptance while foregrounded must create the local activity before either
    # a screen lock or the first phase response. The old gate loses both races.
    for response in ("working", "unsupported", "inactive", "offline"):
        for order in permutations(("lock", "response")):
            visible, foreground, old = True, True, False
            for event in order:
                if event == "lock":
                    foreground = False
                else:
                    old = foreground and response == "working"
                    if response == "inactive":
                        visible = False
            assert visible == (response != "inactive")
            if response == "unsupported" or (response == "working" and order[0] == "lock"):
                assert visible and not old
            if response == "unsupported":
                for busy in (True, False):
                    visible = visible and busy
                    assert visible == busy
