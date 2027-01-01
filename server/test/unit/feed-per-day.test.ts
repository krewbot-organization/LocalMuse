// The cap on news posts is for the person's day (feed.ts): a run at 7:02 isn't held to yesterday's, from 7:04.
import { expect, test } from "bun:test";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { Feed, MAX_WEB_POSTS_PER_DAY } from "../../src/feed/feed.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";

test("five news posts on a day, and five again on the next, 23 hours later", () => {
  const tz = "America/New_York";
  let now = localToInstant("2026-11-09T08:00", tz);
  const db = openDatabase(":memory:");
  const feed = new Feed(
    db,
    new EventHub(db),
    { openBySource: () => undefined, noticedThread: () => false } as never,
    {} as never,
    () => now,
    () => tz,
  );
  let n = 0;
  const post = () => {
    n++;
    return typeof feed.post({ title: `${n}`, body: "b" }, { sourceType: "web", sourceRef: `web:${n}` }, `news ${n}`) !== "string";
  };
  for (let i = 0; i < MAX_WEB_POSTS_PER_DAY; i++) expect(post()).toBe(true);
  now = localToInstant("2026-11-09T23:59", tz);
  expect(post()).toBe(false);
  now = localToInstant("2026-11-10T07:00", tz);
  for (let i = 0; i < MAX_WEB_POSTS_PER_DAY; i++) expect(post()).toBe(true);
  expect(post()).toBe(false);
});
