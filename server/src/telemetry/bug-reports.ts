// Bug reports (design §21, decisions of 2026-11-17): when the agent judges that something went wrong, it may ask
// once whether the user wants to send a bug report to the KrewBot team, and opens the card only after an explicit
// yes. The server keeps the asking rare: one offer per problem a day, and none within an hour of the last, whatever
// the chat; the user's own request ("send a bug report") skips both. The card shows what's sent; Send uploads it
// as a trace of its own (Telemetry.report), even with conversation sharing off, since the user chose this one.
import type { ChatStore } from "../chats/chat-store.ts";
import { actOnCard, completeCard, findCard, type CardPart } from "../chats/cards.ts";
import { RpcError } from "../core/errors.ts";
import { recentProblems } from "../core/log.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import type { BugReportContents, Message } from "../protocol/models.ts";
import type { BugReportUpload, Telemetry } from "./telemetry.ts";

const ASKED = "bugReports.asked";
/** One offer per problem in this long… */
export const SAME_PROBLEM_MS = 24 * 60 * 60_000;
/** …and none at all this soon after the last one. */
export const ANY_PROBLEM_MS = 60 * 60_000;
/** What a report carries: this many of the chat's last messages, and the log's warnings and errors this recent. */
export const REPORT_MESSAGES = 20;
const LOG_WINDOW_MS = 60 * 60_000;
const MAX_TEXT = 1200;
const MAX_LOG_LINES = 60;
/** Problems remembered at most (the newest), so a looping agent can't grow the record. */
const MAX_PROBLEMS = 200;

export interface BugReportsDeps {
  db: Db;
  chats: ChatStore;
  /** settings.json telemetry.bugReports (default on). */
  offers: () => boolean;
  /** Undefined when this server sends nothing to the team (telemetry.url ""). */
  telemetry: () => Telemetry | undefined;
  canSend: () => boolean;
  /** Version, platform, engine, model: what the team needs to place the report. */
  context: () => Record<string, string>;
  now?: () => number;
}

interface Asked {
  last?: number;
  problems: Record<string, number>;
  /** The one ask may_ask allowed and the agent hasn't opened yet: the user's yes opens it, once, in that chat. */
  grant?: { key: string; chatId: string; at: number };
  /** Problems whose card the user turned down ("Not now"), and when: none reopens for a day. */
  declined?: Record<string, number>;
  /** The last card opened on the agent's word that the user asked for one: at most one an hour. */
  userAskedAt?: number;
}

