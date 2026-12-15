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
