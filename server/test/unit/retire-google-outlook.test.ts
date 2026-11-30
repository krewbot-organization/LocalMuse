// R4: on the first start after the update, accounts from KrewBot's own Google and Microsoft sign-ins go
// (Google's grant revoked, tokens and check-in cursors deleted) and the user is told once. IMAP stays.
import { describe, expect, test } from "bun:test";
import { kvGet, kvSet, openDatabase } from "../../src/db/database.ts";
import { retireGoogleOutlook } from "../../src/mail/retire-google-outlook.ts";
import type { SecretStore } from "../../src/secrets/secret-store.ts";

class MemorySecrets implements SecretStore {
  readonly m = new Map<string, string>();
  async get(n: string) {
    return this.m.get(n);
  }
  async set(n: string, v: string) {
    this.m.set(n, v);
  }
  async delete(n: string) {
    this.m.delete(n);
  }
  async list() {
    return [...this.m.keys()];
  }
}

describe("retiring Google and Outlook accounts", () => {
  test("revokes Google, removes both accounts with their tokens and cursors, keeps IMAP, tells the user once", async () => {
    const db = openDatabase(":memory:");
    const add = db.query("INSERT INTO accounts (id, provider, email, scopes, status, connected_at) VALUES (?, ?, ?, '', 'ok', 1)");
    add.run("g1", "google", "me@gmail.com");
    add.run("m1", "microsoft", "me@outlook.com");
    add.run("i1", "imap", "me@icloud.com");
    const secrets = new MemorySecrets();
    await secrets.set("google.refresh.g1", "1//google-refresh");
    await secrets.set("microsoft.refresh.m1", JSON.stringify({ clientId: "x", refresh: "ms-refresh" }));
    await secrets.set("google.client-secret", "GOCSPX-x");
    await secrets.set("MAIL_PASSWORD.i1", "app-pass");
    for (const id of ["g1", "m1", "i1"]) {
      kvSet(db, `checkIn.gmail.${id}`, "1");
      kvSet(db, `checkIn.calendar.${id}`, "1");
    }
    const calls: string[] = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push(`${init?.method} ${String(url)}`);
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    const notes: Array<{ text: string; level: string }> = [];
    const notify = (text: string, level: "info" | "warning") => void notes.push({ text, level });

    const removed = await retireGoogleOutlook({ db, secrets, notify, fetch: fakeFetch, revokeUrl: "https://revoke.test/revoke" });
    expect(removed.sort()).toEqual(["me@gmail.com", "me@outlook.com"]);
    expect(calls).toEqual([`POST https://revoke.test/revoke?token=${encodeURIComponent("1//google-refresh")}`]);
    expect((db.query("SELECT id FROM accounts").all() as Array<{ id: string }>).map((r) => r.id)).toEqual(["i1"]);
    expect(await secrets.list()).toEqual(["MAIL_PASSWORD.i1"]);
    for (const id of ["g1", "m1"]) {
      expect(kvGet(db, `checkIn.gmail.${id}`)).toBeUndefined();
      expect(kvGet(db, `checkIn.calendar.${id}`)).toBeUndefined();
    }
    expect(kvGet(db, "checkIn.gmail.i1")).toBe("1");
    expect(notes).toHaveLength(1);
    for (const words of ["Gmail and Google Calendar", "Outlook", "me@gmail.com", "me@outlook.com", "See all"])
      expect(notes[0]!.text).toContain(words);

    // Next start: nothing to do, nothing said.
    expect(await retireGoogleOutlook({ db, secrets, notify, fetch: fakeFetch })).toEqual([]);
    expect(notes).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  test("a failed revoke still removes the account", async () => {
    const db = openDatabase(":memory:");
    db.query(
      "INSERT INTO accounts (id, provider, email, scopes, status, connected_at) VALUES ('g1', 'google', 'a@gmail.com', '', 'ok', 1)",
    ).run();
    const secrets = new MemorySecrets();
    await secrets.set("google.refresh.g1", "tok");
    const failing = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await retireGoogleOutlook({ db, secrets, notify: () => {}, fetch: failing })).toEqual(["a@gmail.com"]);
    expect(db.query("SELECT id FROM accounts").all()).toEqual([]);
    expect(await secrets.list()).toEqual([]);
  });
});