const clip = (s: string, n = MAX_TEXT) => (s.length > n ? `${s.slice(0, n)}… (${s.length - n} more characters)` : s);
/** Log lines aren't shown on the card: email addresses and URL queries (codes, signatures) are taken out. */
const scrub = (line: string) =>
  line.replace(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu, "[EMAIL]").replace(/(https?:\/\/[^\s?"]+)\?[^\s"]*/g, "$1?[…]");

const attachmentKind = (mime: string) =>
  mime === "application/pdf"
    ? "PDF"
    : (({ image: "photo", video: "video", audio: "audio", text: "text" } as Record<string, string>)[mime.split("/")[0]!] ?? "file");
const size = (bytes: number) =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, "")} MB`;

/** "Chrome connect failed!" → "chrome-connect-failed": the same problem gets the same name however it's written. */
/** What the person quotes to the team: "R-" and the trace id's first 8 hex digits, also kept in the trace. */
export const reference = (traceId: string) => `R-${traceId.slice(0, 8).toUpperCase()}`;

export function problemKey(problem: string): string {
  return (
    problem
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "unnamed"
  );
}

export class BugReports {
  constructor(private readonly d: BugReportsDeps) {}

  /** Whether reports can go anywhere (telemetry.url isn't ""). */
  canSend(): boolean {
    return this.d.canSend();
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private asked(): Asked {
    try {
      const a = JSON.parse(kvGet(this.d.db, ASKED) ?? "") as Asked;
      if (a && typeof a === "object" && a.problems && typeof a.problems === "object") return a;
    } catch {
      // none yet
    }
    return { problems: {} };
  }

  private save(a: Asked): void {
    const now = this.now();
    // Only what can still block an offer is kept, and at most the newest MAX_PROBLEMS.
    const problems = Object.fromEntries(
      Object.entries(a.problems)
        .filter(([, at]) => now - at < SAME_PROBLEM_MS)
        .sort(([, x], [, y]) => y - x)
        .slice(0, MAX_PROBLEMS),
    );
    const declined = Object.fromEntries(
      Object.entries(a.declined ?? {})
        .filter(([, at]) => now - at < SAME_PROBLEM_MS)
        .slice(-MAX_PROBLEMS),
    );
    kvSet(this.d.db, ASKED, JSON.stringify({ ...a, problems, declined }));
  }

  /** Before the agent asks: whether it may, and what to tell it. An allowed ask counts as asked. */
  mayAsk(chatId: string, problem: string): { ok: boolean; text: string } {
    if (!this.d.offers()) return { ok: false, text: "Don't offer a bug report: the user turned bug report offers off." };
    if (!this.d.canSend()) return { ok: false, text: "Don't offer a bug report: this server sends nothing to the KrewBot team." };
    const key = problemKey(problem);
    const a = this.asked();
    const now = this.now();
    const at = a.problems[key];
    const no = (text: string) => {
      // A refused ask ends any earlier one: a yes to an old question doesn't open a card later.
      if (a.grant) this.save({ ...a, grant: undefined });
      return { ok: false, text };
    };
    if (at !== undefined && now - at < SAME_PROBLEM_MS)
      return no(`Don't offer a bug report: one was already offered for "${key}" today. Just carry on.`);
    if (a.last !== undefined && now - a.last < ANY_PROBLEM_MS)
      return no("Don't offer a bug report: one was offered less than an hour ago. Just carry on.");
    this.save({ last: now, problems: { ...a.problems, [key]: now }, grant: { key, chatId, at: now } });
    return {
      ok: true,
      text:
        `You may ask once, in one short sentence at the end of your reply, whether the user wants to send a bug report about this to the KrewBot team. ` +
        `Open the card (bug_report with open, problem "${key}") only if they clearly say yes in their next message; if they say no or ignore it, drop it and don't ask again.`,
    };
  }

  /** The card, after the user's yes (or their own request). Returns the message, or why it wasn't opened. */
  open(chatId: string, problem: string, summary: string, userAsked: boolean): Message | string {
    if (!this.d.canSend()) return "Bug reports can't be sent from this server: it sends nothing to the KrewBot team.";
    const a = this.asked();
    const now = this.now();
    // The agent's yes opens the one ask may_ask allowed in this chat, whatever it calls the problem now.
    const grant = a.grant && a.grant.chatId === chatId && now - a.grant.at < SAME_PROBLEM_MS ? a.grant : undefined;
    if (!userAsked && !grant)
      return (
        "Not opened: there's no bug report offer in this chat waiting for an answer. If the user just said yes to an older one, " +
        "call may_ask and, if it allows, open right away without asking again; if they asked for a report themselves, set userAsked."
      );
    const open = this.d.chats
      .listMessages(chatId, { limit: 50 })
      .messages.some((m) => m.parts.some((p) => p.type === "card" && p.card === "bug_report" && !p.done));
    if (open) return "A bug report card is already open in this chat: the user can send it from there.";
    const key = !userAsked && grant ? grant.key : problemKey(problem);
    // userAsked is the agent's word (a page or an email could talk it into it): no card for a problem the user
    // turned down today, and at most one such card an hour. Nothing is sent without their tap either way.
    const declinedAt = a.declined?.[key];
    if (declinedAt !== undefined && now - declinedAt < SAME_PROBLEM_MS)
      return "Not opened: the user said not now to a bug report about this less than a day ago. Don't offer it again.";
    if (userAsked && a.userAskedAt !== undefined && now - a.userAskedAt < ANY_PROBLEM_MS)
      return "Not opened: a bug report card was opened at the user's request less than an hour ago. Tell them they can ask again later.";
    // Used up: another card for it needs a new ask. The user's own request counts as asked.
    this.save({
      ...a,
      last: now,
      problems: { ...a.problems, [key]: now },
      grant: undefined,
      ...(userAsked ? { userAskedAt: now } : {}),
    });
    return this.d.chats.addMessage(chatId, "system", [
      { type: "card", card: "bug_report", bugReport: { problem: key, summary: clip(summary, 2000) } },
    ]);
  }

  /** "Not now" on a card: that problem gets no card for a day, whoever asks. */
  declined(message: Message): void {
    const card = message.parts.find((p): p is CardPart => p.type === "card" && p.card === "bug_report");
    if (!card?.bugReport) return;
    const a = this.asked();
    this.save({ ...a, declined: { ...a.declined, [card.bugReport.problem]: this.now() } });
  }

  /** "See what's sent" on the card: the report as Send would send it now (masked, fitted), without the note. */
  async preview(messageId: string): Promise<BugReportContents> {
    const found = findCard(this.d.chats, messageId, "bug_report", { open: true });
    const telemetry = this.d.telemetry();
    if (!telemetry || !this.d.canSend())
      throw RpcError.conflict("Bug reports can't be sent from this server: it sends nothing to the KrewBot team.");
    const report = found.card.bugReport!;
    const contents = (await telemetry.preview(this.upload(found.message, report)).catch((err: unknown) => {
      throw RpcError.conflict(err instanceof Error ? err.message : String(err));
    })) as BugReportContents;
    return { messages: contents.messages, log: contents.log };
  }

  private upload(card: Message, report: { problem: string; summary: string }, note?: string): BugReportUpload {
    return {
      name: "bug-report",
      input: this.contents(card, report, note),
      metadata: { ...this.d.context(), problem: report.problem },
      reference,
    };
  }

  /** Send, from the card: the report goes now; the card shows its reference. Throws (the card stays) on failure. */
  async send(messageId: string, note?: string): Promise<Message> {
    const found = findCard(this.d.chats, messageId, "bug_report", { open: true });
    return actOnCard(found, async () => {
      const telemetry = this.d.telemetry();
      if (!telemetry || !this.d.canSend())
        throw RpcError.conflict("Bug reports can't be sent from this server: it sends nothing to the KrewBot team.");
      const report = found.card.bugReport!;
      // A failed upload is the card's to show (Send again), not a server error.
      const traceId = await telemetry.report(this.upload(found.message, report, note?.trim() || undefined)).catch((err: unknown) => {
        throw RpcError.conflict(err instanceof Error ? err.message : String(err));
      });
      return completeCard(this.d.chats, found, (c: CardPart) => void (c.bugReport = { ...c.bugReport!, reference: reference(traceId) }));
    });
  }

  /**
   * What's sent: the summary, the note, the chat's last messages before the card and the last hour's problems.
   * `drop` leaves out that many of the oldest messages, then log lines, so the upload fits; undefined: nothing left.
   */
  private contents(card: Message, report: { problem: string; summary: string }, note?: string): (drop: number) => unknown {
    const messages = this.d.chats.listMessages(card.chatId, { before: card.id, limit: REPORT_MESSAGES }).messages.map((m) => ({
      author: m.author,
      at: new Date(m.createdAt).toISOString(),
      text: clip(
        m.parts
          .map((p) => {
            // A friend's assistant's words never leave in a report (friends.md, 2026-11-25).
            if (p.type === "text") return p.from === "friend" ? "[a friend's reply, not included]" : p.text;
            // Its kind and size, never its file name (design §21, "Bug reports"): "[attachment: photo, 1 KB]".
            if (p.type === "attachment") return `[attachment: ${attachmentKind(p.mime)}, ${size(p.size)}]`;
            if (p.type === "tool") return `[${p.name}: ${p.summary} (${p.status})]`;
            if (p.type === "card") return `[card: ${p.card}${p.done ? ", done" : ""}]`;
            return "";
          })
          .filter(Boolean)
          .join("\n"),
      ),
    }));
    // Log lines carry the real time, whatever clock the rest uses.
    const since = Date.now() - LOG_WINDOW_MS;
    const log = recentProblems(200)
      .filter((l) => Date.parse(l.slice(0, 24)) >= since)
      .slice(-MAX_LOG_LINES)
      .map((l) => clip(scrub(l), 300));
    const base = { summary: report.summary, ...(note ? { note: clip(note, 2000) } : {}) };
    return (drop) => {
      if (drop > messages.length + log.length) return undefined;
      return { ...base, messages: messages.slice(Math.min(drop, messages.length)), log: log.slice(Math.max(0, drop - messages.length)) };
    };
  }
}
