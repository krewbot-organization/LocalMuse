import { expect, test } from "bun:test";
import { gmailBox } from "../../src/connectors/gmail-threads.ts";

const NOW = Date.parse("2027-01-05T12:00:00Z");
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
/** A mail as Gmail's API has it, in Composio's wrapping. */
const gmail = (o: { from: string; to: string; body?: string; html?: string; labels: string[]; file?: string; subject?: string }) => ({
  labelIds: o.labels,
  internalDate: String(NOW),
  payload: {
    mimeType: "multipart/alternative",
    headers: [
      { name: "From", value: o.from },
      { name: "To", value: o.to },
      { name: "Subject", value: o.subject ?? "Re: The “venue”: (Friday)" },
    ],
    parts: [
      ...(o.body === undefined ? [] : [{ mimeType: "text/plain", filename: "", body: { data: b64(o.body) } }]),
      ...(o.html === undefined ? [] : [{ mimeType: "text/html", filename: "", body: { data: b64(o.html) } }]),
      ...(o.file ? [{ mimeType: "application/pdf", filename: o.file, body: { attachmentId: "x" } }] : []),
    ],
  },
});

const asked = gmail({ from: "Anna <anna@acme.com>", to: "me@gmail.com", body: "Could you confirm? Grüße", labels: ["INBOX"] });
const answer = gmail({
  from: "me@gmail.com",
  to: "Anna <anna@acme.com>",
  body: "Yes.",
  html: "<p>Yes.</p>",
  labels: ["SENT"],
  file: "plan.pdf",
});

