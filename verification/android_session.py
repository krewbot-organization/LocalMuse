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
