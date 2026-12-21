"""One resident oMLX model. Selection, refresh and ready are atomic.
Check each length-three trace of context changes and signed slot changes.
No claim about concurrent downloads, model quality or physical budgets.
"""
from itertools import product


def check(ignore_context=False, ignore_slots=False):
    for trace in product(product((48, 64), (1, 2)), repeat=3):
        live = None
        for context, short_slots in trace:
            wanted = (context, short_slots if context == 48 else 1)
            if live is None or (not ignore_context and live[0] != context) or (
                not ignore_slots and live[1] != wanted[1]
            ):
                live = wanted
            if live != wanted:
                return False
    return True


assert check()
assert not check(ignore_context=True)
assert not check(ignore_slots=True)
