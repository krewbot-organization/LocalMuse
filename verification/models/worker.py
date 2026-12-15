#!/usr/bin/env python3
"""Worker lifecycle design experiment. Python 3.9+, no dependencies.

Sources (2026-12-15): KrewBot c9e88b1 server/src/turns/turn-runner.ts
470-488, 1135-1145, 1285-1367, 1379-1446. Workers D50, D53, D57-58.
approval_design_20261215T122730Z.md, Hard cases, Engine switches mid-run.
These are competing policy models, not traces from the server or either engine.

Proposed: queued -> admitted attempt -> waiting -> answer -> queued.
Sleep invalidates the logical attempt before requesting a stop. Wake requeues.
Stop/restart immediately retire interactive authority, independent of engine ack.
A delayed result may arrive even after cancellation. No assumption of prompt timers.
Only logical ownership modeled. Physical cancellation, transport, external effects,
fairness, multiple questions, slot reservations and schedule runs are out of scope.
"""

from collections import deque
from typing import NamedTuple

LIFE, WAIT, MAX_RUNS = 24, 2, 3  # units of 15 minutes
TERMINAL = {"done", "stopped", "expired", "restart"}


class State(NamedTuple):
    phase: str = "queued"
    engine: str = "Claude"
    owner: str = ""
    attempt: int = 0
    callbacks: int = 0  # one bit per outstanding result
    asleep: bool = False
    busy: bool = False  # other worker holds the one logical slot
    now: int = 0
    due: int = LIFE


def end(s, reason):
    return s._replace(phase=reason, owner="", due=LIFE)


def edges(s, flaw):
    # Event, new state, optional externally observable effect.
    # Advancing time does not run the timer. The next command must check the clock.
    if s.phase not in TERMINAL:
        for t in sorted({s.now + 1, s.due, LIFE - 1, LIFE}):
            if s.now < t <= LIFE:
                yield f"time={t}", s._replace(now=t), ""
        if s.now >= s.due:
            yield "timer", end(s, "expired"), ""
        yield "restart", end(s, "restart"), ""
        other = "OpenCode" if s.engine == "Claude" else "Claude"
        yield "switch", s._replace(engine=other), ""
        if s.asleep:
            yield "wake", s._replace(asleep=False), ""
        else:
            held = end(s, "queued") if s.owner else s
            yield "sleep", held._replace(asleep=True), ""
        if not s.owner:
            yield "free" if s.busy else "occupy", s._replace(busy=not s.busy), ""
        dest = s.engine if flaw == "settings" and s.owner else s.owner
        yield "stop", end(s, "stopped"), dest
        if s.owner and s.now < s.due:
            yield "correct", s, dest
    if not s.asleep and s.phase == "queued" and s.attempt < MAX_RUNS:
        if (not s.busy or flaw == "capacity") and (s.now < LIFE or flaw == "timer"):
            n = s.attempt + 1
            yield (
                f"admit #{n} {s.engine}",
                s._replace(phase="running", attempt=n, owner=s.engine, callbacks=s.callbacks | (1 << n)),
                "",
            )
    if s.phase == "waiting" and not s.asleep:
        if s.now < s.due or (flaw == "inclusive" and s.now == s.due):
            yield "answer", end(s, "queued"), ""
    for n in range(1, s.attempt + 1):
        bit = 1 << n
        if not s.callbacks & bit:
            continue
        consumed = s._replace(callbacks=s.callbacks ^ bit)
        matches = s.owner and (n == s.attempt or flaw == "worker-id")
        if (matches and s.now < s.due) or (flaw == "cancel" and s.phase == "stopped"):
            yield f"finish #{n}", end(consumed, "done"), n
            due = s.now + WAIT
            if flaw != "reset":
                due = min(due, LIFE)
            yield f"ask #{n}", consumed._replace(phase="waiting", owner="", due=due), n
        else:
            if matches and s.now >= s.due:
                consumed = end(consumed, "expired")
            yield f"ignore #{n}", consumed, ""


def violation(a, event, b, effect):
    if a.phase in TERMINAL and b.phase != a.phase:
        return "terminal changed"
    if b.busy and b.owner:
        return "slot overbooked"
    if event in ("stop", "correct") and effect != a.owner:
        return "wrong engine"
    if isinstance(effect, int) and (effect != a.attempt or a.phase != "running"):
        return "stale result"
    if event == "answer" and a.now >= a.due:
        return "late answer"
    if event.startswith("admit") and (a.asleep or a.now >= LIFE or b.owner != a.engine):
        return "invalid admission"
    if event.startswith("ask") and b.due != min(LIFE, a.now + WAIT):
        return "wrong wait deadline"
    if b.phase != "waiting" and b.due != LIFE:
        return "lifetime moved"
    if bool(b.owner) != (b.phase == "running") or (b.owner and b.asleep):
        return "invalid ownership"
    if b.owner and not b.callbacks & (1 << b.attempt):
        return "lost callback"


def explore(flaw=""):
    queue = deque([(State(), ())])
    seen, coverage, count = {State()}, set(), 0
    longest = 0
    while queue:
        s, path = queue.popleft()
        longest = max(longest, len(path))
        for event, b, effect in edges(s, flaw):
            count += 1
            problem = violation(s, event, b, effect)
            if problem:
                return problem, path + (event,)
            coverage.add(event.split()[0])
            if event == "correct" and s.engine != s.owner:
                coverage.add("pinned-" + effect)
            if event.startswith("ignore") and s.owner and s.now < s.due:
                coverage.add("old-during-new")
            if event.startswith("ignore") and s.phase in TERMINAL:
                coverage.add("late-" + s.phase)
            if event.startswith("ask") and s.now + WAIT > LIFE:
                coverage.add("capped-wait")
            if event == "answer" and s.now == s.due - 1:
                coverage.add("before-deadline")
            if event == "timer" and s.now == s.due:
                coverage.add("exact-" + s.phase)
            if b not in seen:
                queue.append((b, path + (event,)))
                seen.add(b)
    expected = {
        "capped-wait",
        "before-deadline",
        "answer",
        "ask",
        "finish",
        "wake",
        "old-during-new",
        "free",
        "pinned-Claude",
        "pinned-OpenCode",
        "late-stopped",
        "late-restart",
        "exact-waiting",
        "exact-running",
        "exact-queued",
        "late-expired",
    }
    assert expected <= coverage, expected - coverage
    return None, (len(seen), count, len(expected), longest)


if __name__ == "__main__":
    for mutant, expected in {
        "settings": "wrong engine",
        "worker-id": "stale result",
        "cancel": "terminal changed",
        "capacity": "slot overbooked",
        "timer": "invalid admission",
        "inclusive": "late answer",
        "reset": "wrong wait deadline",
    }.items():
        problem, trace = explore(mutant)
        assert problem == expected, (mutant, problem, trace)
        print(mutant, problem, " | ", " -> ".join(trace))
    error, stats = explore()
    assert not error, (error, stats)
    print(
        f"PASS frontier exhausted, max shortest distance {stats[3]}, {stats[0]} distinct states, {stats[1]} edges, "
        f"{stats[2]} coverage checks. One worker, up to {MAX_RUNS} attempts."
    )
