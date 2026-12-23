import { expect, test } from "bun:test";
import { approvedNote } from "../../src/turns/turn-runner.ts";

test("an approved card's note ends with the approved text alone, and what the assistant said on the card stays apart", () => {
  const action = "Send “See you at 6.” to Lee\nSends: body = See you at 6.";
  const note = approvedNote(4, action, "Lee asked\nfor a time");
  const lines = note.split("\n");
  // Nothing after the approved text: a copy of it can't take a full stop or a note along.
  expect(note.endsWith(`exactly as written:\n${action}`)).toBe(true);
  expect(lines[0]).toStartWith("#4 approved, do it now");
  expect(lines[1]).toBe("You said on the card: Lee asked for a time");
  expect(note.split(action)).toHaveLength(2);
  expect(approvedNote(5, "git push")).toBe(
    "#5 approved, do it now. Only perform the exact action once if still needed. Check the original page for browser actions.\nThe approved action is everything below this line, exactly as written:\ngit push",
  );
});
