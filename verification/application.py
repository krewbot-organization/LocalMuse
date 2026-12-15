"""Additional reference contracts. Scope, assumptions and source mappings in README."""

from typing import NamedTuple
from z3 import (
    And,
    Array,
    Bool,
    Bools,
    BoolVal,
    ForAll,
    If,
    Implies,
    Int,
    Ints,
    IntSort,
    IntVal,
    K,
    Not,
    Or,
    Store,
)


def verify(check):
    pages(check)
    callbacks(check)
    handoff(check)
    saved_items(check)


def pages(check):
    """Project independent page ownership for any pair of integer IDs.
    A fresh incarnation and a fresh takeover each invalidate old handbacks.
    mode: 0 closed, 1 agent, 2 manual, 3 challenge.
    """
    I = IntSort()
    i, j, k, rev, asker, target = Ints("page_i page_j page_k rev asker target")
    modes, versions, owners = [Array(n, I, I) for n in ("modes", "versions", "owners")]
    claims = Array("claim_page", I, I)
    inc = Array("incarnation", I, I)
    claim_inc = Array("claim_inc", I, I)
    active = Array("active", I, BoolVal(True).sort())
    m, v = modes[i], versions[i]
    blank = K(I, 0)

    def inv(a, b, x):
        return And(a[x] >= 0, a[x] <= 3, b[x] >= 0, Implies(a[x] != 0, b[x] > 0))

    check("pages-initial", [], inv(blank, blank, j))

    # A claim is an independent reason to keep this incarnation alive.
    def needs(x):
        return And(active[x], claims[x] == i, claim_inc[x] == inc[i])

    same = And(v == rev, owners[i] == asker)
    for name, g, nextmode, advance in [
        ("open", m == 0, 1, 1),
        ("manual", And(same, m == 1), 2, 1),
        ("challenge", And(same, m == 1), 3, 1),
        ("solved", And(same, m == 3), 1, 0),
        ("return", And(same, m == 2, target == i), 1, 0),
        ("chat", m != 0, m, 0),
        ("read", m == 1, m, 0),
        ("close", And(same, m != 0), 0, 0),
        ("cleanup", And(m == 1, ForAll([k], Not(needs(k)))), 0, 0),
    ]:
        a, b = Store(modes, i, nextmode), Store(versions, i, v + advance)
        after = Store(inc, i, inc[i] + int(name == "open"))
        properties = [
            Implies(And(m != 0, needs(j)), after[i] == claim_inc[j]),
            Implies(i != j, after[j] == inc[j]),
            Implies(name == "open", after[i] > inc[i]),
            inv(a, b, j),
            b[j] >= versions[j],
            Implies(i != j, And(a[j] == modes[j], b[j] == versions[j])),
            Implies(
                And(modes[j] == 2, a[j] == 1),
                And(name == "return", target == j, owners[j] == asker, versions[j] == rev),
            ),
            Implies(And(modes[j] == 3, a[j] == 1), name == "solved"),
        ]
        if name == "cleanup":
            properties.append(Not(needs(j)))
        check("pages-" + name, [inv(modes, versions, i), inv(modes, versions, j), g], And(*properties))
    # A claim survives a manual takeover and handback even though the ticket changes.
    check(
        "pages-retained-claim",
        [needs(j), v == inc[i], m == 1],
        And(claim_inc[j] != v + 1, claim_inc[j] == inc[i]),
    )
    two = Store(Store(blank, 1, 2), 2, 2)
    check(
        "pages-broadcast-witness",
        [],
        And(two[2] == 2, Store(Store(two, 1, 1), 2, 1)[2] != 2, Store(two, 1, 1)[2] == 2),
    )


class Choice(NamedTuple):
    generation: object
    waiting: object
    applied: object
    chosen: object
    saved: object


