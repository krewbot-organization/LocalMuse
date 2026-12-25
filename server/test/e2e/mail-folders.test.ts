// Mail search and thread reading over an account with many folders: all of them but Trash, Junk and Drafts, on one
// connection, within a time limit, and saying which folders couldn't be searched. A real IMAP server (GreenMail in
// Docker) behind a proxy that adds folder flags and faults; skipped without Docker.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { AccountsApi } from "../../src/mail/accounts-api.ts";
import { LIMITS } from "../../src/mail/folder-walk.ts";
import { ImapMail } from "../../src/mail/imap-mail.ts";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { mailCalendarTools } from "../../src/mcp/tools/mail-calendar.ts";
import { ImapProxy } from "../support/imap-proxy.ts";
import { dockerAvailable, MailServers, type MailUser } from "../support/mail-servers.ts";

const me: MailUser = { email: "ida@example.com", password: "app-pass-1234" };
const FOLDERS = Array.from({ length: 55 }, (_, i) => `Orchard ${String(i + 1).padStart(2, "0")}`);
const LAST = FOLDERS.at(-1)!;

let servers: MailServers;
let proxy: ImapProxy;

/** A mail with these words, `day` in March 2027; a reply when `to` names another's id. */
const raw = (id: string, day: number, subject: string, to?: string) =>
  [
    "From: Anselm <anselm@example.com>",
    `To: ${me.email}`,
    `Subject: ${subject}`,
    `Message-ID: <${id}@example.com>`,
    ...(to ? [`In-Reply-To: <${to}@example.com>`, `References: <${to}@example.com>`] : []),
    `Date: ${new Date(Date.UTC(2027, 2, day, 9)).toUTCString()}`,
    "",
    `Body of ${id}.`,
  ].join("\r\n");

const mail = (limits = LIMITS) => {
  const server = { host: "127.0.0.1", port: proxy.port, secure: true };
  return new ImapMail({ email: me.email, username: me.email, password: me.password, servers: { imap: server, smtp: server } }, limits);
};
const ids = (found: { messages: Array<{ id: string }> }) => found.messages.map((m) => m.id.replace(/:\d+$/, ""));

