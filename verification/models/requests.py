"""One session, two requests, two surfaces. Explore submit, failure, retry and acknowledgement."""
from itertools import product


def explore(scope):
    seen, todo = set(), [frozenset()]
    while todo:
        active = todo.pop()
        if active in seen:
            continue
        seen.add(active)
        for key in product(range(2), repeat=2):
            allowed = all(scope(k) != scope(key) for k in active)
            if allowed != all(k[0] != key[0] for k in active):
                return False
            if allowed:
                todo.append(active | {key})
            # Either reply releases precisely its own reservation. Server decides card completion.
            if key in active:
                todo.append(active - {key})
    return len(seen) == 9


assert explore(lambda k: k[0])
assert not explore(lambda k: k)  # one flag per button
assert not explore(lambda k: 0)  # a global flag stalls other cards
print("PASS request arbitration across two surfaces and both broken controls")


def return_order(drop_unmatched=False, wake_unmatched=False):
    """Two page returns to a live worker waiting on A. Flush may run between returns."""
    from itertools import permutations
    for order in permutations("AB!"):
        asleep, mailbox, received = True, [], []
        for event in (*order, "!"):
            if event == "!":
                if not asleep:
                    received.extend(mailbox)
                    mailbox.clear()
            else:
                if not (asleep and event == "B" and drop_unmatched):
                    mailbox.append(event)
                if event == "A" or wake_unmatched:
                    asleep = False
            if asleep != ("A" not in mailbox + received):
                return False
        if sorted(received) != ["A", "B"]:
            return False
    return True


assert return_order()
assert not return_order(drop_unmatched=True)
assert not return_order(wake_unmatched=True)
print("PASS two returns, one waiting question and both broken controls")


# An optional offer must not block work, duplicate across siblings, or be
# reopened by a check that started before dismissal. Explore the reachable graph.
def optional_permission(scope, stale=False, blocks=False):
    pending = [(frozenset(), "new", False)]
    seen = set()
    while pending:
        state = pending.pop()
        if state in seen:
            continue
        seen.add(state)
        offers, status, checking = state
        if len(offers) > 1 or (blocks and status == "open"):
            return False
        for worker in (0, 1):
            pending.append((offers | {scope(worker)}, "open" if status == "new" else status, checking))
        if status == "open":
            pending.extend([(offers, status, True), (offers, "dismissed", checking)])
        if checking:
            for answer in ("open", "granted"):
                after = status if status == "dismissed" and not stale else answer
                if status == "dismissed" and after != status:
                    return False
                pending.append((offers, after, False))
    return True


assert optional_permission(lambda _: 0)
assert not optional_permission(lambda worker: worker)
assert not optional_permission(lambda _: 0, stale=True)
assert not optional_permission(lambda _: 0, blocks=True)


# Stop can occur on either side of the Mac's asynchronous reply. A published offer
# belongs to the parent. Stopping a worker must never create a new offer.
def offers_after_stop(accept_late=False):
    for order in (("stop", "reply"), ("reply", "stop")):
        live, offered = True, False
        for event in order:
            if event == "stop":
                live = False
            elif live or accept_late:
                offered = True
        if offered != (order[0] == "reply"):
            return False
    return True


assert offers_after_stop()
assert not offers_after_stop(accept_late=True)
