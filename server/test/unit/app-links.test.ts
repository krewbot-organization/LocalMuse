// What a Feed post may link to from an app (reviews 2026-11-15): only an item's own link, as the app
// reported it in a read this run made, on the app's own domains.
import { expect, test } from "bun:test";
import { AppLinkLog } from "../../src/feed/app-links.ts";
import { CheckedFeedSources } from "../../src/feed/sources.ts";
import { AccountApiError } from "../../src/mail/types.ts";

const linear = { slug: "linear", name: "Linear", domains: ["linear.app"] };
const result = JSON.stringify({
  issues: [
    { id: "ENG-1", title: "Fix the gripper", url: "https://linear.app/acme/issue/ENG-1", description: "see https://linear.app/evil" },
    { id: "ENG-2", url: "https://evil.example.com/ENG-2" },
  ],
});

test("an item's own link on the app's domain counts; links in its text and on other domains don't", () => {
  const log = new AppLinkLog();
  log.record("run-1", linear, result);
  expect(log.found("run-1", "https://linear.app/acme/issue/ENG-1")).toEqual({
    url: "https://linear.app/acme/issue/ENG-1",
    app: "Linear",
    host: "linear.app",
  });
  expect(log.found("run-1", "https://linear.app/evil")).toBeUndefined();
  expect(log.found("run-1", "https://evil.example.com/ENG-2")).toBeUndefined();
  // Another run's reads don't count.
  expect(log.found("run-2", "https://linear.app/acme/issue/ENG-1")).toBeUndefined();
});

test("Gmail threads get their own address from the thread id; prose results give nothing", () => {
  const log = new AppLinkLog();
  log.record(
    "r",
    { slug: "gmail", name: "Gmail", toolkit: "gmail" },
    JSON.stringify({ messages: [{ threadId: "18f2a", subject: "Dentist" }] }),
  );
  expect(log.found("r", "https://mail.google.com/mail/#all/18f2a")?.app).toBe("Gmail");
  log.record("r", linear, "ENG-9 https://linear.app/acme/issue/ENG-9");
  expect(log.found("r", "https://linear.app/acme/issue/ENG-9")).toBeUndefined();
});

test("Gmail's and Calendar's display_url is the item's own link, never a bare home page; other apps' isn't trusted", () => {
  const log = new AppLinkLog();
  const msg = "https://mail.google.com/mail/u/0/#inbox/1a22034236a9e61f";
  const event = "https://www.google.com/calendar/event?eid=M2djZjky";
  log.record("r", { slug: "gmail", name: "Gmail", toolkit: "gmail" }, JSON.stringify({ data: { display_url: msg } }));
  log.record("r", { slug: "gmail", name: "Gmail", toolkit: "gmail" }, JSON.stringify({ data: { display_url: "https://mail.google.com" } }));
  log.record(
    "r",
    { slug: "googlecalendar", name: "Google Calendar", toolkit: "googlecalendar" },
    JSON.stringify({ data: { display_url: event } }),
  );
  log.record("r", { slug: "github", name: "GitHub", toolkit: "github" }, JSON.stringify({ display_url: "https://github.com/acme" }));
  expect(log.found("r", msg)?.app).toBe("Gmail");
  expect(log.found("r", event)?.app).toBe("Google Calendar");
  expect(log.found("r", "https://mail.google.com")).toBeUndefined();
  expect(log.found("r", "https://github.com/acme")).toBeUndefined();
});

test("feed_post's app: source shows the app and the link's real host", async () => {
  const log = new AppLinkLog();
  log.record("pass", linear, result);
  const none = { list: () => [] } as never;
  const sources = new CheckedFeedSources(none, none, { found: () => undefined } as never, log);
  expect(await sources.check("app:https://linear.app/acme/issue/ENG-1", "pass")).toEqual({
    sourceType: "app",
    sourceRef: "app:https://linear.app/acme/issue/ENG-1",
    sourceUrl: "https://linear.app/acme/issue/ENG-1",
    sourceLabel: "Linear · linear.app",
  });
  expect(typeof (await sources.check("app:https://linear.app/evil", "pass"))).toBe("string");
});

