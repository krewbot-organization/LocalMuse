"""One authoritative object, arbitrary competing writers, and an immutable upload."""

from z3 import And, If, Implies, Ints, Not, Or


def verify(check):
    version, seen, original, edit, undo, replacement = Ints("version seen original edit undo replacement")

    # Compare and publish at one serialization point. A stale operation has no effects.
    def publish(state, expected, value):
        rev, data = state
        ok = rev == expected
        return If(ok, rev + 1, rev), If(ok, value, data)

    start = (version, original)
    after = publish(start, seen, edit)
    check(
        "edit-step",
        [version >= 0],
        And(
            after[0] >= version,
            Implies(seen != version, And(after[0] == version, after[1] == original)),
            Implies(seen == version, And(after[0] > version, after[1] == edit)),
        ),
    )
    winner = publish(start, version, edit)
    loser = publish(winner, version, replacement)
    check("edit-single-winner", [], And(loser[0] == version + 1, loser[1] == edit))
    # A direct user replacement is unconditional. Undo is conditional on its target.
    late = publish(winner, version, undo)
    early = publish(start, version, undo)
    last = publish(early, early[0], edit)
    check("undo-user-wins", [], And(late[1] == edit, last[1] == edit))
    recreated = publish(publish(start, version, 0), version + 1, original)
    check("undo-recreated", [], publish(recreated, version, undo)[1] == original)
    # A split check then write, or checking only the name/contents, violates the rule.
    check(
        "undo-broken-controls",
        [edit != undo, original != undo],
        And(
            publish(winner, winner[0], undo)[1] != edit, publish(recreated, recreated[0], undo)[1] != original
        ),
    )
    # Integers are identities of complete byte strings. Equal size is necessary only.
    a, b, x, y = Ints("upload workspace upload_size workspace_size")
    reuse = And(x == y, a == b)
    check("copy-content", [], And(Implies(reuse, b == a), Implies(a != b, Not(reuse))))
    check("copy-size-control", [x == y, a != b], And(If(x == y, b, a) != a, If(reuse, b, a) == a))
