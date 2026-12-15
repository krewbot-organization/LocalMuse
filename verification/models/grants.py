"""Checkout ordering study, 2026-12-15. Run with python3 grants.py.

Local c9e88b1 server/src points of comparison
  approvals/approvals.ts:161-181,187-220,446-462,559-572
  mcp/tools/browser.ts:162-178, turns/turn-runner.ts:848-865,1386,1667
  app.ts:1065. See approval_design_20261215T122730Z.md, queued follow-up.

One exact checkout, page, owner and decision. Start with a registered waiter.
Decision commit reserves inline delivery if still waiting. The timeout here
means relinquishing that registration, not a timer firing. Admission and
inline receipt are alternative pickups. A queued reference survives a lost
target so the receiver can explain it. Receipt means the tool/worker takes
responsibility, not proof that the model read it or that a purchase happened.

Each transition is atomic, including the final local check + handoff. A
handoff is conservatively considered possibly sent. The environment can
invalidate the target, revoke permission, expire use, stop the worker or
lose a result. Only correlated evidence settles an uncertain handoff.
One-way changes, no new review cycle, no clocks beyond relative ordering,
no provider, process recovery, external idempotency or scheduler fairness.
Finite safety model. Only frozen queued wording is grounded in a reported
probe. Other negative controls are hypothetical design mistakes.
"""

from collections import deque
from typing import NamedTuple


class State(NamedTuple):
    live: bool = True
    page: bool = True
    capable: bool = True
    current: bool = True
    decision: str = "pending"
    route: str = "waiting"
    receipt: str = ""
    outcome: str = "unsent"
    sends: int = 0


def valid(s):
    return s.live and s.page and s.capable and s.current and s.decision == "approve"


def edges(s, policy):
    change = s._replace
    if s.page:
        yield "close page", change(page=False)
    if s.live:
        yield "stop", change(live=False, route="none")
        if s.route == "waiting":
            yield "waiter timeout", change(route="worker")
        if s.decision == "pending" and s.page and s.capable:
            for answer in ("approve", "reject"):
                recipient = "inline" if s.route == "waiting" else "queued"
                yield answer, change(decision=answer, route=recipient)
        if s.route == "inline":
            # A timer callback already scheduled before the commit runs late.
            if policy == "forget-reservation":
                yield "late timeout drops waiter", change(route="none")
            elif policy == "two-receivers":
                yield "late timeout queues too", change(route="both")
            else:
                yield "late timeout ignored", s
        if s.route in ("queued", "inline", "both"):
            queued = s.route == "queued"
            message = s.decision
            if message == "approve" and not valid(s):
                message = "blocked"
                if policy == "frozen-text" and queued and not s.page:
                    message = "approve"
            yield (
                ("admit" if queued else "inline receipt"),
                change(receipt=message, route="queued" if s.route == "both" else "none"),
            )
        if s.decision == "approve" and s.outcome == "unsent":
            if s.capable:
                yield "revoke", change(capable=False)
            if s.receipt == "approve" and s.current:
                yield "use deadline", change(current=False)
        if s.receipt == "approve":
            ready = s.outcome == "unsent" and (valid(s) or policy == "pickup-only")
            replay = s.outcome == "unknown" and policy == "retry-unknown" and valid(s)
            duplicate = s.outcome == "in flight" and policy == "spend-at-result" and valid(s)
            if ready or replay or duplicate:
                yield "dispatch", change(sends=s.sends + 1, outcome="in flight")
    # Late evidence can update history even after stop, without waking work.
    if s.outcome == "in flight":
        yield "lose response", change(outcome="unknown")
        if policy == "close-means-failure" and not s.page:
            yield "infer failure from closure", change(outcome="no effect")
    if s.outcome in ("in flight", "unknown"):
        for result in ("confirmed", "no effect"):
            yield "evidence of " + result, change(outcome=result)


def violation(s, event, t):
    if t.live and t.decision != "pending" and not t.receipt and t.route == "none":
        return "decision stranded"
    if event in ("admit", "inline receipt"):
        if s.receipt:
            return "duplicate receipt"
        if t.receipt == "approve" and not (
            s.live and s.page and s.capable and s.current and s.decision == "approve"
        ):
            return "stale go-ahead"
        if s.decision == "reject" and t.receipt != "reject":
            return "rejection lost"
    if s.route == "inline" and event.startswith("late timeout") and t.route == "worker":
        return "reservation reassigned"
    if t.sends > 1:
        return "second handoff"
    if event == "dispatch" and not (
        s.live and s.page and s.capable and s.current and s.decision == s.receipt == "approve"
    ):
        return "invalid dispatch"
    if t.outcome != s.outcome and t.outcome in ("confirmed", "no effect"):
        if event != "evidence of " + t.outcome or not s.sends:
            return "unsupported result"
    if not s.live and (t.live or s.receipt != t.receipt or s.sends != t.sends):
        return "terminal wake"


def explore(policy):
    todo = deque([State()])
    paths = {State(): ()}
    transitions = 0
    while todo:
        s = todo.popleft()
        for event, t in edges(s, policy):
            transitions += 1
            path = paths[s] + (event,)
            failure = violation(s, event, t)
            if failure:
                return failure, path
            if t not in paths:
                paths[t] = path
                todo.append(t)
    print(
        f"{policy}: {len(paths)} states, {transitions} edges, "
        f"max shortest distance {max(map(len, paths.values()))}, frontier exhausted"
    )
    return None


def replay(*events):
    s = State()
    for event in events:
        s = dict(edges(s, "revised"))[event]
    return s


if __name__ == "__main__":
    controls = {
        "frozen-text": ("stale go-ahead", 4),
        "forget-reservation": ("decision stranded", 2),
        "two-receivers": ("duplicate receipt", 4),
        "pickup-only": ("invalid dispatch", 4),
        "spend-at-result": ("second handoff", 4),
        "retry-unknown": ("second handoff", 5),
        "close-means-failure": ("unsupported result", 5),
    }
    for name, expected in controls.items():
        problem, trace = explore(name)
        assert (problem, len(trace)) == expected, (name, problem, trace)
        print(f"{name} [{problem}] " + " -> ".join(trace))
    result = explore("revised")
    assert result is None, result
    assert replay("approve", "late timeout ignored", "inline receipt") == replay("approve", "inline receipt")
    for start, pickup in [((), "inline receipt"), (("waiter timeout",), "admit")]:
        assert replay(*start, "reject", pickup).receipt == "reject"
        assert replay(*start, "approve", "close page", pickup).receipt == "blocked"
        receipt = (*start, "approve", pickup)
        for loss in ("close page", "revoke", "use deadline", "stop"):
            assert "dispatch" not in dict(edges(replay(*receipt, loss), "revised"))
        sent = (*receipt, "dispatch")
        assert replay(*sent, "evidence of confirmed").outcome == "confirmed"
        for order in [("close page", "lose response"), ("lose response", "close page")]:
            lost = (*sent, *order, "stop")
            assert replay(*lost).outcome == "unknown"
            assert replay(*lost, "evidence of confirmed").outcome == "confirmed"
    print(
        "Both routes covered: rejection, blocked pickup, loss after pickup, "
        "confirmation, both loss orders, late evidence after stop."
    )
