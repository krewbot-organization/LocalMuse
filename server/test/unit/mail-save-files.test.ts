// mail_save_files: an email's attachments saved into the Library's "from mail" folder, as they came, under safe names
// of their own, never over another file or through a link, never runnable, within limits, with where they came from.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Approvals } from "../../src/approvals/approvals.ts";
import type { Connections } from "../../src/connections/connections.ts";
import type { AccountsApi } from "../../src/mail/accounts-api.ts";
import type { MailAppFiles } from "../../src/connectors/connectors.ts";
import { appFileOf, fetchCapped, notTheFile } from "../../src/connectors/mail-apps.ts";
import { SAVE_LIMITS, safeFileName } from "../../src/mail/save-files.ts";
import type { MailFile, SavedFileData } from "../../src/mail/types.ts";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { mailCalendarTools } from "../../src/mcp/tools/mail-calendar.ts";

const LIMITS = { ...SAVE_LIMITS };
let dir: string;
let ws: string;
let files: Array<MailFile & { data: Buffer }>;
let canDownload: boolean;
let saved: number;
/** A file number whose download fails, as a mail server that times out does. */
let failing: number | undefined;
/** The connected mail apps' accounts. */
let apps: MailAppFiles[] = [];

const api = {
  list: () => [{ id: "a", email: "me@example.org", provider: "icloud", connectedAt: 1 }],
  readThread: async () => ({
    messages: [
      {
        id: "INBOX:7",
        threadId: "t1",
        from: "Quarry Weekly <reports@example.com>",
        to: "me@example.org",
        subject: "Week 12 report",
        date: "2027-03-20T09:00:00Z",
        snippet: "",
        unread: false,
        cc: "",
        messageIdHeader: "<x@example.com>",
        body: "Attached.",
        files: files.map(({ data: _, ...f }) => f),
      },
    ],
    unsearched: [],
  }),
  downloadFile: async (_a: string, _m: string, n: number, most: number): Promise<SavedFileData | undefined> => {
    if (!canDownload) return undefined;
    if (n === failing) throw new Error("The mail server took too long, or failed: try again");
    const f = files.find((x) => x.number === n)!;
    const { data, ...file } = f;
    return data.length > most ? { file, problem: "big" } : { file, data };
  },
} as unknown as AccountsApi;
const connections = { usable: () => true, refusal: () => undefined, permission: () => "allow" } as unknown as Connections;

const run = async (args: object = {}) => {
  const tool = mailCalendarTools(
    api,
    {} as Approvals,
    connections,
    undefined,
    ws,
    undefined,
    undefined,
    undefined,
    () => saved++,
    () => apps,
  ).find((t) => t.name === "mail_save_files")!;
  return tool.handler({ chatId: "c", timeZone: "UTC" } as McpCallContext, { threadId: "t1", messageId: "INBOX:7", ...args } as never);
};
const file = (number: number, name: string, text: string, type = "application/pdf") => {
  const data = Buffer.from(text);
  return { number, name, type, size: data.length, data };
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mail-save-"));
  ws = join(dir, "workspace");
  mkdirSync(ws);
  files = [
    file(1, "Week 12.pdf", "%PDF-1.4 week 12"),
    file(2, "../../.bashrc", "echo hi", "text/plain"),
    file(3, "run.sh", "rm -rf /", "text/x-sh"),
  ];
  canDownload = true;
  saved = 0;
  failing = undefined;
  apps = [];
});
afterEach(() => {
  Object.assign(SAVE_LIMITS, LIMITS);
  rmSync(dir, { recursive: true, force: true });
});

