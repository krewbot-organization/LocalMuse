"""One open page and two launch replies. Exhaust orders after launch A.
Assume loaded history, ordered timestamps and atomic notifications. A worker
owns the page even when another worker starts before the first page opens.
Card rendering and identity recovery are separately tested in Swift.
"""
from itertools import permutations, product


def check(place):
    count = 0
    for events in permutations(("page", "finish", "summary", "launch B", "reuse", "reconnect")):
        if events.index("reuse") < events.index("page"):
            continue
        count += 1
        replies = ["A"]
        for step, event in enumerate(events):
            seen = events[:step + 1]
            if event in ("launch B", "summary", "reuse"):
                replies.append(event)
            if "page" not in seen:
                continue
            # Rebuild from history on every event, as happens on reconnect.
            direct = replies.index("reuse") if "reuse" in replies else None
            launches = [i for i, reply in enumerate(replies) if reply in ("A", "launch B")]
            slot = place(direct, launches, "finish" not in seen)
            expected = "reuse" if "reuse" in seen else "A"
            if slot is None or replies[slot] != expected:
                return False
    return count == 360


# Worker A started at reply 0. Later launches cannot claim its page.
assert check(lambda direct, launches, active: direct if direct is not None else max(i for i in launches if i <= 0))
assert not check(lambda direct, launches, active: direct if direct is not None else 0 if active else None)
assert not check(lambda direct, launches, active: direct if direct is not None else launches[-1])
assert not check(lambda direct, launches, active: 0)

# Bound the projection to one page, an optional acknowledgment, one answer,
# and up to two hidden steps. A closed ambiguous page has no worker snapshot.
def project(choices, scoped, closed, parts, guess=False, count_hidden=False):
    owner = scoped or (choices[-1] if guess or len(choices) == 1 else None)
    visible = [part for part in parts if part != "step"]
    if owner or not closed:
        sequence = parts if count_hidden else visible
        visible.insert(0 if len(sequence) == 1 else 1, "page")
    return owner, visible


def check_projection(**options):
    for hidden, scoped, overlap, closed, ack in product(range(3), *[(False, True)] * 4):
        choices = ["A", "B"] if overlap else ["A"]
        prefix = ["ack"] if ack else []
        parts = prefix + ["answer"] + ["step"] * hidden
        owner, visible = project(choices, "A" if scoped else None, closed, parts, **options)
        expected = "A" if scoped or not overlap else None
        card = [] if closed and not expected else ["page"]
        if owner != expected or visible != prefix + card + ["answer"]:
            return False
    return True


assert check_projection()
assert not check_projection(guess=True)
assert not check_projection(count_hidden=True)


# One worker, one page, one optional acknowledgment, one answer. Events are
# atomic, with strictly ordered server times. A snapshot can replace the live
# page after finish. Recompute every prefix from persisted facts (reconnect).
def check_waiting(rule):
    for ack, stopped in product((False, True), repeat=2):
        events = ["page", "finish", "close", "refresh"]
        if ack:
            events.append("ack")
        if not stopped:
            events.append("answer")
        for order in permutations(events):
            if not order.index("page") < order.index("finish") < order.index("close"):
                continue
            if ack and order.index("ack") > order.index("finish"):
                continue
            if not stopped and order.index("answer") < order.index("finish"):
                continue
            for i in range(order.index("page"), len(order)):
                seen = order[:i + 1]
                texts = [e for e in seen if e in ("ack", "answer")]
                if len(texts) != 1:
                    continue  # zero and two texts use the existing placement rules
                end = seen.index("finish") if "finish" in seen else None
                if rule(seen.index(texts[0]), end) != (texts == ["ack"]):
                    return False
    return True


assert check_waiting(lambda first, end: end is None or first < end)
assert not check_waiting(lambda first, end: False)  # 1.7.0: lone text is always final
assert not check_waiting(lambda first, end: end is None)  # jumps at finish
assert not check_waiting(lambda first, end: True)  # hides a lone answer above the page


# One direct page and one line. Model each prefix from the first visible
# token through completion, with up to two folded actions. The line is
# provisional while streaming. On completion only same-page activity after
# the line can distinguish progress from an answer.
def check_direct(rule):
    for steps in product(("other", "b1", "b2"), repeat=2):
        for length in range(3):
            actions = steps[:length]
            for streaming in (True, False):
                last_use = max(i for i, part in enumerate(("b1", "text") + actions) if part == "b1")
                if rule(streaming, last_use) != (streaming or "b1" in actions):
                    return False
    return True


assert check_direct(lambda streaming, last: streaming or last > 1)
assert not check_direct(lambda streaming, last: last > 1)
assert not check_direct(lambda streaming, last: streaming)
assert not check_direct(lambda streaming, last: True)
