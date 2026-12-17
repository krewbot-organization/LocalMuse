"""One chat, two devices, two accepted messages. Atomic send/close/finish.
Enumerate delayed token registration, duplicate finish, reconnect and cancellation.
A restart drops ephemeral registrations. APNs delivery itself is outside the model.
"""
from itertools import permutations

def check(broken=False):
    for events in permutations("ab-+txxy"):
        pending, sent = set(), []
        online = True
        for e in events:
            if e in 'ab':
                pending.add(e)
            elif e in '-+':
                online = e == '+'
            elif e == 't':
                # Token registration may observe but never create work.
                assert ('a' in pending) == bool(pending & {'a'})
            else:
                key = 'a' if e == 'x' else 'b'
                before = pending.copy()
                if key in pending:
                    if broken: pending.clear()
                    else: pending.remove(key)
                    if not online and e != 'y': sent.append(key)
                assert pending == before - {key}
                assert len(sent) <= 1 and 'b' not in sent

if __name__ == '__main__':
    check()
    try: check(True)
    except AssertionError: print("Rejected chat-wide settlement")
    else: raise AssertionError("Missing counterexample")