describe.skipIf(!dockerAvailable)("mail in many folders", () => {
  beforeAll(async () => {
    servers = await MailServers.start([me]);
    proxy = await new ImapProxy(servers.imapPort).start();
    for (const [name, flag] of [
      ["Kiste", "\\Trash"],
      ["Abfall", "\\Junk"],
      ["Zettel", "\\Drafts"],
      ["Shelf", "\\Noselect"],
    ] as const)
      proxy.flags.set(name, flag);
    await servers.imap(me, async (c) => {
      for (const f of [...FOLDERS, "Kiste", "Kiste.Older", "Abfall", "Zettel", "Shelf", "Sent", "Archive", "Everything"])
        await c.mailboxCreate(f);
      const put = (box: string, id: string, day: number, subject: string, to?: string) =>
        c.append(box, raw(id, day, subject, to), ["\\Seen"]);
      // Each newer than the one before, but not in the order the folders are looked in.
      await put(LAST, "pears", 20, "Quince grafting");
      await put("Orchard 01", "older", 3, "Quince prices");
      await put("Archive", "middle", 9, "Quince crates");
      await put("Orchard 30", "answer", 21, "Re: Quince grafting", "pears");
      for (const box of ["Kiste", "Kiste.Older", "Abfall", "Zettel", "Shelf"]) await put(box, `out-${box}`, 25, `Quince ${box}`);
    });
  }, 120_000);
  afterAll(() => {
    proxy?.stop();
    servers?.stop();
  });
  beforeEach(() => proxy.reset());

  test("a mail in the last folder is found and its thread opens, with its answer from another folder", async () => {
    const found = await mail().searchMail("quince", 10);
    // Newest first over all folders; nothing from Trash (or inside it), Junk, Drafts or a folder that can't be opened.
    expect(ids(found)).toEqual(["Orchard 30", LAST, "Archive", "Orchard 01"]);
    expect(found.unsearched).toEqual([]);
    expect(found.messages[1]).toMatchObject({ folder: LAST, snippet: "Body of pears." });
    for (const box of ["Kiste", "Kiste.Older", "Abfall", "Zettel", "Shelf"]) expect(proxy.opened).not.toContain(box);

    const thread = await mail().readThread(found.messages[1]!.threadId);
    expect(thread.messages.map((m) => [m.id.replace(/:\d+$/, ""), m.body.trim()])).toEqual([
      [LAST, "Body of pears."],
      ["Orchard 30", "Body of answer."],
    ]);
  }, 30_000);

  test("the limit counts over all folders, not in each", async () => {
    expect(ids(await mail().searchMail("quince", 2))).toEqual(["Orchard 30", LAST]);
  }, 30_000);

  test("a full page of mails holding the word inside a longer one: one that names it whole comes first, and the rest are counted", async () => {
    await servers.imap(me, async (c) => {
      await c.mailboxCreate("Song");
      await c.append("Song", raw("whole", 2, "Lark song recital"), ["\\Seen"]);
      for (let i = 0; i < 11; i++) await c.append("Song", raw(`part-${i}`, 10 + i, `Larkspur seeds ${i}`), ["\\Seen"]);
    });
    const found = await mail().searchMail("lark", 10);
    expect(found.messages[0]!.snippet).toBe("Body of whole.");
    expect(found.messages).toHaveLength(10);
    expect(found.more).toBe(2);
    // Not a full page: newest first, as always, and nothing counted.
    const all = await mail().searchMail("lark", 30);
    expect(all.messages[0]!.snippet).toBe("Body of part-10.");
    expect(all.more).toBeUndefined();
    await servers.imap(me, (c) => c.mailboxDelete("Song"));
  }, 60_000);

  test("of a folder with very many matches, the newest are kept, whatever order they came in", async () => {
    await servers.imap(me, async (c) => {
      await c.mailboxCreate("Bulk");
      await c.append("Bulk", raw("newest", 28, "Damson list"), [], new Date(Date.UTC(2027, 2, 28)));
      for (let i = 0; i < 505; i++) await c.append("Bulk", raw(`bulk-${i}`, 1, "Damson list"), [], new Date(Date.UTC(2027, 2, 1)));
    });
    const [top] = (await mail().searchMail("subject:damson", 3)).messages;
    expect(top!.snippet).toBe("Body of newest.");
    await servers.imap(me, (c) => c.mailboxDelete("Bulk"));
  }, 60_000);

  test("with All Mail, each mail comes once, from its own folder; a draft only All Mail holds is left out", async () => {
    proxy.flags.set("Everything", "\\All");
    await servers.imap(me, async (c) => {
      const all = [
        ["pears", 20, "Quince grafting"],
        ["older", 3, "Quince prices"],
        ["only-all", 15, "Quince jam"],
      ] as const;
      for (const [id, day, subject] of all) await c.append("Everything", raw(id, day, subject), ["\\Seen"]);
      await c.append("Everything", raw("draft", 27, "Quince draft"), ["\\Draft"]);
    });
    expect(ids(await mail().searchMail("quince", 10))).toEqual(["Orchard 30", LAST, "Everything", "Archive", "Orchard 01"]);
    expect(ids(await mail().readThread("<pears@example.com>"))).toEqual([LAST, "Orchard 30"]);
    await servers.imap(me, (c) => c.mailboxDelete("Everything"));
  }, 30_000);

  test("a mail with a file is found with its first words, beside others whose text is elsewhere", async () => {
    // This server refuses a fetch that asks for a part one of the mails doesn't have.
    const mime = (id: string, body: string[]) =>
      [`From: Anselm <anselm@example.com>`, `Subject: Kumquat ${id}`, `Message-ID: <${id}@example.com>`, "MIME-Version: 1.0", ...body].join(
        "\r\n",
      );
    const text = (part: string) => [`--${part}`, "Content-Type: text/plain", "", `Words in ${part}.`];
    const end = (part: string) => [`--${part}--`, ""];
    const csv = ["--mixed", 'Content-Type: text/csv; name="a.csv"', 'Content-Disposition: attachment; filename="a.csv"', "", "a,b"];
    const mixed = "Content-Type: multipart/mixed; boundary=mixed";
    const html = ["--alt", "Content-Type: text/html", "", "<p>Words</p>"];
    const alt = ["--mixed", "Content-Type: multipart/alternative; boundary=alt", "", ...text("alt"), ...html, ...end("alt")];
    await servers.imap(me, async (c) => {
      await c.append("Orchard 07", mime("file", [mixed, "", ...text("mixed"), ...csv, ...end("mixed")]), ["\\Seen"]);
      await c.append("Orchard 07", mime("nested", [mixed, "", ...alt, ...csv, ...end("mixed")]), ["\\Seen"]);
    });
    const found = await mail().searchMail("kumquat", 10);
    expect(found.unsearched).toEqual([]);
    expect(found.messages.map((m) => m.snippet).sort()).toEqual(["Words in alt.", "Words in mixed."]);
  });

  test("two connections per account, also for searches made together; the time with a slow server", async () => {
    const m = mail();
    let start = performance.now();
    await m.searchMail("quince", 10);
    const near = performance.now() - start;
    const folders = new Set(proxy.opened).size;
    expect([proxy.total, proxy.peak]).toEqual([2, 2]);
    // The folders are listed once, not one by one on the second connection.
    expect(proxy.lists).toBeLessThan(6);
    await Promise.all([mail().searchMail("quince", 10), mail().searchMail("jam", 10), mail().readThread("<pears@example.com>")]);
    expect(proxy.total).toBe(8);
    expect(proxy.peak).toBe(2);
    proxy.delay = 40;
    start = performance.now();
    const found = await m.searchMail("quince", 10);
    const far = performance.now() - start;
    console.log(`mail_search over ${folders} folders: ${near.toFixed(0)} ms, ${far.toFixed(0)} ms with 40 ms per command`);
    expect(found.unsearched).toEqual([]);
    expect(far).toBeLessThan(LIMITS.folders / 2);
  }, 60_000);

  test("a folder that fails and one that hangs are named; the rest is still searched, two connections at a time", async () => {
    proxy.failing.add("Orchard 02");
    proxy.hanging.add("Orchard 03");
    const m = mail({ folders: 15_000, folder: 500, texts: 3_000, thread: 3_000 });
    const found = await m.searchMail("quince", 10);
    expect(ids(found)).toEqual(expect.arrayContaining(["Orchard 30", LAST, "Archive", "Orchard 01"]));
    expect(found.unsearched).toEqual(["Orchard 02", "Orchard 03"]);
    expect(proxy.peak).toBe(2);
    await expect(m.readThread("<nowhere@example.com>")).rejects.toThrow("Orchard 02, Orchard 03");
  }, 60_000);

  test("at the time limit, what was found comes back and the folders not reached are named", async () => {
    proxy.delay = 60;
    const start = performance.now();
    const found = await mail({ folders: 2_500, folder: 500, texts: 3_000, thread: 3_000 }).searchMail("quince", 10);
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(ids(found)).toEqual(expect.arrayContaining(["Archive", "Orchard 01"]));
    expect(ids(found)).not.toContain(LAST);
    expect(found.unsearched.at(-1)).toBe(LAST);
    expect(found.unsearched).not.toContain("Orchard 01");
  }, 30_000);

  test("a long thread on a slow server: the newest texts come, the rest say so, one message can be read, a reply goes out", async () => {
    await servers.imap(me, async (c) => {
      await c.mailboxCreate("Long");
      for (let i = 0; i < 30; i++) await c.append("Long", raw(`long-${i}`, i + 1, "Medlar", i ? "long-0" : undefined), ["\\Seen"]);
    });
    proxy.delay = 40;
    const m = mail({ ...LIMITS, thread: 1_500 });
    const { messages, unsearched } = await m.readThread("<long-0@example.com>");
    expect([messages.length, unsearched]).toEqual([30, []]);
    expect(messages.at(-1)!.body.trim()).toBe("Body of long-29.");
    expect(messages[0]!.body).toContain("didn't come in time");
    const one = await m.readThread("<long-0@example.com>", messages[0]!.id);
    expect(one.messages[0]!.body.trim()).toBe("Body of long-0.");
    // The reply needs the newest mail's headers, not every text.
    const draft = await mail({ ...LIMITS, thread: 1, texts: 1 }).createDraft({
      to: ["a@example.com"],
      body: "Yes",
      threadId: "<long-0@example.com>",
    });
    proxy.delay = 0;
    const [box, uid] = draft.id.split(":");
    const source = await servers.imap(me, async (c) => {
      const lock = await c.getMailboxLock(box!);
      try {
        const got = await c.fetchOne(uid!, { source: true }, { uid: true });
        return got ? got.source!.toString() : "";
      } finally {
        lock.release();
      }
    });
    expect(source).toContain("In-Reply-To: <long-29@example.com>");
    await servers.imap(me, (c) => c.mailboxDelete("Long"));
  }, 60_000);

  test("a server that refuses the second connection, or leaves it hanging: all is found on the first, without waiting", async () => {
    for (const second of ["refuse", "hang"] as const) {
      proxy.reset();
      proxy.second = second;
      const start = performance.now();
      const found = await mail().searchMail("quince", 10);
      expect([ids(found).length, found.unsearched]).toEqual([4, []]);
      expect(performance.now() - start).toBeLessThan(LIMITS.folders / 2);
    }
  }, 40_000);

  test("a mail with a Date that isn't one doesn't hide its folder", async () => {
    await servers.imap(me, async (c) => {
      await c.append("Orchard 05", raw("odd", 4, "Persimmon").replace(/Date: .*/, "Date: Tue, 99 Foo 2026 25:61"));
      await c.append("Orchard 05", raw("even", 5, "Persimmon"));
    });
    const found = await mail().searchMail("subject:persimmon", 10);
    expect([found.messages.length, found.unsearched]).toEqual([2, []]);
  }, 30_000);

  test("in:inbox searches the Inbox only", async () => {
    expect(ids(await mail().searchMail("in:inbox quince", 10))).toEqual([]);
    expect(new Set(proxy.opened)).toEqual(new Set(["INBOX"]));
  }, 30_000);

  test("looking up another app's thread id stays in the Inbox and Sent; a mail filed elsewhere is found", async () => {
    await expect(mail().threadInfo("19b2f0c1d2e3")).rejects.toThrow("No such thread");
    expect(proxy.opened.filter((b) => b.startsWith("Orchard"))).toEqual([]);
    expect(await mail().threadInfo("<pears@example.com>")).toMatchObject({ subject: "Quince grafting" });
  }, 30_000);

  test("moving to a folder that isn't there, or can't hold mail, says so", async () => {
    const [hit] = (await mail().searchMail("subject:prices", 1)).messages;
    for (const to of ["Vineyard", "Shelf"]) await expect(mail().moveMail(hit!.id, to)).rejects.toThrow(`No folder “${to}” in this account`);
  }, 30_000);
});

