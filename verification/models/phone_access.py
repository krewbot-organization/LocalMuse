"""Cross-flow companion to phone_navigation.py. Run with Python 3.12.

One phone, one direct Mac, two successive accounts (one cloud each), one
in-flight cloud join. Actions and durable local writes are atomic. Stale
means an intervening sign-out, even when signing back into the same account.
A pending revoke represents all retired Mac passes, never the current pass.
Delivery requires connectivity. Sign-out denotes successful completion.
No combined credentials for one host, external revocation, provider or UI.
Baseline slices reflect PhoneModel.watchAccount, KrewBotAccount.leave and
AccountJoin.joinAll at 2fe8d410. Other transitions specify the proposal.
"""
from collections import deque
from dataclasses import dataclass, replace


@dataclass(frozen=True)
class State:
    account: str = ""
    cloud: str = ""
    mac: bool = False
    active: str = ""
    online: bool = True
    refreshed: bool = False
    joining: str = ""
    stale: bool = False
    pending: bool = False


def steps(s, fault):
    yield "network", replace(s, online=not s.online)
    yield "restart", replace(s, refreshed=False, joining="", stale=False,
                             pending=False if fault == "drop" else s.pending)
    if s.mac:
        yield "forget Mac", replace(s, mac=False, pending=True, active=s.cloud)
        yield "open Mac", replace(s, active="M")
    if s.cloud:
        yield "open cloud", replace(s, active=s.cloud)
    if not s.online:
        return
    if not s.mac:
        yield "pair Mac", replace(s, mac=True, active="M")
    if s.pending:
        if fault == "revoke replacement":
            yield "ack", replace(s, pending=False, mac=False, active=s.cloud)
        else:
            yield "ack", replace(s, pending=False)
    if s.account:
        yield "refresh", replace(s, refreshed=True)
        keep = fault == "cold" and not s.refreshed and s.cloud
        yield "sign out", replace(s, account="", refreshed=False,
            cloud=s.cloud if keep else "", active="M" if s.mac else "",
            stale=bool(s.joining))
        if s.refreshed and not s.cloud and not s.joining:
            yield "join", replace(s, joining=s.account)
    else:
        for user in "AB":
            yield "sign in " + user, replace(s, account=user, refreshed=True)
    if s.joining:
        done = replace(s, joining="", stale=False)
        yield "cancel", done
        if not s.stale or fault == "late" or (fault == "same user" and s.account == s.joining):
            done = replace(done, cloud=s.joining, active=s.active or s.joining)
        yield "reply", done


def check(fault=""):
    queue = deque([State()])
    paths = {State(): ()}
    count = 0
    while queue:
        s = queue.popleft()
        options = dict(steps(s, fault))
        assert options["network"] == replace(s, online=not s.online)
        if s.online:
            if s.joining:
                assert options["cancel"] == replace(s, joining="", stale=False)
                assert "reply" in options
            if not s.mac:
                assert options["pair Mac"].mac and options["pair Mac"].active == "M"
            if s.pending:
                assert not options["ack"].pending
            if s.account:
                assert not options["sign out"].account
                if not s.cloud and not s.joining:
                    if s.refreshed:
                        assert options["join"].joining == s.account
                    else:
                        assert options["refresh"].refreshed
            else:
                assert all(options["sign in " + u].account == u for u in "AB")
        if s.mac:
            assert options["open Mac"].active == "M"
            assert options["forget Mac"].pending and not options["forget Mac"].mac
        if s.cloud:
            assert options["open cloud"].active == s.cloud
        for action, t in options.items():
            count += 1
            path = paths[s] + (action,)
            if t.cloud and t.cloud != t.account:
                return path, "foreign cloud"
            if action == "reply":
                if s.stale and t.cloud:
                    return path, "obsolete session"
                if not s.stale:
                    assert t.cloud == s.account
                assert not s.active or t.active == s.active
            if action not in ("pair Mac", "forget Mac") and s.mac != t.mac:
                return path, "wrong pass"
            if s.pending and action != "ack" and not t.pending:
                return path, "lost revocation"
            if action == "ack":
                assert t == replace(s, pending=False)
            if action not in ("reply", "sign out"):
                assert s.cloud == t.cloud
            if action != "sign out" and not action.startswith("sign in"):
                assert s.account == t.account
            if action not in ("pair Mac", "forget Mac", "sign out", "open Mac", "open cloud", "reply"):
                assert s.active == t.active
            if action == "restart":
                assert t == replace(s, refreshed=False, joining="", stale=False)
            sessions = ({"M"} if t.mac else set()) | ({t.cloud} if t.cloud else set())
            assert t.active in sessions if sessions else not t.active
            if t not in paths:
                paths[t] = path
                queue.append(t)
    for user in "AB":
        assert any(s.account == s.cloud == user and s.mac and s.pending for s in paths)
    return len(paths), count


if __name__ == "__main__":
    for fault, expected in (("cold", "foreign cloud"), ("late", "foreign cloud"),
                            ("same user", "obsolete session"), ("drop", "lost revocation"),
                            ("revoke replacement", "wrong pass")):
        path, violation = check(fault)
        print(fault, path, violation)
        assert violation == expected
    states, edges = check()
    assert isinstance(states, int)
    print("Proposed access cycles:", states, "states,", edges, "transitions")