def callbacks(check):
    """One replaceable operation per scope. The ticket exists before first await."""
    generation, applied, chosen, saved, ticket, subject = Ints("gen applied chosen saved ticket subject")
    s = Choice(generation, Bool("waiting"), applied, chosen, saved)

    def inv(t):
        return And(
            t.generation >= 0,
            t.applied >= 0,
            t.applied <= t.generation,
            Implies(t.waiting, t.applied < t.generation),
            Implies(t.applied == t.generation, t.chosen == t.saved),
        )

    def start(t, value):
        return Choice(t.generation + 1, True, t.applied, value, t.saved)

    def complete(t, key, value, unsafe=False):
        take = And(t.waiting, t.chosen == value, Or(key == t.generation, unsafe))
        return Choice(
            t.generation,
            And(t.waiting, Not(take)),
            If(take, t.generation, t.applied),
            t.chosen,
            If(take, value, t.saved),
        )

    zero = Choice(0, False, 0, 0, 0)
    check("choice-base", [], inv(zero))
    for name, t in [
        ("start", start(s, subject)),
        ("cancel", s._replace(waiting=False)),
        ("complete", complete(s, ticket, subject)),
    ]:
        changed = t.applied != s.applied
        check(
            "choice-" + name,
            [inv(s)],
            And(
                inv(t),
                t.applied >= s.applied,
                Implies(changed, And(name == "complete", s.waiting, ticket == generation, subject == chosen)),
                Implies(Not(changed), t.saved == s.saved),
            ),
        )
    # A → B → A. Name matching alone accepts a callback for the first A.
    again = start(start(start(zero, 1), 2), 1)
    check(
        "choice-aba",
        [],
        And(
            complete(again, 1, 1).waiting,
            complete(again, 1, 1, True).applied == 3,
            complete(again, 3, 1).applied == 3,
        ),
    )
    # One verified account can satisfy several live requests. No blanket dismissal.
    a, b, wanted = Ints("account_a account_b account_observed")
    wa, wb = Bools("request_a request_b")
    settled = lambda w, x: And(w, x == wanted)
    check("choice-account-match", [wa, wb, a == wanted], And(settled(wa, a), settled(wb, b) == (a == b)))


def handoff(check):
    """Single-writer migration contract. A dropped response is not a negative acknowledgement."""
    phase, epoch, ticket = Ints("move_phase move_epoch move_ticket")
    local, remote = Bools("local_writer remote_writer")

    def ok(p, x, y):
        return And(p >= 0, p <= 4, x == (p == 0), y == Or(p == 3, p == 4), Not(And(x, y)))

    check("move-base", [], ok(0, True, False))
    # 0 local, 1 frozen, 2 staged, 3 remote started, 4 remote acknowledged
    for name, src, dst, x, y in [
        ("freeze", 0, 1, False, remote),
        ("copy", 1, 2, local, remote),
        ("activate", 2, 3, local, True),
        ("ack", 3, 4, local, remote),
        ("abort-frozen", 1, 0, True, remote),
        ("abort-staged", 2, 0, True, remote),
        ("lost-ack", 3, 3, local, remote),
    ]:
        g = And(phase == src, Or(name == "freeze", ticket == epoch))
        next_epoch = If(g, epoch + int(name == "freeze"), epoch)
        check(
            "move-" + name,
            [ok(phase, local, remote), g],
            And(
                ok(dst, x, y),
                next_epoch >= epoch,
                Implies(name == "freeze", next_epoch > epoch),
                Implies(And(Not(local), x), And(Not(remote), ticket == epoch)),
            ),
        )
    check("move-delayed-activation", [phase == 2, ticket < epoch], Not(And(phase == 2, ticket == epoch)))
    # Two indistinguishable states to the sender after timeout. Reactivation
    # requires evidence that the remote cannot commit this generation.
    check("move-unsafe-timeout", [], And(ok(3, False, True), Not(ok(0, True, True))))


def saved_items(check):
    """Revisions for editable content. State-only writes must preserve content."""
    rev, doc, state, pin, seen, value = Ints("rev doc state pin seen value")
    exists = Bool("item_exists")

    def edit(r, present, old, op, expected, payload, unsafe=False):
        guard = And(Not(present) if op == "create" else present, Or(unsafe, r == expected))
        content = 0 if op == "delete" else old if op in ("pin", "save-state") else payload
        return If(guard, r + 1, r), If(guard, op != "delete", present), If(guard, content, old)

    for name in ("create", "delete", "save", "reset", "save-state", "pin"):
        new, alive, content = edit(rev, exists, doc, name, seen, value)
        changed = new != rev
        data = If(
            changed,
            0 if name in ("create", "delete", "reset") else value if name == "save-state" else state,
            state,
        )
        pinned = If(changed, 0 if name in ("create", "delete") else value if name == "pin" else pin, pin)
        check(
            "items-" + name,
            [rev >= 0],
            And(
                new >= rev,
                changed == And(rev == seen, exists == (name != "create")),
                Implies(Not(changed), And(content == doc, alive == exists, data == state, pinned == pin)),
                Implies(
                    changed, And(new > rev, Implies(Not(alive), And(data == 0, content == 0, pinned == 0)))
                ),
                Implies(name in ("save-state", "pin"), content == doc),
                Implies(name == "save", data == state),
            ),
        )
    first = edit(IntVal(0), False, 0, "create", 0, 1)
    removed = edit(*first, "delete", first[0], 0)
    again = edit(*removed, "create", removed[0], 2)
    check(
        "items-recreate-witness",
        [value != 2],
        And(
            edit(*again, "save", first[0], value)[2] == 2, edit(*again, "save", first[0], value, True)[2] != 2
        ),
    )
