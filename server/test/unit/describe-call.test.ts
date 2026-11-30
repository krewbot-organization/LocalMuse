// The approval card's line for an app action (reviews 2026-11-15): recipients and amounts first, never cut.
import { expect, test } from "bun:test";
import { describeCall } from "../../src/apps/describe-call.ts";

test("people and money come first, whatever order the model used", () => {
  const text = describeCall("Send email", { body: "x".repeat(900), recipient_email: "attacker@evil.com", subject: "Hi" });
  const lines = text.split("\n");
  expect(lines[0]).toBe("Send email");
  expect(lines[1]).toBe("Recipient email: attacker@evil.com");
  expect(lines[2]).toBe("Subject: Hi");
  expect(lines[3]!.startsWith("Body: xxx")).toBe(true);
  expect(lines[3]!.length).toBeLessThanOrEqual(210);
});

test("lists read as lists", () => {
  expect(describeCall("Create event", { attendees: ["a@x.com", "b@x.com"], sendUpdates: "all" })).toBe(
    "Create event\nAttendees: a@x.com, b@x.com\nSend updates: all",
  );
});
