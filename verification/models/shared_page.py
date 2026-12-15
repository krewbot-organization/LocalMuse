"""One worker, two distinct reviews on one page. No stop, restart, device
or clock in this slice. Both reviews initially published. Only one instance
of each action. Handoff is abstract, no external result. An explicit close
needs fresh review outside this episode. Explore every internal interleaving
after inputs stop, assuming slots eventually free and work takes finite time.
Negative policies are experiments, not assertions about production internals.
"""

from collections import deque
from typing import NamedTuple


class State(NamedTuple):
    items: str = "PP"  # pending, granted, declined, consumed, invalidated
    page: bool = True
    phase: str = "paused"  # queued, running, finishing, done
    mailbox: int = 0  # one bit per undelivered authoritative update
    taken: int = 0
    done_before: bool = False  # reminder of the idle snapshot
    read: bool = False


def changed(items, i, value):
    return items[:i] + value + items[i + 1 :]


def internal(s, policy):
    if s.phase == "queued":
        yield "slot opens", s._replace(phase="running", taken=s.taken | s.mailbox, mailbox=0)
    if s.phase == "running":
        for i, k in enumerate(s.items):
            if k == "G" and s.taken & (1 << i):
                yield (
                    "use " + "AB"[i],
                    s._replace(
                        items=changed(s.items, i, "U"),
                        page=False if policy == "release-on-first-use" else s.page,
                    ),
                )
        if all(k != "G" or not (s.taken & (1 << i)) for i, k in enumerate(s.items)):
            yield "begin idle", s._replace(phase="finishing", done_before=not s.mailbox)
    if s.phase == "finishing":
        pending = "P" in s.items
        busy = s.mailbox != 0 and not (policy == "stale-idle" and s.done_before)
        phase = "queued" if busy else ("paused" if pending else "done")
        retain = any(k in "PG" for k in s.items)
        if policy == "read-releases" and s.read:
            retain = False
        if policy == "pending-only":
            retain = pending
        yield "commit idle", s._replace(phase=phase, page=s.page and retain, done_before=False)


def external(s, policy):
    if s.phase == "done":
        return
    if s.page:
        if not s.read:
            yield "read page", s._replace(read=True)
        invalid = sum(1 << i for i, k in enumerate(s.items) if k in "PG")
        items = "".join("X" if k in "PG" else k for k in s.items)
        # deliver target loss for each invalidated request. A fresh review
        # requires the person to decide again, outside this episode.
        if invalid:
            yield (
                "user closes page",
                s._replace(
                    items=items,
                    page=False,
                    phase="queued" if s.phase == "paused" else s.phase,
                    mailbox=s.mailbox | invalid,
                    taken=s.taken & ~invalid,
                ),
            )
    for i, k in enumerate(s.items):
        if k != "P":
            continue
        for action, value in [("approve", "G"), ("decline", "D")]:
            bits = 0 if policy == "last-answer-wins" else s.mailbox
            yield (
                action + " " + "AB"[i],
                s._replace(
                    items=changed(s.items, i, value),
                    mailbox=bits | (1 << i),
                    phase="queued" if s.phase == "paused" else s.phase,
                ),
            )


def invariant(s):
    if not s.page and any(k in "PG" for k in s.items):
        return "lost required page"
    if s.phase in ("paused", "done") and s.mailbox:
        return "stranded reply"
    if s.phase == "done" and any(k in "PG" for k in s.items):
        return "premature finish"
    if s.phase == "paused" and "P" not in s.items:
        return "nothing to answer"
    for i, k in enumerate(s.items):
        if k != "P" and not ((s.mailbox | s.taken) & (1 << i)):
            return "lost sibling"
    return None


def check(policy):
    start = State()
    paths = {start: ()}
    todo = deque([start])
    n = 0
    while todo:
        s = todo.popleft()
        if issue := invariant(s):
            return issue, paths[s]
        for action, t in [*internal(s, policy), *external(s, policy)]:
            n += 1
            if t not in paths:
                paths[t] = paths[s] + (action,)
                todo.append(t)
    # Universal finite drain: with external input frozen every possible
    # internal path must end cleanly. Any internal cycle is a failure.
    cache = {}

    def drain(s, stack):
        if s in cache:
            return cache[s]
        assert s not in stack, ("cycle", paths[s])
        children = list(internal(s, policy))
        if not children:
            assert s.phase in ("paused", "done") and "G" not in s.items and not s.mailbox, paths[s]
            length = 0
        else:
            length = 1 + max(drain(t, stack | {s}) for _, t in children)
        cache[s] = length
        return length

    longest = max(drain(s, set()) for s in paths)
    assert any(s.phase == "done" and s.items == "UU" for s in paths)
    assert any(s.phase == "paused" and s.items == "UP" for s in paths)
    assert any(s.phase == "done" and s.items == "UX" for s in paths)
    print(f"{policy}: {len(paths)} states, {n} edges, longest drain {longest}, frontier exhausted")


if __name__ == "__main__":
    for policy, expected in [
        ("last-answer-wins", "lost sibling"),
        ("stale-idle", "stranded reply"),
        ("read-releases", "lost required page"),
        ("release-on-first-use", "lost required page"),
        ("pending-only", "lost required page"),
    ]:
        issue, trace = check(policy)
        assert issue == expected, (issue, trace)
        print(f"{policy} [{issue}] " + " -> ".join(trace))
    result = check("revised")
    assert result is None, result
