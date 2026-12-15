#!/usr/bin/env python3
"""Two-device approval study. Run with python3, assertions enabled.
Source anchors at c9e88b1, apps/LocalMuseCore/Sources/LocalMuseCore/Session.swift
1106–1132 sync before consuming stream, 1233–1257 cursor before lists,
1554–1563 gap guard, 1588–1589 by-ID update, 1692–1710 catch-up,
1976–1996 withdrawal callback writes row outside ordered stream.
server/src/rpc/handlers.ts 180,207 list and withdraw. See approval_design_20261215T122730Z.md.

Assumptions, not a Swift simulator. One server lifetime. Seq 1 contains two
pending siblings A,B. Each has one irreversible decision. Server serializes
commands, first wins per ID. Mac approves, phone rejects. Either can submit
either ID. One outstanding command/device. A timeout may lead to withdrawal
before command acceptance, returning pending. Its callback may be scheduled
late, even across reconnect. This models local scheduling, not WS reordering.
Network can omit an earlier event. Catch-up or reconnect can read a complete
log. Full sync uses an ideal consistent cut for both rows (a proposed contract).
The projection excludes messages, history caps, expiry, grants, server resets,
live-only resources and optional RPCs. No liveness under indefinite loss.
"""

from collections import deque
from typing import NamedTuple


NAMES = ("Mac", "Phone")


class Device(NamedTuple):
    phase: str = "offline"
    seq: int = 0
    rows: str = "??"
    cut: int = 0
    command: str = ""
    callback: str = ""


def put(rows, key, answer):
    return answer + rows[1] if key == "A" else rows[0] + answer


def replay(rows, log, seq, end):
    for key, answer in log[seq - 1 : end - 1]:
        rows = put(rows, key, answer)
    return rows


def snapshot(log, end):
    return replay("pp", log, 1, end)


def edges(state, fault):
    log, *devices = state
    head = 1 + len(log)
    for i, d in enumerate(devices):

        def step(action, history=log, **changes):
            copies = devices.copy()
            copies[i] = d._replace(**changes)
            return NAMES[i] + " " + action, (history, *copies)

        if d.callback:
            # Revised: RPC completes the attempt only. Sync owns the rows.
            rows = put(d.rows, d.callback, "p") if fault == "late RPC" else d.rows
            yield step("receive pending reply " + d.callback, callback="", rows=rows)
        if d.command:
            key = d.command
            if snapshot(log, head)["AB".index(key)] == "p":
                answer = "yr"[i]
                yield step("commit " + key + "=" + answer, log + ((key, answer),), command="")
                yield step("timeout withdraw " + key, command="", callback=key)
            else:
                yield step("conflict " + key, command="")
        if d.phase == "loading":
            yield step("fail list", phase="offline", cut=0)
            yield step(
                f"install baseline @{d.cut}", phase="online", seq=d.cut, rows=snapshot(log, d.cut), cut=0
            )
            continue
        if d.phase == "offline":
            if d.seq:
                yield step(
                    f"resume @{d.seq} to {head}",
                    phase="online",
                    seq=head,
                    rows=replay(d.rows, log, d.seq, head),
                )
            # Also model a forced resync if prior history is unavailable.
            # Invalidate the cursor until all required lists have succeeded.
            yield step(
                f"start baseline @{head}",
                phase="loading",
                cut=head,
                seq=head if fault == "early cursor" else 0,
            )
            continue
        yield step("disconnect", phase="offline")
        if not d.command and not d.callback:
            for key, value in zip("AB", d.rows):
                if value == "p":
                    yield step("send " + key, command=key)
        for seq in range(d.seq + 1, head + 1):
            gap = seq > d.seq + 1
            if gap and fault != "skip gap":
                yield step(f"gap @{seq}, catch up", seq=head, rows=replay(d.rows, log, d.seq, head))
            else:
                yield step(f"receive @{seq}", seq=seq, rows=put(d.rows, *log[seq - 2]))


def violation(state):
    log, *devices = state
    for i, d in enumerate(devices):
        if d.phase == "online":
            expected = snapshot(log, d.seq)
            if d.rows != expected:
                return f"{NAMES[i]} @{d.seq} shows {d.rows}, expected {expected}"


def explore(fault):
    initial = ((), Device("online", 1, "pp"), Device())
    queue = deque([(initial, 0)])
    parent = {initial: None}
    coverage = set()
    transitions = drained = 0
    longest = 0
    while queue:
        state, depth = queue.popleft()
        longest = max(longest, depth)
        error = violation(state)
        if error:
            assert fault, error
            path = []
            while parent[state]:
                state, label = parent[state]
                path.append(label)
            print(f"{fault}, shortest ({depth}):", " -> ".join(reversed(path)), "|", error)
            return depth
        log, *devices = state
        if len(log) == 2:
            coverage.add("".join(k for k, _ in log))
        # Conditional convergence. Stop new writes, deliver all old callbacks,
        # disconnect, successfully reconnect each device via its actual edges.
        if not fault and all(not d.command for d in devices):
            current = state
            for i, name in enumerate(NAMES):
                d = current[i + 1]
                actions = ["receive pending"] if d.callback else []
                if d.phase == "online":
                    actions.append("disconnect")
                if d.phase == "loading":
                    actions.append("fail list")
                actions += ["resume"] if d.seq else ["start baseline", "install baseline"]
                for prefix in actions:
                    current = next(s for a, s in edges(current, fault) if a.startswith(name + " " + prefix))
                    assert not violation(current)
            assert all(
                d.phase == "online" and d.seq == len(log) + 1 and d.rows == snapshot(log, len(log) + 1)
                for d in current[1:]
            )
            drained += 1
        for label, child in edges(state, fault):
            transitions += 1
            coverage.add(label.split()[1])
            if "pending reply" in label:
                d = devices[NAMES.index(label.split()[0])]
                if d.rows["AB".index(d.callback)] in "yr":
                    coverage.add("late-reply-after-decision")
            if "install baseline" in label and child[1 + NAMES.index(label.split()[0])].seq < len(log) + 1:
                coverage.add("write-during-load")
            if child not in parent:
                parent[child] = (state, label)
                queue.append((child, depth + 1))
    assert not fault, "missed negative control"
    assert {
        "AB",
        "BA",
        "fail",
        "resume",
        "gap",
        "timeout",
        "conflict",
        "late-reply-after-decision",
        "write-during-load",
    } <= coverage
    print(
        f"PASS frontier exhausted, max shortest distance {longest}, {len(parent)} states, {transitions} edges, {drained} recovery checks"
    )
    print("Covered", *sorted(coverage))


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run without -O")
    print("Rows AB: ? unknown, p pending, y approved, r rejected")
    for mode, length in [("early cursor", 3), ("late RPC", 8), ("skip gap", 5)]:
        assert explore(mode) == length
    explore(None)