test("all of an email's attachments are saved as they came, under safe names, none runnable, with their source noted", async () => {
  const r = await run();
  expect(r.isError).toBeFalsy();
  const there = join(ws, "from mail");
  expect(readFileSync(join(there, "Week 12.pdf"), "utf8")).toBe("%PDF-1.4 week 12");
  // A name with folders in it is only its last part, without the leading dot.
  expect(readFileSync(join(there, "bashrc"), "utf8")).toBe("echo hi");
  expect(existsSync(join(dir, ".bashrc"))).toBe(false);
  for (const n of ["Week 12.pdf", "bashrc", "run.sh"]) expect(lstatSync(join(there, n)).mode & 0o111).toBe(0);
  const sources = JSON.parse(readFileSync(join(there, ".sources.json"), "utf8"));
  expect(sources["Week 12.pdf"]).toMatchObject({
    account: "me@example.org",
    from: "Quarry Weekly <reports@example.com>",
    subject: "Week 12 report",
  });
  expect(r.text).toContain("saved as from mail/Week 12.pdf");
  expect(saved).toBe(1);
});

test("a taken name gets (2) and the file there stays; the same file again is that file", async () => {
  mkdirSync(join(ws, "from mail"));
  writeFileSync(join(ws, "from mail", "Week 12.pdf"), "mine");
  expect((await run({ files: [1] })).text).toContain("saved as from mail/Week 12 (2).pdf");
  expect(readFileSync(join(ws, "from mail", "Week 12.pdf"), "utf8")).toBe("mine");
  expect((await run({ files: [1] })).text).toContain("saved as from mail/Week 12 (2).pdf");
  expect(existsSync(join(ws, "from mail", "Week 12 (3).pdf"))).toBe(false);
});

test("never through a link: a 'from mail' that points elsewhere gets nothing", async () => {
  const outside = join(dir, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(ws, "from mail"));
  const r = await run({ files: [1] });
  expect(r.isError).toBe(true);
  expect(existsSync(join(outside, "Week 12.pdf"))).toBe(false);
});

test("limits: too big a file, too much in one call, a disk without room to spare, numbers that aren't there", async () => {
  SAVE_LIMITS.file = 10;
  const big = await run({ files: [1, 2] });
  expect(big.text).toContain("1. “Week 12.pdf”: not saved, too big");
  expect(big.text).toContain("saved as from mail/bashrc");
  SAVE_LIMITS.file = LIMITS.file;
  SAVE_LIMITS.bytes = 20;
  expect((await run({ files: [1, 3] })).text).toContain("3. “run.sh”: not saved, over");
  SAVE_LIMITS.bytes = LIMITS.bytes;
  SAVE_LIMITS.spare = Number.MAX_SAFE_INTEGER;
  const full = await run({ files: [3] });
  expect(full.isError).toBe(true);
  expect(full.text).toContain("the disk is almost full");
  SAVE_LIMITS.spare = LIMITS.spare;
  expect((await run({ files: [4] })).text).toContain("numbers 1 to 3 (not 4)");
  expect((await run({ files: Array.from({ length: 11 }, (_, i) => i + 1) })).isError).toBe(true);
});

test("an account whose files can't be downloaded says so, and nothing is written", async () => {
  canDownload = false;
  const r = await run();
  expect(r.isError).toBe(true);
  expect(existsSync(join(ws, "from mail", "Week 12.pdf"))).toBe(false);
});

test("safe names", () => {
  expect(safeFileName("..\\..\\x.exe")).toBe("x.exe");
  expect(safeFileName("a\u0000b:c?.pdf")).toBe("ab_c_.pdf");
  expect(safeFileName("...")).toBe("file");
  expect(safeFileName(`${"n".repeat(300)}.pdf`)).toBe(`${"n".repeat(196)}.pdf`);
});

test("a long name in another script is cut by bytes and saved; invisible marks that could fake a type are gone", async () => {
  files = [file(1, `${"報告書".repeat(60)}.pdf`, "%PDF a"), file(2, "invoice\u202Efdp.exe", "MZ")];
  const r = await run();
  expect(r.text).not.toContain("not saved");
  const name = r.text.match(/saved as from mail\/(\S+\.pdf)/)![1]!;
  expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200);
  expect(name.endsWith("報.pdf") || name.endsWith("告.pdf") || name.endsWith("書.pdf")).toBe(true);
  expect(r.text).toContain("saved as from mail/invoicefdp.exe");
});

