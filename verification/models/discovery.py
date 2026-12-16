"""Finite first-run protocol. Explore to closure, then export selected RPC witnesses.

Two owner devices share one assistant. Each event is a serialized server step.
A restart is between steps. A model call can return later, fail, or become stale.
An inbox represents one sign-in (including one completed outside the chat).
'result' and 'question' classify completed replies, not the truth of their content.
"""
from collections import deque
from pathlib import Path
from typing import NamedTuple
import json
import sys


class State(NamedTuple):
    phase: str = "choose"
    welcome: int = 0
    tap: int = 0
    mail: str = "absent"
    card: bool = False
    last: str = ""
    side: bool = False
    refused: bool = False
    invited: int = 0


def step(s, e, bug=None):
    if e == "restart":
        return s._replace(phase="choose") if s.phase in ("probe", "stale") else s
    if e == "probe" and s.phase == "choose":
        return s._replace(phase="probe")
    if e == "rotate" and s.phase == "probe":
        return s._replace(phase="stale")
    if e == "failure" and s.phase in ("probe", "stale"):
        return s._replace(phase="choose")
    if e == "finish":
        if s.phase == "probe" or (s.phase == "stale" and bug == "credential") or (s.welcome and bug == "duplicate"):
            return s._replace(phase="chat", welcome=s.welcome + 1, last="welcome")
        if s.phase == "stale":
            return s._replace(phase="choose")
    if s.phase != "chat":
        return s
    if e in ("mac", "phone") and (s.last == "welcome" or bug == "stale tap"):
        offer = s.mail == "absent" or (s.mail == "pending" and bug != "early")
        return s._replace(last="discovery", tap=s.tap + 1, card=offer)
    if e == "begin" and s.mail == "absent":
        return s._replace(mail="pending")
    if (e == "connected" and s.mail == "pending") or e == "other inbox":
        return s._replace(mail="ready", card=s.card and (bug == "stale card" or (bug == "wrong provider" and e == "other inbox")))
    if e == "dismiss":
        return s._replace(card=False)
    if e in ("side", "idle"):
        return s._replace(side=e == "side")
    if e == "refuse" and s.last == "working" and bug == "dropped refusal":
        return s
    if e in ("task", "refuse"):
        if s.card and bug == "blocked":
            return s
        return s._replace(last="working", card=False, refused=s.refused or e == "refuse")
    if e in ("result", "question", "error") and s.last == "working":
        return s._replace(last=e)
    # A model attempts to invite on a follow-up. It can be wrong about eligibility.
    if (e == "invite" or (e == "continue" and bug == "interruption")) and (s.last == "result" or (bug == "clarification" and s.last == "question")):
        if (not s.side or bug == "busy") and (not s.refused or bug == "refusal") and (not s.invited or bug == "repeat"):
            return s._replace(invited=s.invited + 1, last="invitation")
    return s


EVENTS = "probe rotate failure finish restart mac phone begin connected dismiss side idle task refuse result question error invite continue".split() + ["other inbox"]


def explore(bug=None):
    todo = deque([(State(), ())])
    seen = {State()}
    edges = 0
    while todo:
        s, path = todo.popleft()
        for e in EVENTS:
            t = step(s, e, bug)
            edges += 1
            trace = path + (e,)
            assert t.welcome == int(t.phase == "chat"), trace
            if t.welcome > s.welcome:
                assert s.phase == "probe" and e == "finish", trace
            if s.welcome:
                assert t.welcome, trace
                if e in ("task", "refuse"):
                    assert t.last == "working" and not t.card, trace
                if e in ("mac", "phone"):
                    if s.last == "welcome":
                        assert t.tap == 1 and t.card == (s.mail != "ready"), trace
                    else:
                        assert s == t, trace
                if e in ("dismiss", "restart"):
                    assert (t.tap, t.invited, t.mail, t.last) == (s.tap, s.invited, s.mail, s.last), trace
                if e == "dismiss":
                    assert not t.card, trace
            assert not t.card or (t.tap == 1 and t.last == "discovery" and t.mail != "ready"), trace
            if s.welcome and (s.refused or e == "refuse"):
                assert t.refused, trace
            if t.invited > s.invited:
                assert e == "invite" and s.last == "result" and not s.side and not s.refused and not s.invited, trace
            # Constructive progress: every reachable prefix can reach a completed ordinary
            # task without tapping discovery, connecting mail, naming, or clearing side work.
            r = t
            if not r.welcome:
                for a in ("restart", "probe", "finish"):
                    r = step(r, a, bug)
            if r.last == "working":
                r = step(r, "result", bug)
            r = step(r, "task", bug)
            assert r.last == "working" and step(r, "result", bug).last == "result", trace
            if s.last == "working" and e in ("result", "question", "error"):
                assert t.last == e, trace
            if s.phase == "probe" and e == "finish":
                assert t.welcome, trace
            if e == "restart" and s.welcome:
                assert t == s, trace
            if t not in seen:
                seen.add(t)
                todo.append((t, trace))
    assert any(s.invited for s in seen) and any(s.card for s in seen)
    print(f"Discovery: {len(seen)} states, {edges} edges, frontier exhausted")


# Executable witnesses. 'setup' combines a successful probe and its reply.
def witnesses():
    for path in (
        "setup mac phone dismiss restart mac task",
        "setup phone restart mac task phone",
        "setup task mac restart phone task",
        "setup mailbox mac task",
        "setup phone mailbox restart task",
        "setup question invite",
        "setup task continue",
        "setup task refuse invite",
        "setup task invite invite",
        "setup task side invite idle invite",
    ):
        s = State()
        steps = []
        for action in path.split():
            for e in {"setup": ("probe", "finish"), "mailbox": ("other inbox",),
                      "task": ("task", "result"), "question": ("task", "question"),
                      "refuse": ("refuse", "result"), "continue": ("continue", "task", "result"),
                      "invite": ("invite", "task", "result")}.get(action, (action,)):
                s = step(s, e)
            steps.append([action, s.welcome, s.tap, int(s.card), s.invited])
        yield steps


if __name__ == "__main__":
    explore()
    for fault in ("credential", "duplicate", "stale tap", "early", "stale card", "blocked",
                  "clarification", "busy", "refusal", "repeat", "wrong provider", "dropped refusal", "interruption"):
        try:
            explore(fault)
        except AssertionError as exc:
            print("Rejected", fault, exc)
        else:
            raise AssertionError(fault)
    file = Path(__file__).resolve().parents[1] / "discovery.json"
    expected = json.dumps(list(witnesses()), indent=None).replace("]], [[", "]],\n [[") + "\n"
    if "--write" in sys.argv:
        file.write_text(expected)
    assert file.read_text() == expected, "rerun discovery.py --write and review the RPC traces"
