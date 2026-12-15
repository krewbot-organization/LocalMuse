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

# A topic on a directory page gives evidence for the topic alone.
def check_evidence(grant):
    for title, domain, private in product([True, False], repeat=3):
        topic, host = grant(title, domain, private)
        if topic != ((title or domain) and not private) or host != (domain and not private):
            return False
    return True


assert check_evidence(lambda title, domain, private: (False, False) if private else (title or domain, domain))
assert not check_evidence(lambda title, domain, private: (title or domain, title or domain))
