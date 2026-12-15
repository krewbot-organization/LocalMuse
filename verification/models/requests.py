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
