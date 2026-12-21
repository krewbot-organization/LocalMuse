"""Bounded model for the Android screen. A stop invalidates every in-flight response."""
from itertools import product

def safe(guard):
    # Two socket generations, four events. Dispatch on the UI thread is atomic.
    for trace in product(("stop", "reply0", "reply1", "forget"), repeat=4):
        epoch, visible, paired = 0, False, True
        for event in trace:
            if event in ("stop", "forget"):
                epoch += 1
                visible = False
                paired &= event != "forget"
            else:
                origin = int(event[-1])
                if origin > epoch:
                    continue
                if not guard or (origin == epoch and paired):
                    visible = True
                if visible and not paired:
                    return False
                if visible and origin < epoch and not guard:
                    return False
    return True

assert safe(True)
assert not safe(False)


def connector_review(guard):
    # One editor and one server reply. A stop discards the editor. Only an
    # explicit confirmation of the current address can enqueue a single add.
    for trace in product(("review", "edit", "confirm", "cancel", "reply", "stop"), repeat=5):
        stage, address, reviewed, sends = "editing", 0, None, 0
        for event in trace:
            if event == "stop":
                stage = "closed"
            elif event == "edit" and stage == "editing":
                address += 1
            elif event == "review" and stage == "editing":
                stage, reviewed = "reviewing", address
            elif event == "cancel" and stage == "reviewing":
                stage, reviewed = "editing", None
            elif event == "confirm" and (stage == "reviewing" or (not guard and stage == "pending")):
                sends += 1
                if reviewed != address or sends > 1:
                    return False
                stage = "pending"
            elif event == "reply" and stage == "pending":
                stage = "closed"
    return True


assert connector_review(True)
assert not connector_review(False)
