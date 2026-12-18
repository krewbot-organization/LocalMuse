"""Finite design comparison for the iPhone. Run with Python 3.12 and assertions.

Source snapshot 2fe8d410: AssistantList.forget/followPendingAssistant,
AccountSignIn.NoAssistantYet, AccountJoin.joinAll, PhoneModel.watchAccount,
Screens.DevicesView/AssistantHomeCard, Session.removeDevice and CloudSetup.getAnother.
One approved owner, one phone, one self-hosted Mac M and one owned cloud C.
Each edge is an atomic UI action or callback. Successful writes, no external
revocation, credentials keyed by server. Rejoin is possible, not guaranteed.
An account refresh can fail forever. Recovery checks require an available
path, not eventual progress. Billing means in-app navigation, not a charge.
The other device, guest and invitation rules are separate finite slices.
These are design contracts, not proofs of Swift or of third-party services.
"""
from collections import deque
from dataclasses import dataclass, replace
from itertools import product


@dataclass(frozen=True)
class Phone:
    local: str = "C"
    active: str = "C"
    signed: bool = True
    hidden: bool = False
    online: bool = True
    pending: str = ""  # a removal callback still in flight
    renewing: bool = True


def add(s, target, select=True):
    ids = "".join(sorted(set(s.local + target)))
    return replace(s, local=ids, active=target if select or not s.active else s.active,
                   hidden=False if target == "C" else s.hidden)


def forget(s, target):
    ids = s.local.replace(target, "")
    return replace(s, local=ids, active=ids[:1] if s.active == target else s.active)


def edges(s, policy):
    current = policy == "current"
    yield "toggle network", replace(s, online=not s.online)
    yield "restart", replace(s, pending="")
    if s.signed:
        yield "sign out", replace(forget(s, "C"), signed=False, pending="")
    elif s.online:
        yield "sign in", replace(s, signed=True)
    if s.signed and s.online and "C" not in s.local:
        if not s.hidden or policy == "ignore-hide":
            yield "account joins missing C", add(s, "C", select=current or policy == "steal-focus")
        yield "open owned C", add(s, "C")
    if s.online and not s.pending:
        yield "pair M", add(s, "M")
    for item in s.local:
        if item != s.active:
            yield "switch to " + item, replace(s, active=item)
        if item == "M" or current:
            yield "forget " + item, forget(s, item)
        elif policy != "keep":
            yield "hide C", replace(forget(s, "C"), hidden=True)
    if current and s.active and s.online and not s.pending:
        yield "remove this phone from " + s.active, replace(s, pending=s.active)
    if s.pending:
        yield "receive removal reply", replace(forget(s, s.active), pending="")
    if s.renewing and (not current or (s.local and s.signed)):
        yield "open billing", s
        if s.online:
            yield "cancel renewal", replace(s, renewing=False)