test("one download failing doesn't hide the others: they're saved, told, and the Library hears of it", async () => {
  failing = 2;
  const r = await run();
  expect(r.text).toContain("2. “../../.bashrc”: not saved, The mail server took too long");
  expect(r.text).toContain("saved as from mail/Week 12.pdf");
  expect(r.text).toContain("saved as from mail/run.sh");
  expect(saved).toBe(1);
});

test("a damaged sources note is started again, and a file is never told as not saved because of it", async () => {
  mkdirSync(join(ws, "from mail"));
  writeFileSync(join(ws, "from mail", ".sources.json"), "null");
  files = [file(1, "__proto__", "x", "text/plain")];
  const r = await run();
  expect(r.text).toContain("saved as from mail/__proto__");
  expect(Object.keys(JSON.parse(readFileSync(join(ws, "from mail", ".sources.json"), "utf8")))).toEqual(["__proto__"]);
});

/** A stand-in Gmail account: its attachments by id; records what it was asked. */
function gmailApp(label: string, byId: Record<string, string>, asked: string[] = []): MailAppFiles {
  return {
    label,
    download: async (messageId, attachmentId, name, most) => {
      asked.push(`${messageId} ${attachmentId} ${name} ${most}`);
      const text = byId[attachmentId];
      if (text === undefined) return { problem: "Gmail: attachment not found" };
      const data = Buffer.from(text);
      return data.length > most ? { problem: "big" } : { data };
    },
  };
}

test("Gmail through the app: the attachments by id are saved under their names, the app named as their source", async () => {
  const asked: string[] = [];
  apps = [gmailApp("Gmail", { a1: "%PDF one", a2: "%PDF two" }, asked)];
  const r = await run({
    threadId: undefined,
    messageId: "18c2f",
    app: "gmail",
    attachments: [
      { id: "a1", name: "Week 1.pdf" },
      { id: "a2", name: "../Week 2.pdf" },
      { id: "nope", name: "gone.pdf" },
    ],
    from: "Quarry Weekly <reports@example.com>",
    subject: "Weekly reports",
  });
  expect(r.text).toStartWith("From the email “Weekly reports” in Gmail:");
  expect(r.text).toContain("1. “Week 1.pdf”: saved as from mail/Week 1.pdf");
  expect(r.text).toContain("2. “../Week 2.pdf”: saved as from mail/Week 2.pdf");
  expect(r.text).toContain("3. “gone.pdf”: not saved, Gmail: attachment not found");
  expect(readFileSync(join(ws, "from mail", "Week 2.pdf"), "utf8")).toBe("%PDF two");
  expect(asked[0]).toBe(`18c2f a1 Week 1.pdf ${SAVE_LIMITS.file}`);
  const sources = JSON.parse(readFileSync(join(ws, "from mail", ".sources.json"), "utf8"));
  expect(sources["Week 1.pdf"]).toMatchObject({ account: "Gmail", subject: "Weekly reports", messageId: "18c2f" });
  expect(saved).toBe(1);
});

test("apps: one whose attachments can't be read says why; several accounts must be named; none connected is said", async () => {
  apps = [{ label: "Outlook", why: "reading its attachments is off (Settings → Connections → Outlook)" }];
  expect((await run({ app: "Outlook", attachments: [{ id: "x", name: "a.pdf" }] })).text).toBe(
    "Outlook's attachments can't be saved: reading its attachments is off (Settings → Connections → Outlook).",
  );
  apps = [gmailApp("Gmail (me@example.org)", {}), gmailApp("Gmail (work@example.org)", { w: "x" })];
  const several = await run({ app: "Gmail", attachments: [{ id: "w", name: "a.pdf" }] });
  expect(several.text).toContain("give one of Gmail (me@example.org), Gmail (work@example.org)");
  expect((await run({ app: "Gmail (work@example.org)", attachments: [{ id: "w", name: "a.pdf" }] })).text).toContain("saved as");
  apps = [];
  expect((await run({ app: "Gmail", attachments: [{ id: "w", name: "a.pdf" }] })).text).toBe("No Gmail or Outlook app is connected.");
});

