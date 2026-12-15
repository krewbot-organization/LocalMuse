"""One destination, two subjects, one active turn. Each lookup and reset is atomic.
The parser supplies private/ordinary and a complete list of literal subjects.
This checks policy ordering, not recognition or shell semantics.
"""
from itertools import product


def check(policy):
    states = {(False, frozenset())}
    todo = list(states)
    while todo:
        outside, found = todo.pop()
        for successor in [(False, frozenset()), (True, found), *((True, found | {s}) for s in "AB")]:
            if successor not in states:
                states.add(successor)
                todo.append(successor)
        for private, subjects in product([True, False], ["A", "B", "AB"]):
            allowed = policy(outside, private, [s in found for s in subjects])
            if allowed != (not private and set(subjects) <= found):
                return False
    return True


assert check(lambda outside, private, known: not private and all(known))
assert not check(lambda outside, private, known: not outside or all(known))
assert not check(lambda outside, private, known: not private and any(known))
print("Public reads: all subjects required, private details take precedence, reset clears evidence")
