import { expect, test } from "bun:test";
import { invitationReply, ownAddresses, toEvents } from "../../src/mail/caldav-calendar.ts";
import { canAlways, describeKind } from "../../src/permissions/kinds.ts";

const invite = (...extra: string[]) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:abc",
    "SEQUENCE:2",
    "SUMMARY:Review",
    "DTSTART:20270101T120000Z",
    "DTEND:20270101T130000Z",
    "ORGANIZER:mailto:owner@example.com",
    "ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@example.com",
    "ATTENDEE;PARTSTAT=ACCEPTED:mailto:guest@example.com",
    ...extra,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

for (const [answer, status] of [
  ["accept", "accepted"],
  ["decline", "declined"],
  ["maybe", "tentative"],
] as const)
  test(`${answer} changes only this account's answer and keeps the organizer's sequence`, () => {
    const data = invitationReply(invite(), "ME@example.com", answer);
    expect(data).toContain("SEQUENCE:2");
    expect(data).not.toContain("RSVP=TRUE");
    expect(toEvents({ url: "/e", data }, "me@example.com")[0]!.attendees).toEqual([
      { email: "me@example.com", self: true, responseStatus: status },
      { email: "guest@example.com", responseStatus: "accepted" },
    ]);
  });

test("a recurring invite is answered in the series and in each changed occurrence it lists this account", () => {
  const series = invite("RRULE:FREQ=WEEKLY;COUNT=4").replace(
    "END:VCALENDAR",
    [
      "BEGIN:VEVENT",
      "UID:abc",
      "RECURRENCE-ID:20270108T120000Z",
      "DTSTART:20270108T150000Z",
      "DTEND:20270108T160000Z",
      "ORGANIZER:mailto:owner@example.com",
      "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.com",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n"),
  );
  const data = invitationReply(series, "me@example.com", "accept");
  expect(data.match(/PARTSTAT=ACCEPTED:mailto:me@example.com/g)).toHaveLength(2);
  expect(toEvents({ url: "/e", data }, "me@example.com")[0]!.recurring).toBe(true);
});

test("refuses what isn't someone else's live invite to this account, or needs the calendar app to answer", () => {
  for (const [data, error] of <Array<[string, string]>>[
    [invite().replace("me@example", "other@example"), "isn't invited"],
    [invite().replace("guest@example", "me@example"), "listed twice"],
    [invite().replace("owner@example", "me@example"), "Not an invite"],
    [invite().replace("ORGANIZER:mailto:owner@example.com\r\n", ""), "Not an invite"],
    [invite("STATUS:CANCELLED"), "cancelled"],
    [invite().replace("RSVP=TRUE", "SCHEDULE-AGENT=CLIENT"), "calendar app"],
  ])
    expect(() => invitationReply(data, "me@example.com", "accept")).toThrow(error);
});

test("the card's kind names the answer and the account, and offers Always", () => {
  expect(describeKind("calendar-reply", "me@icloud.com/accept")).toBe("Accept invites in me@icloud.com");
  expect(describeKind("calendar-reply", "me@icloud.com/maybe")).toBe("Answer Maybe to invites in me@icloud.com");
  expect(describeKind("calendar-reply", "")).toBe("Answer calendar invites");
  expect(canAlways("calendar-reply", "me@icloud.com/decline")).toBe(true);
  expect(canAlways("calendar-reply", "")).toBe(false);
});

test("an iCloud address is the same account at me.com and mac.com, and at any address the server lists", () => {
  const aliased = invite().replace("mailto:me@example.com", "mailto:Me@me.com");
  const data = invitationReply(aliased, "me@icloud.com", "decline");
  expect(data).toContain("PARTSTAT=DECLINED:mailto:Me@me.com");
  expect(toEvents({ url: "/e", data }, "me@icloud.com")[0]!.attendees[0]).toEqual({
    email: "Me@me.com",
    self: true,
    responseStatus: "declined",
  });
  // Organized under an alias: not an invite.
  expect(() => invitationReply(invite().replace("owner@example.com", "me@mac.com"), "me@icloud.com", "accept")).toThrow("Not an invite");
  expect(toEvents({ url: "/e", data: invite().replace("owner@example.com", "me@mac.com") }, "me@icloud.com")[0]!.organizerIsSelf).toBe(
    true,
  );
  // Other domains have no aliases of their own; the server's calendar-user-address-set adds them.
  expect(() => invitationReply(aliased, "me@example.org", "accept")).toThrow("isn't invited");
  const selves = ownAddresses("me@example.org", ["mailto:Me@Me.com"]);
  expect([...selves]).toEqual(["me@example.org", "me@me.com"]);
  expect(invitationReply(aliased, selves, "maybe")).toContain("PARTSTAT=TENTATIVE:mailto:Me@me.com");
});

test("listed by email and by the server's own address too: the email's entry is answered", () => {
  const twice = invite().replace("END:VEVENT", "ATTENDEE;EMAIL=me@example.com;PARTSTAT=NEEDS-ACTION:/p/me/\r\nEND:VEVENT");
  const lines = invitationReply(twice, "me@example.com", "accept")
    .replace(/\r?\n /g, "")
    .split(/\r?\n/);
  expect(lines.find((l) => l.endsWith("mailto:me@example.com"))).toContain("PARTSTAT=ACCEPTED");
  expect(lines.find((l) => l.endsWith("/p/me/"))).toContain("PARTSTAT=NEEDS-ACTION");
});