test("an app's answer: a link to the file (https only) or the bytes themselves, wherever Composio wraps them", () => {
  expect(appFileOf({ data: { file: { name: "a.pdf", mimetype: "application/pdf", s3url: "https://files.example/a?sig=1" } } })).toEqual({
    url: "https://files.example/a?sig=1",
  });
  expect(appFileOf(JSON.stringify({ successful: true, data: { file: { s3url: "https://files.example/b" } } }))).toEqual({
    url: "https://files.example/b",
  });
  expect(appFileOf({ data: { file: { s3url: "http://files.example/plain" } } })).toBeUndefined();
  expect(appFileOf({ data: { contentBytes: Buffer.from("%PDF-1.4 page three").toString("base64") } })).toEqual({
    bytes: Buffer.from("%PDF-1.4 page three"),
  });
  expect(appFileOf({ data: { message: "not found" } })).toBeUndefined();
  // Composio's own link wins over another, wherever each is; a short or plain word isn't a file's bytes.
  expect(appFileOf({ data: { url: "https://app.example/page", file: { s3url: "https://files.example/c" } } })).toEqual({
    url: "https://files.example/c",
  });
  expect(appFileOf({ data: { contentBytes: "None", data: "abcdefghijklmnopqrstuvwxyz" } })).toBeUndefined();
});

test("a file from a link: within its limit, never over plain http or a redirect", async () => {
  const served = (body: string, headers: Record<string, string> = {}) =>
    (async () => new Response(body, { headers })) as unknown as typeof fetch;
  expect(await fetchCapped(served("%PDF"), "https://files.example/a", 10)).toEqual({ data: Buffer.from("%PDF") });
  expect(await fetchCapped(served("x".repeat(50)), "https://files.example/a", 10)).toEqual({ problem: "big" });
  expect(await fetchCapped(served("x", { "content-length": "999" }), "https://files.example/a", 10)).toEqual({ problem: "big" });
  expect(await fetchCapped(served("x"), "http://files.example/a", 10)).toEqual({ problem: "the file's link wasn't safe" });
  for (const bad of [
    "https://10.0.0.5/a",
    "https://[::1]/a",
    "https://localhost/a",
    "https://box.internal/a",
    "https://u:p@files.example/a",
  ])
    expect(await fetchCapped(served("x"), bad, 10)).toEqual({ problem: "the file's link wasn't safe" });
  expect(await fetchCapped((async () => new Response(null)) as unknown as typeof fetch, "https://files.example/empty", 10)).toEqual({
    data: Buffer.alloc(0),
  });
  let options: RequestInit | undefined;
  await fetchCapped(
    (async (_u: string, o: RequestInit) => ((options = o), new Response("x"))) as unknown as typeof fetch,
    "https://f.example/",
    10,
  );
  expect(options?.redirect).toBe("error");
});

test("what an app gives is checked before saving: an error page, a message or the wrong kind is refused", () => {
  expect(notTheFile("Week 1.pdf", Buffer.from("%PDF-1.7 ..."))).toBeUndefined();
  expect(notTheFile("Week 1.pdf", Buffer.from("<!DOCTYPE html><title>Access denied</title>"))).toBe(
    "a web page or a message instead of the file",
  );
  expect(notTheFile("Week 1.pdf", Buffer.from('{"error":"expired"}'))).toBe("a web page or a message instead of the file");
  expect(notTheFile("Week 1.pdf", Buffer.from("garbage"))).toBe("not a .pdf file");
  expect(notTheFile("photo.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBeUndefined();
  expect(notTheFile("costs.xlsx", Buffer.from("PK\x03\x04rest"))).toBeUndefined();
  expect(notTheFile("page.html", Buffer.from("<!doctype html>"))).toBeUndefined();
  expect(notTheFile("data.json", Buffer.from("{}"))).toBeUndefined();
  expect(notTheFile("notes.bin", Buffer.from("anything"))).toBeUndefined();
});
