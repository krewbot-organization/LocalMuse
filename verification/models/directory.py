"""Two successive directory tasks. Replies may arrive after SwiftUI cancels a task."""
from itertools import permutations, product


def check(*, accept_late=False, sticky_error=False):
    for order in permutations(("start A", "start B", "finish A", "finish B")):
        if order[0] != "start A" or order.index("finish B") < order.index("start B"):
            continue
        for a, b in product(("rows", "timeout"), repeat=2):
            outcomes = {"A": a, "B": b}
            finished = set()
            for step in order:
                action, request = step.split()
                if action == "start":
                    current = request
                    rows = None
                    if request == "A" or not sticky_error:
                        error = None
                else:
                    finished.add(request)
                    if request == current or accept_late:
                        rows = request if outcomes[request] == "rows" else None
                        if rows is None:
                            error = request
                expected = outcomes[current] if current in finished else None
                if rows != (current if expected == "rows" else None) or error != (current if expected == "timeout" else None):
                    return order, outcomes, step


assert check() is None
assert check(accept_late=True)
assert check(sticky_error=True)
print("PASS directory: 12 two-request orders/outcomes, including late replies. Both broken controls detected.")
