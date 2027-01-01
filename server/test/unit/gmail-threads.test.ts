import { expect, test } from "bun:test";
import { gmailBox } from "../../src/connectors/gmail-threads.ts";

const NOW = Date.parse("2027-01-05T12:00:00Z");
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
/** A mail as Gmail's API has it, in Composio's wrapping. */
const gmail = (o: { from: string; to: string; body?: string; html?: string; labels: string[]; file?: string; subject?: string }) => ({
  labelIds: o.labels,
  internalDate: String(NOW),
  payload: {
    mimeType: "multipart/mixed",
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

test("sent mail: nothing at first, then what came since, an hour back", async () => {
  const { b, calls } = box({ s: answer });
  expect(await b.since("sent")).toEqual({ messages: [], cursor: String(NOW) });
  expect(calls).toHaveLength(0);
  const r = await b.since("sent", String(NOW));
  expect(r.messages[0]).toEqual({ id: "s", threadId: "t1", at: Date.parse("2027-01-05T11:00:00Z") });
  expect(calls[0]!.query).toBe(`in:sent after:${NOW / 1000 - 3600}`);
});

test("a To-do's link leads to its thread", () => {
  const { b } = box({});
  expect(b.isFrom("app:https://mail.google.com/mail/#all/18c2f", "18c2f")).toBe(true);
  expect(b.isFrom("app:https://mail.google.com/mail/u/0/#inbox/18c2f", "18c2f")).toBe(true);
  expect(b.isFrom("app:https://mail.google.com/mail/#all/18c2f0", "18c2f")).toBe(false);
  expect(b.isFrom("gmail:18c2f", "18c2f")).toBe(false);
});
