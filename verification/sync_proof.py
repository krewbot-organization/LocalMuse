"""Inductive reference model. See sync_scope.md for correspondence and exclusions."""

from typing import NamedTuple
from z3 import And, Or, Not, Implies, If, Ints, Bools, IntVal, BoolVal

T, F = BoolVal(True), BoolVal(False)
Z = IntVal(0)


def choose(test, yes, no):
    return type(no)(*(If(test, a, b) for a, b in zip(yes, no)))


class Cursor(NamedTuple):
    epoch: object
    seq: object
    ready: object
    covered: object  # ghost for an arbitrary positive durable position k


def prefix(s, k):
    return And(s.epoch >= 0, s.seq >= 0, Implies(Not(s.ready), s.seq == 0), s.covered == (k <= s.seq))


def receive(s, k, event, epoch, start, end, fault=None):
    current = Or(epoch == s.epoch, fault == "ignore_epoch")
    if event == "reconnect":
        return s._replace(epoch=s.epoch + 1)
    if event == "resync":
        return choose(current, Cursor(s.epoch + 1, Z, F, F), s)
    if event in ("snapshot", "failed"):
        install = And(current, Not(s.ready), end >= 0)
        if event == "failed":
            return choose(And(install, fault == "early"), s._replace(seq=end, ready=T), s)
        return choose(install, Cursor(s.epoch, end, T, k <= end), s)
    if event == "live":
        contiguous = Or(end == s.seq + 1, And(fault == "zero", s.seq == 0, end > 0))
        take = And(current, s.ready, contiguous)
        return choose(take, s._replace(seq=end, covered=Or(s.covered, k == end)), s)
    if event == "replay":
        take = And(current, s.ready, start >= 0, Or(start <= s.seq, fault == "hole"), end > s.seq)
        # A complete response certifies exactly the interval (start, end].
        return choose(take, s._replace(seq=end, covered=Or(s.covered, And(start < k, k <= end))), s)
    raise ValueError(event)


class Mail(NamedTuple):
    attempt: object
    pending: object
    sending: object
    flight: object
    dispatched: object
    remembered: object  # server deduplication record
    inserts: object  # ghost count of fresh server writes
    rows: object  # visible canonical rows for this key


def unique(m):
    return And(
        m.attempt >= 0,
        Implies(m.sending, m.pending),
        Implies(m.flight, And(m.pending, m.dispatched)),
        Implies(m.remembered, m.dispatched),
        m.inserts == If(m.remembered, 1, 0),
        m.rows >= 0,
        m.rows <= m.inserts,
        m.rows + If(m.pending, 1, 0) <= 1,
    )


def mail(m, event, arg, fault=None):
    if event == "send":
        return choose(And(m.sending, Not(m.flight)), m._replace(dispatched=T, flight=T), m)
    if event == "lost":
        return m._replace(flight=F)
    if event == "timeout":
        return choose(And(m.sending, Or(arg == m.attempt, fault == "old_timer")), m._replace(sending=F), m)
    if event == "retry":
        return choose(And(m.pending, Not(m.sending)), m._replace(attempt=m.attempt + 1, sending=T), m)
    if event == "discard":
        return m._replace(pending=F, sending=F, flight=F)
    if event == "arrive":
        fresh = Or(Not(m.remembered), fault == "blind_insert")
        return choose(And(m.dispatched, fresh), m._replace(remembered=T, inserts=m.inserts + 1), m)
    if event == "ack":
        rows = m.rows + 1 if fault == "append" else IntVal(1)
        return choose(And(m.remembered, arg == 1), m._replace(pending=F, sending=F, flight=F, rows=rows), m)
    raise ValueError(event)


def same(a, b):
    return And(*[x == y for x, y in zip(a, b)])


