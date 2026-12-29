// A mail thread or an event named by another of its ids is the same source (src/feed/sources.ts `key`).
import { expect, test } from "bun:test";
import { CheckedFeedSources } from "../../src/feed/sources.ts";
import type { AccountsApi } from "../../src/mail/accounts-api.ts";
import type { SearchLog } from "../../src/search/search-log.ts";

test("one key for a thread and for an event, whichever id is given", async () => {
  const api = {
    list: () => [{ id: "a", email: "me@example.com", status: "ok", services: ["mail", "calendar"], mail: true, calendar: true }],
    threadInfo: async () => ({ from: "Anna <a@b.c>", subject: "s", threadId: "<root@b.c>" }),
    getEvent: async () => ({ id: "https://cal.example/1.ics" }),
  } as unknown as AccountsApi;
  const sources = new CheckedFeedSources(api, api, {} as SearchLog);
  const key = async (ref: string) => {
    const s = await sources.check(ref, "t");
    return typeof s === "string" ? s : s.key;
  };
  expect(await key("gmail:<reply@b.c>")).toBe("gmail:<root@b.c>");
  expect(await sources.check("gmail:x", "t")).toMatchObject({ sourceLabel: "Anna", address: "a@b.c" });
  expect(await key("cal:/1.ics")).toBe("cal:https://cal.example/1.ics");
});