def explore(policy):
    start = Phone()
    paths = {start: ()}
    queue = deque([start])
    failures = {}
    count = 0
    while queue:
        s = queue.popleft()
        assert len(set(s.local)) == len(s.local)
        assert s.active in s.local if s.local else not s.active
        # The owner must have a billing entry point without first joining.
        if policy in ("keep", "hide"):
            # M is independently paired. Account transitions cannot erase it.
            if not s.signed:
                assert "C" not in s.local
                if s.online:
                    assert any(a == "pair M" and t.active == "M" and not t.signed
                               for a, t in edges(s, policy))
            if s.signed or s.online:
                action = "sign out" if s.signed else "sign in"
                result, = (t for a, t in edges(s, policy) if a == action)
                assert result.signed != s.signed
                assert set(result.local) == set(s.local) - {"C"}
                assert result.renewing == s.renewing
            if s.hidden:
                assert "C" not in s.local
            if s.signed and s.online and "C" not in s.local:
                assert any(a == "open owned C" and t.active == "C" for a, t in edges(s, policy))
            if s.renewing:
                assert any(a == "open billing" for a, _ in edges(s, policy))
                if s.online:
                    assert any(a == "cancel renewal" and t == replace(s, renewing=False)
                               for a, t in edges(s, policy))
        # Only assert the current gap on the signed-in, no-session surface.
        if s.renewing and s.signed and not s.local:
            if not any(a == "open billing" for a, _ in edges(s, policy)):
                failures.setdefault("no direct billing path", paths[s])
        for event, t in edges(s, policy):
            count += 1
            path = paths[s] + (event,)
            if t not in paths:
                paths[t] = path
                queue.append(t)
            if event in ("pair M", "account joins missing C", "open owned C"):
                target = event[-1]
                assert set(t.local) == set(s.local) | {target}
                if event != "account joins missing C" or not s.active:
                    assert t.active == target
            if event == "receive removal reply" and set(t.local) != set(s.local) - {s.pending}:
                failures.setdefault("wrong target", path)
            if event == "account joins missing C" and s.hidden:
                failures.setdefault("hidden assistant returns", path)
            if event.startswith("forget") or event.startswith("hide"):
                if any(u == s for a, u in edges(t, policy) if a == "account joins missing C"):
                    failures.setdefault("undo by auto-join", path + ("account joins missing C",))
            if event == "restart":
                assert (s.local, s.active, s.hidden) == (t.local, t.active, t.hidden)
            if event != "cancel renewal":
                assert s.renewing == t.renewing
            if event == "account joins missing C" and s.active and t.active != s.active:
                failures.setdefault("automatic focus change", path)
    return len(paths), count, failures


def device_cases(current):
    """One hosted owner/guest, an active phone and another account or invited
    device. Check the effect permitted from *this server's* Devices page.
    Current account-wide removal requires approved same-account credentials.
    The existing confirmation actually warns about it. This is a scope gap.
    """
    failures = set()
    for guest, online, target in product((False, True), (False, True),
                                         ("self", "host", "account", "invite")):
        effect = "none"
        if online and not guest and target != "host":
            if current:
                effect = "account" if target == "account" else "server"
            elif target == "invite":
                effect = "server"
        if target == "self" and effect != "none":
            failures.add("self removal")
        if effect == "account":
            failures.add("account-wide removal")
        if guest or target == "host" or not online:
            assert effect == "none"
        if target == "invite" and online and not guest:
            assert effect == "server"
    return failures


def invitations(broken=False):
    """Proposed invite. One request for A, one generation of access.
    Switch, close, loss of role, or replacement invalidates pending work.
    No assumption that the remote code is revoked by local dismissal.
    A copied token can be spent once before the server expiry.
    """
    cases = 0
    for events in product(("switch", "cancel", "close", "revoke", "replace",
                           "reply", "expire", "redeem"), repeat=5):
        live, valid, pending, copied, spent = True, True, True, False, False
        for ev in events:
            should_copy = ev == "reply" and live and valid and pending
            should_spend = ev == "redeem" and copied and valid
            old_spent = spent
            if ev in ("switch", "cancel", "close", "revoke", "replace"):
                live = False
                if not broken:
                    pending = False
            elif ev == "expire":
                valid = False
            elif ev == "reply" and pending:
                pending = False
                if valid:
                    if not live:
                        return events
                    copied = True
            elif ev == "redeem" and copied and valid:
                assert not spent
                spent, valid = True, False
            if should_copy:
                assert copied
            assert spent == (old_spent or should_spend)
        cases += 1
    return cases