test("the tools name the folders not searched; an empty search with some isn't told as no such mail", async () => {
  let messages: unknown[] = [];
  let unsearched = Array.from({ length: 7 }, (_, i) => `Box ${i + 1}`);
  const account = { id: "a", email: me.email, connectedAt: 0 };
  const api = {
    list: () => [account],
    searchMail: async () => ({ messages, unsearched }),
    readThread: async () => ({ messages, unsearched }),
    searchFiles: async () => undefined,
  } as unknown as AccountsApi;
  const connections = { usable: () => true, refusal: () => undefined, permission: () => "allow" } as never;
  const run = async (name: string, args: object) =>
    (
      await mailCalendarTools(api, {} as never, connections)
        .find((t) => t.name === name)!
        .handler({ chatId: "c" } as McpCallContext, args as never)
    ).text;
  const missed = "Not searched (the mail server failed or took too long): Box 1, Box 2, Box 3, Box 4, Box 5 and 2 more.";
  expect(await run("mail_search", { query: "quince" })).toBe(
    `Nothing in the folders searched, but it may be in one that wasn't. ${missed}\nAttachments weren't looked at, because not every folder could be searched.`,
  );
  messages = [{ id: "INBOX:1", threadId: "<t>", from: "Anselm", to: "", cc: "", subject: "Quince", date: "", snippet: "", body: "Hi" }];
  expect(await run("mail_search", { query: "quince" })).toEndWith(`\n${missed}`);
  expect(await run("mail_read", { threadId: "<t>" })).toContain(missed);
  unsearched = [];
  expect(await run("mail_read", { threadId: "<t>" })).not.toContain("Not searched");
  messages = [];
  expect(await run("mail_search", { query: "quince" })).toBe("No matching email.");
});
