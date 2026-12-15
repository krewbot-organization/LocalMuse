"""A short-wait checkout and its replacement worker turn.
Composes recipient cancellation, one grant, an irreversible external send,
receipt loss and local closure. One live owner and one interrupted inline call.
Observed fact (world) is unavailable to the local decision rules. Commit of a
claim must precede dispatch. The crash cut before external send is deliberate.
No external idempotency assumed. An engine interruption can recover locally.
Stop or host restart ends this activity, with no resumed send.
"""

from collections import deque
from typing import NamedTuple


class State(NamedTuple):
    owner: str = "inline"
    stage: str = "waiting"
    route: str = ""
    page: bool = True
    sends: int = 0
    effects: int = 0
    outstanding: bool = False


def steps(s, m):
    edit = s._replace
    if s.owner:
        yield "stop", edit(owner="", route="")
        if s.page:
            yield "close page", edit(page=False)
        if s.stage == "waiting" and s.page:
            yield "approve", edit(stage="ready", route=s.owner)
        if s.owner == "inline":
            target = "worker" if s.stage == "ready" else ""
            stage = s.stage
            if m == "pin to dead waiter" and s.stage == "ready":
                target = "inline"
            if s.stage in ("claimed", "sent"):
                if m == "forget on loss":
                    stage = "ready"
                    target = "worker"
                else:
                    stage = "unknown"
            yield "interrupt inline turn", edit(owner="worker", stage=stage, route=target)
        if s.stage == "ready" and s.owner == s.route and s.page:
            yield "reserve before send", edit(stage="claimed", route="")
        if s.stage == "claimed" and (s.page or m == "check at claim only"):
            yield "send", edit(stage="sent", sends=s.sends + 1, outstanding=True)
        if s.stage in ("claimed", "ready", "waiting") and not s.page:
            yield "report target loss", edit(stage="closed", route="")
        if s.stage == "sent" and not s.outstanding:
            yield "receipt lost", edit(stage="unknown")
        if s.stage == "unknown" and m == "assume no effect":
            yield "infer no effect", edit(stage="failed")
    if s.outstanding:
        for i in [0, 1]:
            yield ["store declines", "store accepts"][i], edit(effects=s.effects + i, outstanding=False)
    if s.stage in ("unknown", "sent") and not s.outstanding and s.sends:
        yield "verify receipt", edit(stage="confirmed" if s.effects else "failed")


def search(m):
    paths = {State(): ()}
    q = deque(paths)
    count = 0
    while q:
        s = q.popleft()
        for e, t in steps(s, m):
            count += 1
            if t.sends > 1:
                return "second send", paths[s] + (e,)
            if t.owner and t.stage == "ready" and t.route != t.owner:
                return "orphaned decision", paths[s] + (e,)
            if e == "send" and not s.page:
                return "target gone", paths[s] + (e,)
            if t.stage == "failed" and (t.effects or t.outstanding):
                return "false failure", paths[s] + (e,)
            if t not in paths:
                paths[t] = paths[s] + (e,)
                q.append(t)
    # There is no perfect local automatic retry. Same local knowledge,
    # different real outcome. Check both concrete worlds are reachable.
    worlds = [
        s for s in paths if s.owner == "worker" and s.stage == "unknown" and s.page and not s.outstanding
    ]
    assert {s.effects for s in worlds} == {0, 1}
    assert any(s.sends == 0 for s in worlds)
    for n in [0, 1]:
        witness = min((paths[s] for s in worlds if s.effects == n), key=len)
        print("hidden effects", n, " -> ".join(witness))
    print(f"revised: {len(paths)} states, {count} edges, frontier exhausted")


if __name__ == "__main__":
    for m, issue in [
        ("pin to dead waiter", "orphaned decision"),
        ("forget on loss", "second send"),
        ("check at claim only", "target gone"),
        ("assume no effect", "false failure"),
    ]:
        found, trace = search(m)
        assert found == issue
        print(m + " [" + issue + "] " + " -> ".join(trace))
    assert search("revised") is None