def delayed_reply(broken=False):
    """Proposed: one request for A outstanding. A session generation and
    a selection revision are compared separately. ABA is a real switch.
    A newer sign-in, even into the same account, is a new generation.
    """
    for op in ("join", "leave"):
        for prefix in product(("switch B", "switch A", "sign out", "sign in",
                               "revoke A", "replace A", "cancel", "idle"), repeat=4):
            active = "B" if op == "join" else "A"
            here = {"B"} if op == "join" else {"A", "B"}
            generation = 0
            selection = 0
            for event in prefix:
                if event.startswith("switch") and event[-1] in here:
                    active = event[-1]
                    selection += 1
                elif event == "sign out" or event == "revoke A":
                    generation += 1
                    here.discard("A")
                    active = "B"
                elif event == "replace A":
                    generation += 1
                    here.add("A")
                elif event in ("cancel", "sign in"):
                    generation += 1
            old = (here.copy(), active)
            if generation == 0 or broken:
                if op == "join":
                    here.add("A")
                    if selection == 0:
                        active = "A"
                else:
                    here.discard("A")
                    active = "B"
            invalid = any(e in ("sign out", "sign in", "revoke A", "replace A", "cancel") for e in prefix)
            if invalid and (here, active) != old:
                return prefix
            if not invalid:
                assert ("A" in here) == (op == "join")
                if op == "join":
                    assert active == ("B" if "switch B" in prefix else "A")
                else:
                    assert active == "B"
            assert "B" in here and active in here
    return None


def plans(broken=""):
    """Proposed single hosted allocation. Track a live server, one ended
    allocation awaiting resubscription, or no allocation. Provider approvals
    and restores are for this owner only. No refunds or deletion modeled.
    """
    seen = {("none", 0)}
    queue = deque(seen)
    while queue:
        phase, servers = queue.popleft()
        for event in ("subscribe", "approve", "restore entitlement", "decline",
                      "cancel renewal", "end term", "resize", "remove phone", "restart"):
            state, count = phase, servers
            if event == "subscribe" and phase in ("none", "ended"):
                state = "pending"
            elif (event == "approve" and phase == "pending") or event == "restore entitlement":
                # A verified, currently paid entitlement, retaining its renewal flag.
                state = "nonrenewing" if phase == "nonrenewing" and broken != "renew" else "active"
                count = servers + 1 if broken == "duplicate" else 1
            elif event == "decline" and phase == "pending":
                state = "ended" if servers else "none"
            elif event == "cancel renewal" and phase == "active":
                state = "nonrenewing"
            elif event == "end term" and phase == "nonrenewing":
                state = "ended"
            if count > 1:
                return event
            if phase == "pending" and event == "approve":
                assert (state, count) == ("active", 1)
            if phase == "pending" and event == "decline":
                assert (state, count) == ("ended" if servers else "none", servers)
            if phase == "active" and event == "cancel renewal":
                assert (state, count) == ("nonrenewing", 1)
            if phase == "nonrenewing" and event == "end term":
                assert (state, count) == ("ended", 1)
            if event in ("remove phone", "restart", "resize"):
                assert (state, count) == (phase, servers)
            if phase == "active" and event == "subscribe":
                assert (state, count) == (phase, servers)
            if phase == "nonrenewing" and event == "restore entitlement":
                # Restoring a still-valid entitlement must not turn renewal on.
                if state != phase:
                    return "restore restarted renewal"
            if (state, count) not in seen:
                seen.add((state, count))
                queue.append((state, count))
    assert {("active", 1), ("nonrenewing", 1), ("ended", 1),
            ("pending", 1), ("pending", 0)} <= seen
    return None


if __name__ == "__main__":
    for policy in ("current", "steal-focus", "keep", "hide", "ignore-hide"):
        states, transitions, issues = explore(policy)
        print(policy, states, transitions, issues)
        if policy == "current":
            assert set(issues) == {"wrong target", "no direct billing path",
                                   "undo by auto-join", "automatic focus change"}
        elif policy == "ignore-hide":
            assert "hidden assistant returns" in issues
        elif policy == "steal-focus":
            assert "automatic focus change" in issues
        else:
            assert not issues
    assert device_cases(True) == {"self removal", "account-wide removal"}
    assert not device_cases(False)
    assert invitations() == 8 ** 5
    assert isinstance(invitations(broken=True), tuple)
    assert delayed_reply() is None
    assert delayed_reply(broken=True) is not None
    assert plans() is None
    assert plans("renew") == "restore restarted renewal"
    assert plans("duplicate") is not None
    print("Device scopes: 16 per design. Invite traces: 32768. Negative controls rejected.")