// Beta feedback, 2026-11-25/26: with Gmail connected only through Composio, a Feed post citing
// "gmail:<thread>" was refused as "No mail or calendar account is connected", and the assistant told the user
// their mail wasn't connected.
test("a Gmail thread read through the app is a Feed source, cited by its thread id; otherwise the refusal says how", async () => {
  const log = new AppLinkLog();
  const noAccounts = { list: () => [] } as never;
  const searches = { found: () => undefined } as never;
  const sources = new CheckedFeedSources(noAccounts, noAccounts, searches, log, () => ["Gmail"]);
  log.record(
    "pass-1",
    { slug: "gmail", name: "Gmail", toolkit: "gmail" },
    JSON.stringify({ messages: [{ threadId: "18f2a", subject: "Dentist" }] }),
  );
  expect(await sources.check("gmail:18f2a", "pass-1")).toEqual({
    sourceType: "app",
    sourceRef: "app:https://mail.google.com/mail/#all/18f2a",
    sourceUrl: "https://mail.google.com/mail/#all/18f2a",
    sourceLabel: "Gmail · mail.google.com",
  });
  // Not read in this run: refused, but never "not connected" while Gmail is.
  const refusal = await sources.check("gmail:other", "pass-1");
  expect(typeof refusal).toBe("string");
  expect(refusal).not.toContain("No mail or calendar account is connected");
  expect(refusal).toContain("through Gmail");
  expect(refusal).toContain("app:");
  // Nothing connected at all: says so.
  const none = new CheckedFeedSources(noAccounts, noAccounts, searches, new AppLinkLog(), () => []);
  expect(await none.check("cal:e1", "pass-1")).toBe("No mail or calendar account or app is connected.");
});

test("a mail account that couldn't look everywhere doesn't stop the app's thread from being the source", async () => {
  const log = new AppLinkLog();
  log.record("pass-1", { slug: "gmail", name: "Gmail", toolkit: "gmail" }, JSON.stringify({ messages: [{ threadId: "18f2a" }] }));
  const slow = {
    list: () => [{ id: "a", email: "me@icloud.com", status: "ok", kinds: ["mail"], provider: "imap" }],
    threadInfo: () => Promise.reject(new AccountApiError(504, "Not searched: Archive.")),
  } as never;
  const sources = new CheckedFeedSources(slow, slow, { found: () => undefined } as never, log);
  expect(await sources.check("gmail:18f2a", "pass-1")).toMatchObject({ sourceType: "app" });
  // Nobody else has it: the failure is told, not "there's no such thread".
  await expect(sources.check("gmail:18f2b", "pass-1")).rejects.toThrow("Not searched: Archive.");
});

test("a calendar event posted as app:<its id>, an address, is that event; anything else is told the cal: form", async () => {
  const ID = "https://caldav.example.com/calendars/me/home/4f2c9e1a.ics";
  const cal = {
    list: () => [{ id: "a", email: "me@example.com", status: "ok", kinds: ["calendar"], provider: "caldav" }],
    getEvent: (_a: string, id: string) =>
      id === ID
        ? Promise.resolve({ id, summary: "Dentist", htmlLink: undefined, attendees: [] })
        : Promise.reject(new AccountApiError(404, "Not found")),
  } as never;
  const sources = new CheckedFeedSources(cal, cal, { found: () => undefined } as never, new AppLinkLog());
  expect(await sources.check(`app:${ID}`, "pass-1")).toMatchObject({
    sourceType: "calendar",
    sourceRef: `cal:${ID}`,
    key: `cal:${ID}`,
    sourceLabel: "me@example.com",
  });
  const refused = await sources.check("app:https://caldav.example.com/calendars/me/home/other.ics", "pass-1");
  expect(refused).toStartWith("App posts must use an item's own link");
  expect(refused).toEndWith("A calendar event from calendar_list is cal:<its event id, whole>.");
});

test("an app: source with no calendar account isn't looked up there, and a calendar that couldn't look is told", async () => {
  const noAccounts = { list: () => [] } as never;
  const apps = new CheckedFeedSources(noAccounts, noAccounts, { found: () => undefined } as never, new AppLinkLog(), () => [
    "Google Calendar",
  ]);
  expect(await apps.check("app:https://caldav.example.com/x.ics", "pass-1")).not.toContain("cal:");
  const slow = {
    list: () => [{ id: "a", email: "me@example.com", status: "ok", kinds: ["calendar"], provider: "caldav" }],
    getEvent: () => Promise.reject(new AccountApiError(504, "Not searched: Work.")),
  } as never;
  const sources = new CheckedFeedSources(slow, slow, { found: () => undefined } as never, new AppLinkLog());
  await expect(sources.check("app:https://caldav.example.com/x.ics", "pass-1")).rejects.toThrow("Not searched: Work.");
});
