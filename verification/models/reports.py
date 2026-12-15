"""One accepted report in the window before transfer to ordinary chat delivery.
Crash between atomic transactions, repeated starts, timers and recipient removal.
Does not claim notification delivery after the chat queue takes ownership.
"""
from collections import deque


def explore(*, durable=True, consume=True):
    # durable report, timer, recipient present, transfers to chat
    todo = deque([(True, True, True, 0)])
    seen = set()
    while todo:
        state = todo.popleft()
        if state in seen:
            continue
        seen.add(state)
        pending, timer, present, sent = state
        if sent > 1 or (present and pending + sent != 1):
            return False
        todo.append((pending and durable, False, present, sent))  # restart
        todo.append((pending, pending, present, sent))  # resume
        todo.append((pending, timer, False, sent))
        if timer and pending:
            todo.append((not consume, False, present, sent + int(present)))
    return True


assert explore()
assert not explore(durable=False)
assert not explore(consume=False)
print("PASS accepted reports survive restart until transfer, both broken controls detected")