function box(mails: Record<string, unknown>, listed?: unknown) {
  const calls: Array<Record<string, unknown>> = [];
  const b = gmailBox(
    "app:1",
    async (slug, args) => {
      calls.push({ slug, ...args });
      if (slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") return { data: mails[args.message_id as string] };
      return (
        listed ?? {
          data: {
            messages: [
              ...Object.keys(mails).map((id) => ({ messageId: id, threadId: "t1", sender: "x", messageTimestamp: "2027-01-05T11:00:00Z" })),
              { messageId: "other", threadId: "t2", sender: "x", messageTimestamp: "2027-01-05T11:00:00Z" },
            ],
          },
        }
      );
    },
    () => NOW,
  );
  return { b, calls };
}

test("a thread: its mails one by one, who sent them by the label, and the text as written", async () => {
  const draft = gmail({ from: "me@gmail.com", to: "", body: "Hm", labels: ["DRAFT"] });
  const { b, calls } = box({ a: asked, s: answer, d: draft });
  const mails = await b.thread("t1", "s");
  expect(mails).toEqual([
    { id: "s", from: "me@gmail.com", to: "Anna <anna@acme.com>", at: NOW, body: "Yes.", files: ["plan.pdf"], sent: true },
    { id: "a", from: "Anna <anna@acme.com>", to: "me@gmail.com", at: NOW, body: "Could you confirm? Grüße", files: [], sent: false },
  ]);
  expect(calls[1]).toMatchObject({ query: "subject:(The venue Friday) newer_than:90d", verbose: false });
});

test("only HTML, and Composio's own short form", async () => {
  const html = gmail({ from: "anna@acme.com", to: "me@gmail.com", html: "<p>Could you <b>confirm</b>?</p>", labels: ["INBOX"] });
  const short = { labelIds: ["SENT"], sender: "me@gmail.com", to: "anna@acme.com", subject: "Venue", messageText: "Yes.", messageTimestamp: "2027-01-05T11:00:00Z" }; // prettier-ignore
  const mails = await box({ a: html, s: short }).b.thread("t1", "s");
  expect(mails.map((m) => m.body.trim())).toEqual(["Yes.", "Could you confirm?"]);
});

test("nothing that came cut, or isn't clear, is read", async () => {
  const sample = `Composio sent only a sample of this result ${JSON.stringify({ successful: true, data_preview: answer })}`;
  const fails = async (mails: Record<string, unknown>, listed?: unknown) => {
    const error = await box(mails, listed).b.thread("t1", "s").catch(String);
    expect(typeof error).toBe("string");
  };
  const b = gmailBox("app:1", async () => sample, () => NOW); // prettier-ignore
  expect(await b.thread("t1", "s").catch(String)).toContain("came cut");
  expect(await b.since("sent", String(NOW)).catch(String)).toContain("came cut");
  const { labelIds: _, ...unlabelled } = answer;
  await fails({ a: asked, s: unlabelled });
  await fails({ a: { labelIds: ["INBOX"], snippet: "Could you…" }, s: answer });
  await fails({ a: asked, s: gmail({ from: "me@gmail.com", to: "a@b.c", labels: ["SENT"] }) });
  await fails({ a: asked, s: gmail({ from: "me@gmail.com", to: "a@b.c", body: "Yes.", labels: ["SENT"], subject: "Re:" }) });
  const many = Array.from({ length: 50 }, (_, i) => ({ messageId: `m${i}`, threadId: "t2", sender: "x" }));
  await fails({ a: asked, s: answer }, { data: { messages: many } });
  const large = structuredClone(answer) as ReturnType<typeof gmail>;
  (large.payload.parts[0] as { body: unknown }).body = { attachmentId: "x" };
  await fails({ a: asked, s: large });
});

test("a thread with a mail missing isn't used", async () => {
  const ids = (mail: ReturnType<typeof gmail>, id: string, refs = "") => {
    const m = structuredClone(mail);
    m.payload.headers.push({ name: "Message-ID", value: id }, { name: "References", value: refs });
    return m;
  };
  const first = ids(asked, "<1@x>");
  expect(await box({ a: first, s: ids(answer, "<2@x>", "<1@x>") }).b.thread("t1", "s")).toHaveLength(2);
  expect(await box({ a: first, s: ids(answer, "<3@x>", "<1@x> <2@x>") }).b.thread("t1", "s").catch(String)).toContain("is missing"); // prettier-ignore
  // Its first mail here answers ones from before the person was in it.
  const list = { data: { messages: ["t1", "s"].map((id) => ({ messageId: id, threadId: "t1", sender: "x" })) } };
  const added = { t1: ids(asked, "<2@x>", "<1@x>"), s: ids(answer, "<3@x>", "<1@x> <2@x>") };
  expect(await box(added, list).b.thread("t1", "s")).toHaveLength(2);
  expect(
    await box({ s: answer }, { data: { messages: [] } })
      .b.thread("t1", "s")
      .catch(String),
  ).toContain("doesn't find");
});

test("a signature's logo is no file, and a forwarded mail or a footer isn't the writer's text", async () => {
  const part = (mimeType: string, words: string) => ({ mimeType, filename: "", body: { data: b64(words) } });
  const mail = structuredClone(asked) as { payload: { mimeType: string; parts: unknown[] } };
  mail.payload.mimeType = "multipart/mixed";
  mail.payload.parts = [
    {
      mimeType: "multipart/alternative",
      filename: "",
      parts: [part("text/plain", "Here's the quote."), part("text/html", "<p>Here's the quote.</p>")],
    },
    { mimeType: "image/png", filename: "logo.png", headers: [{ name: "Content-ID", value: "<l>" }], body: { attachmentId: "l" } },
    { mimeType: "message/rfc822", filename: "", parts: [part("text/plain", "I'll pay you on Friday.")] },
    part("text/html", "<p>Sent by ACME</p>"),
  ];
  const [m] = await box({ s: mail }).b.thread("t1", "s");
  expect(m!.files).toEqual(["mail"]);
  expect(m!.body.split(/\n+/).filter(Boolean)).toEqual(["Here's the quote.", "Sent by ACME"]);
});

test("more than one list of new mail", async () => {
  const at = (i: number) => NOW - i * 60_000;
  const all = Array.from({ length: 70 }, (_, i) => ({
    messageId: `m${i}`,
    threadId: `m${i % 2 ? i : i - 1}`,
    sender: "x",
    internalDate: at(i),
  }));
  const queries: string[] = [];
  const run = async (_: string, { query }: Record<string, unknown>) => {
    queries.push(String(query));
    const before = Number(/before:(\d+)/.exec(String(query))?.[1] ?? Infinity) * 1000;
    return { data: { messages: all.filter((m) => m.internalDate < before).slice(0, 50) } };
  };
  const r = await gmailBox("app:1", run, () => NOW).since("inbox", String(NOW));
  expect(r.messages).toHaveLength(70);
  expect(queries).toHaveLength(2);
  expect(r.messages.filter((m) => m.starts)).toHaveLength(35);
});

test("sent mail: nothing at first, then what came since, an hour back", async () => {
  const { b, calls } = box({ s: answer });
  expect(await b.since("sent")).toEqual({ messages: [], cursor: String(NOW) });
  expect(calls).toHaveLength(0);
  const r = await b.since("sent", String(NOW));
  expect(r.messages[0]).toEqual({ id: "s", threadId: "t1", at: Date.parse("2027-01-05T11:00:00Z"), starts: false });
  expect(calls[0]!.query).toBe(`in:sent after:${NOW / 1000 - 3600}`);
});

test("a To-do's link leads to its thread", () => {
  const { b } = box({});
  expect(b.isFrom("app:https://mail.google.com/mail/#all/18c2f", "18c2f")).toBe(true);
  expect(b.isFrom("app:https://mail.google.com/mail/u/0/#inbox/18c2f", "18c2f")).toBe(true);
  expect(b.isFrom("app:https://mail.google.com/mail/#all/18c2f0", "18c2f")).toBe(false);
  expect(b.isFrom("gmail:18c2f", "18c2f")).toBe(false);
});