def verify(check):
    k, epoch, start, end, arg = Ints("sk se sb sn sa")
    s = Cursor(*Ints("generation cursor"), *Bools("ready covered"))
    initial = Cursor(Z, Z, F, F)
    check("sync-prefix-base", [k > 0], prefix(initial, k))
    for event in ("reconnect", "resync", "snapshot", "failed", "live", "replay"):
        t = receive(s, k, event, epoch, start, end)
        props = [prefix(t, k), t.epoch >= s.epoch, Implies(t.epoch == s.epoch, t.seq >= s.seq)]
        if event != "reconnect":
            props.append(Implies(epoch != s.epoch, same(t, s)))
        if event == "failed":
            props.append(same(t, s))
        if event == "live":
            props.append(Implies(end != s.seq + 1, same(t, s)))
        if event == "replay":
            props.append(Implies(Or(start > s.seq, end <= s.seq), same(t, s)))
        check("sync-prefix-" + event, [k > 0, prefix(s, k)], And(*props))

    m = Mail(arg, *Bools("pending sending flight dispatched remembered"), *Ints("inserts rows"))
    fresh = Mail(Z, T, T, F, F, F, Z, Z)
    check("sync-mail-base", [], unique(fresh))
    for event in ("send", "lost", "timeout", "retry", "discard", "arrive", "ack"):
        n = mail(m, event, end)
        props = [
            unique(n),
            n.attempt >= m.attempt,
            n.inserts >= m.inserts,
            n.rows >= m.rows,
            Implies(n.pending, m.pending),
        ]
        if event == "timeout":
            props.append(Implies(end != m.attempt, same(m, n)))
        if event == "ack":
            props.extend(
                [
                    Implies(end != 1, same(m, n)),
                    Implies(And(m.remembered, end == 1), And(n.rows == 1, Not(n.pending))),
                ]
            )
        if event not in ("ack", "discard"):
            props.append(n.pending == m.pending)
        check("sync-mail-" + event, [unique(m)], And(*props))

    # Ground paths. No premise can hide an unreachable witness.
    def step(state, event, end=0, start=0, epoch=0, fault=None):
        return receive(state, IntVal(1), event, IntVal(epoch), IntVal(start), IntVal(end), fault)

    empty = step(initial, "snapshot")
    failed = step(initial, "failed", 3)
    recovered = step(failed, "snapshot", 3)
    advanced = step(step(empty, "live", 1), "replay", 5, 1)
    reset = step(advanced, "resync")
    check(
        "sync-witness-prefix",
        [],
        And(
            empty.ready,
            Not(failed.ready),
            recovered.covered,
            recovered.seq == 3,
            advanced.seq == 5,
            advanced.covered,
            Not(reset.ready),
            same(step(reset, "snapshot", 8), reset),
            step(reset, "snapshot", 2, epoch=1).seq == 2,
        ),
    )
    broken = step(initial, "failed", 3, fault="early")
    # Reconnect and empty replay from the prematurely published sequence.
    broken = step(step(broken, "reconnect"), "replay", 3, 3, 1)
    check("sync-bad-early", [], And(broken.ready, broken.seq == 3, Not(broken.covered)))
    for fault, event in [("zero", "live"), ("hole", "replay")]:
        check(
            "sync-bad-" + fault,
            [],
            And(
                same(step(empty, event, 2, 1), empty),
                Not(prefix(step(empty, event, 2, 1, fault=fault), IntVal(1))),
            ),
        )
    newer = step(reset, "snapshot", 2, epoch=1)
    check(
        "sync-bad-late",
        [],
        And(same(step(newer, "replay", 9), newer), step(newer, "replay", 9, fault="ignore_epoch").seq == 9),
    )

    sent = mail(fresh, "send", Z)
    accepted = mail(sent, "arrive", Z)
    retry = mail(mail(mail(accepted, "lost", Z), "timeout", Z), "retry", Z)
    resent = mail(retry, "send", Z)
    duplicate = mail(resent, "arrive", Z)
    late = mail(duplicate, "timeout", IntVal(1))
    seen = mail(late, "ack", IntVal(1))
    check(
        "sync-witness-mail",
        [],
        And(
            sent.flight,
            accepted.inserts == 1,
            retry.attempt == 1,
            retry.sending,
            Not(retry.flight),
            resent.flight,
            duplicate.inserts == 1,
            late.pending,
            Not(late.sending),
            seen.rows == 1,
            Not(seen.pending),
            same(mail(seen, "ack", IntVal(1)), seen),
        ),
    )
    check(
        "sync-bad-timer",
        [],
        And(mail(retry, "timeout", Z).sending, Not(mail(retry, "timeout", Z, "old_timer").sending)),
    )
    check("sync-bad-insert", [], mail(resent, "arrive", Z, "blind_insert").inserts == 2)
    check("sync-bad-append", [], mail(seen, "ack", IntVal(1), "append").rows == 2)
