"""Composition test: one logical goal with one outstanding external action.
At most two attempts and two reviews. One delayed client command and one
delayed tool dispatch. Page loss and a material edit invalidate the current
review. Identical replacement pages are possible. Sleep leaves a valid
grant alone if the same page survives. Server restart is terminal like stop.
A sent action cannot be blindly repeated, even after an unrelated new review.
No implicit retry after an unknown outcome. Reconciliation is outside this
slice. Assume current terms can be checked at the local handoff. No claim
of atomicity with an external website. All failure policies hypothetical.
"""

from collections import deque
from typing import NamedTuple


class S(NamedTuple):
    attempt: int = 1  # 0 stopped, -1 asleep
    review: int = 1
    stage: str = "pending"
    tap: int = 0  # request actually tapped
    authorized: int = 0
    command: tuple = ()  # (attempt,review) for deferred dispatch
    sent: int = 0
    ambiguous: bool = False


def steps(s, f):
    new = s._replace
    if s.attempt and s.stage == "pending" and not s.tap:
        yield "tap R" + str(s.review), new(tap=s.review)
    if s.tap:
        valid = s.attempt and s.stage == "pending" and (s.tap == s.review or f == "match-description")
        if valid:
            yield "deliver approval", new(stage="approved", authorized=s.tap, tap=0)
        else:
            yield "discard old tap", new(tap=0)
    if s.attempt:
        yield "stop", new(attempt=0, stage="retired")
        if s.attempt == 1:
            yield "sleep", new(attempt=-1)
        if s.attempt == -1:
            yield (
                "wake on attempt 2",
                new(attempt=2, stage="pending" if f == "forget-grant" and s.stage == "approved" else s.stage),
            )
        if s.review == 1 and (
            s.stage in ("pending", "approved") or (f == "retry-after-loss" and s.ambiguous)
        ):
            yield "reopen with fresh R2", new(review=2, stage="pending", authorized=0)
        if s.stage == "approved" and s.attempt > 0 and not s.command:
            yield "prepare dispatch", new(command=(s.attempt, s.review))
    if s.command:
        a, r = s.command
        valid = (
            s.attempt > 0
            and (a == s.attempt or f == "same-worker")
            and (s.stage == "approved" and (r == s.review or f == "same-page-name"))
        )
        if valid:
            yield "send", new(command=(), stage="sent", sent=s.sent + 1)
        else:
            yield "discard stale dispatch", new(command=())
    if s.stage == "sent" and not s.ambiguous:
        yield "lose receipt", new(ambiguous=True)


def issue(s, e, t):
    if e == "deliver approval" and s.tap != s.review:
        return "answer applied to replacement"
    if e == "send":
        if s.sent:
            return "second send before reconciliation"
        if s.command[0] != s.attempt or s.attempt <= 0:
            return "old attempt acted"
        if s.command[1] != s.authorized or s.review != s.authorized:
            return "wrong review acted"
    if e.startswith("wake") and s.stage == "approved" and t.stage != "approved":
        return "valid grant lost across execution change"


def explore(f):
    paths = {S(): ()}
    q = deque([S()])
    count = 0
    covered = set()
    while q:
        s = q.popleft()
        for e, t in steps(s, f):
            count += 1
            if problem := issue(s, e, t):
                return problem, paths[s] + (e,)
            if e == "send":
                covered.add((s.attempt, s.review))
            if t not in paths:
                paths[t] = paths[s] + (e,)
                q.append(t)
    assert covered == {(1, 1), (1, 2), (2, 1), (2, 2)}
    # All stale commands can drain. With work stable, every active grant
    # must still reach a send without another user tap.
    checks = 0
    for s in paths:
        if s.attempt > 0 and s.stage == "approved":
            for e in ["discard stale dispatch", "prepare dispatch", "send"]:
                s = dict(steps(s, f)).get(e, s)
            assert s.sent == 1
            checks += 1
    print(f"revised: {len(paths)} states, {count} edges, {checks} grant progress checks, frontier exhausted")


if __name__ == "__main__":
    for f, problem in [
        ("match-description", "answer applied to replacement"),
        ("same-worker", "old attempt acted"),
        ("same-page-name", "wrong review acted"),
        ("retry-after-loss", "second send before reconciliation"),
        ("forget-grant", "valid grant lost across execution change"),
    ]:
        got, trace = explore(f)
        assert got == problem
        print(f + " [" + problem + "] " + " -> ".join(trace))
    assert explore("revised") is None
