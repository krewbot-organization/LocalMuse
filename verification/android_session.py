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


def picker_order(guard):
    # One encrypted record holding at most three paired assistants. The UI commits
    # one order at a time. The selected server is identified by id, never position.
    for trace in product(("up", "down", "select", "forget", "add", "restart", "late"), repeat=5):
        ids, active = [0, 1], 1
        known = set(ids)
        for event in trace:
            before = active
            if event in ("up", "down", "late"):
                proposed = list(reversed(ids)) if event != "late" else [1, 0]
                if not guard or set(proposed) == known:
                    ids = proposed
            elif event == "select" and ids:
                active = ids[0]
            elif event == "forget" and active is not None:
                ids.remove(active)
                known.remove(active)
                active = ids[0] if ids else None
            elif event == "add" and 2 not in known:
                known.add(2)
                ids.append(2)
                active = 2
            if set(ids) != known or len(ids) != len(known):
                return False
            if event in ("up", "down", "late", "restart") and active != before:
                return False
            if known and active not in known:
                return False
    return True


assert picker_order(True)
assert not picker_order(False)


def model_removal(guard):
    """A confirmation expires when its target stops being removable."""
    from itertools import product
    for events in product(("ask", "cancel", "select", "confirm"), repeat=4):
        asked = selected = False
        for event in events:
            if event == "ask" and not selected:
                asked = True
            elif event == "cancel":
                asked = False
            elif event == "select":
                selected = True
                if guard:
                    asked = False
            elif event == "confirm" and asked:
                if selected:
                    return False
                asked = False
    return True


assert model_removal(True)
assert not model_removal(False)


def approval_history(guard):
    # One chat switch, two revisions, one approval ID reused on another server.
    # Every refresh or reply is atomic on the UI thread. A late history response
    # must neither replace a current pending action nor resurrect an old receipt.
    for trace in product(("switch", "pending", "history0", "history1"), repeat=4):
        revision, receipt, pending = 0, None, False
        for event in trace:
            if event == "switch":
                revision, receipt, pending = 1, None, False
            elif event == "pending":
                pending = True
            else:
                origin = int(event[-1])
                if origin <= revision and (not guard or origin == revision):
                    receipt = origin
            visible = None if pending else receipt
            if visible is not None and visible != revision:
                return False
    return True


assert approval_history(True)
assert not approval_history(False)


def earlier_receipt(reload_after_merge, guard):
    # Two message pages. The second introduces approval 42. A refresh of page
    # one can finish either side of the page merge, including duplicate replies.
    for trace in product(("first", "merge", "merged"), repeat=4):
        ticket, visible, loaded = 1, set(), False
        for event in trace:
            if event == "merge":
                ticket = 2
                continue
            if event == "merged" and (ticket == 1 or not reload_after_merge):
                continue
            origin = 1 if event == "first" else 2
            if not guard or origin == ticket:
                visible = set() if origin == 1 else {42}
                loaded |= origin == 2
            if loaded and 42 not in visible:
                return False
        # Deliver any outstanding response after interactions settle.
        if ticket == 2:
            if reload_after_merge:
                visible = {42}
            if 42 not in visible:
                return False
    return True


assert earlier_receipt(True, True)
assert not earlier_receipt(False, True)
assert not earlier_receipt(True, False)
