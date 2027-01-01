import { domainToUnicode } from "node:url";
import { DETAILS_KIND, normalizeDetail } from "../browser/details.ts";
import { askerOf } from "../chats/chat-store.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import type { EventHub } from "../core/events.ts";
import { RpcError } from "../core/errors.ts";
import { OUTSIDE_SANDBOX_TOOL, USE_FILE_TOOL } from "../permissions/access.ts";
import { NOBODY_TO_ASK } from "./nobody.ts";
import { addressIn, carriesAnything, linksIn, sameLink, siteName, sitesIn } from "../permissions/uploads.ts";
import { ANY_SITE } from "../permissions/any-site.ts";
import { alwaysWarning, canAlways, describeKind, kindOf, scopeCovers } from "../permissions/kinds.ts";
import type { AlwaysChoice, Approval, ApprovalStatus } from "../protocol/models.ts";

/** What an approval is, for the card's Always (kinds.ts). Several asks: Always covers them all, or isn't offered. */
export interface Asks {
  kind?: string;
  scope?: string;
  /** A command line with asks of several kinds or scopes. */
  asks?: Array<{ kind: string; scope: string }>;
  /** Ask-only: one tap from any device, never Always (decision 12). */
  askOnly?: boolean;
  /**
   * Sensitive details it sends ("passport number", "date of birth") and where to: it asks until each has its own Always for
   * that destination, whatever the channel's Always says. `allowed`: the channel itself needs no card (its own level).
   */
  sensitive?: { what: string[]; to: string; allowed?: boolean };
  /** JSON-able: kept with the card, read back by the service that acts on it (never shown, never edited). */
  data?: unknown;
  /** An editable card (friends.md): the text approving sends; the device may change it when deciding. */
  draft?: string;
  /**
   * The user's details a form would send: the card offers to let them go to any site, and once
   * all are saved the form doesn't ask. Kept in the card's data.
   */
  details?: string[];
  /** The assistant's own words on what a button without a label does, for its Buy card. Kept in the card's data. */
  says?: string;
  /** Opt-in boxes the agent ticked on a form: a scan never sends them (approval.ts). */
  optIns?: string[];
}

export const APPROVAL_TTL_MS = 3 * 24 * 3600_000;
/** Why an approval for a browser page expired when the page closed: its card offers Try again (approvals.retry). */
export const PAGE_CLOSED = "the page was closed";
/** Added to an expiry's reason when the user had approved it (its grant unused): the notes say so. */
export const AFTER_APPROVED = ", after the user approved it";
/** Try again is offered on such a card this long after it expired: an old one's step is long past. */
export const RETRY_WINDOW_MS = 24 * 3600_000;
const FOUR_HOURS_MS = 4 * 3600_000;
/** The links one turn keeps from its results (sawLinks): a long page's worth. */
const MAX_SEEN_LINKS = 5_000;
/** How long a withdrawn answer is refused (approvals.withdraw): ample for a frame still on its way. */
const WITHDRAWN_MS = 10 * 60_000;
/**
 * An approval the agent hasn't used lapses this long after its turn picked up the go-ahead (`pickedUp`), not after the
 * tap: a go-ahead waiting behind a long turn, or a macOS permission the action stopped for (`hold`), doesn't eat it.
 * Not picked up yet, it lasts as long as a card waits for the user.
 */
export const GRANT_TTL_MS = 10 * 60_000;
/** Why an approval the agent didn't use in time expired: its card says Expired with this; the agent is told. */
export const GRANT_LAPSED = "approved, but not used in time: ask again";
/** Friends' cards: the friends service acts on them (friends/answer.ts), never the agent. */
const NOT_FRIENDS = "substr(tool, 1, 7) != 'friend_'";
/**
 * The approval is the turn's person's (security #15): the `?` takes askerOf the chat whose turn uses it. One from
 * before its person was kept, any turn's, as before.
 */
const MINE = "(asker IS NULL OR asker = ?)";
/** A given approval still usable: the two `?` take grantCuts(). */
const GRANTED = "status = 'approved' AND (grant_from > ? OR (grant_from IS NULL AND decided_at > ?))";

interface Row {
  id: number;
  chat_id: string;
  tool: string;
  input_key: string;
  action: string;
  status: ApprovalStatus;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  reminded_4h: number;
  reminded_expiry_day: number;
  told_agent: number;
  critical: number;
  expired_reason: string | null;
  retried_at: number | null;
  grant_from: number | null;
  kind: string | null;
  scope: string | null;
  asks: string | null;
  data: string | null;
  draft: string | null;
}

// Interactive grants stay with the chat that requested them. Scheduled runs report to their
// parent and have no interactive continuation. Page-bound grants never transfer.
const OF_CHAT =
  "(chat_id = ? OR (substr(tool,1,8) != 'browser_' AND chat_id IN (SELECT id FROM chats WHERE parent_chat_id = ? AND schedule_id IS NOT NULL)))";

/** What the agent hears of a card the person rejected: not again, and not another way either. */
export const REJECTED =
  "was rejected by the user. Don't retry it, and don't do it another way either; ask the person what they want instead.";

/** A draft a run nobody follows wrote: saved with the message that tells of it, never on its own. */
export interface HeldDraft {
  account: string;
  to: string[];
  cc: string[];
  save(): Promise<unknown>;
}

/** Every text in a call's input, its fields' names too. */
const wordsIn = (v: unknown): string[] =>
  typeof v === "string" ? [v] : v && typeof v === "object" ? Object.entries(v).flat().flatMap(wordsIn) : [];

/** A connected app's tool is "<app>__<tool>". */
const appOf = (tool: string) => tool.split("__")[0]!;

/** Whether such a run wrote this address in a call of its own, or it's built on one it did. */
const wroteItself = (turn: { wrote?: string[]; own?: string[] }, link: string) => {
  const f = flat(link);
  return !!turn.wrote?.some((w) => w.includes(f)) || !!turn.own?.some((o) => f.includes(o));
};

/** A text without its punctuation, spaces and encoding: the same link however it's written. */
const flat = (s: string) => {
  let t = s;
  try {
    t = decodeURIComponent(s);
  } catch {
    // A lone "%": as it is.
  }
  return t
    .replaceAll("&amp;", "&")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
};

/** A host without its "www.". */
const bareHost = (host: string) => host.replace(/^www\./, "");

export class Approvals {
  /** Friends handle their own cards. A tool awaiting a decision already owns the next step. */
  onDecision?: (approval: Approval, waiting: boolean) => void;
  /**
   * A card's text as the agent reads it: the person's card shows what a form sends, vault values included, but the
   * agent never reads a vault value ("Sends: … iban = GB82 …").
   */
  forAgent: (text: string) => string = (text) => text;

  constructor(
    private readonly db: Db,
    private readonly events: EventHub,
    private readonly now: () => number = Date.now,
  ) {}

  /** A worker's approval names the chat that started the worker, however old the worker is. */
  private toApproval(r: Row): Approval {
    const a = toApproval(r);
    if (a.offersRetry && (r.decided_at ?? 0) < this.now() - RETRY_WINDOW_MS) delete a.offersRetry;
    const chat = this.db.query("SELECT parent_chat_id, schedule_id, ended_at FROM chats WHERE id = ?").get(r.chat_id) as {
      parent_chat_id: string | null;
      schedule_id: string | null;
      ended_at: number | null;
    } | null;
    if (chat?.parent_chat_id) {
      a.parentChatId = chat.parent_chat_id;
      if (!chat.schedule_id && chat.ended_at !== null) delete a.offersRetry;
    }
    return a;
  }

  /** Queue an action for approval. The same pending action in the same chat isn't queued twice. */
  queue(chatId: string, tool: string, inputKey: string, action: string, what: Asks = {}): Approval {
    if (this.neverAsks(chatId)) throw new Error(NOBODY_TO_ASK);
    const existing = this.db
      .query("SELECT * FROM approvals WHERE chat_id = ? AND input_key = ? AND status = 'pending'")
      .get(chatId, inputKey) as Row | null;
    if (existing) return this.toApproval(existing);
    const now = this.now();
    const row = this.db
      .query(
        `INSERT INTO approvals (chat_id, tool, input_key, action, status, created_at, expires_at, critical, kind, scope, asks, data, draft, asker)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        chatId,
        tool,
        inputKey,
        action,
        now,
        now + APPROVAL_TTL_MS,
        // Ask-only if any part is (a line with `curl … | sh` among other asks).
        what.askOnly || kindOf(what.kind)?.askOnly || what.asks?.some((x) => kindOf(x.kind)?.askOnly) ? 1 : 0,
        what.kind ?? null,
        what.scope ?? null,
        // Several asks, or one that isn't the card's own kind (a sensitive detail on a channel already Always).
        what.asks?.length && (what.asks.length > 1 || what.asks[0]!.kind !== what.kind || what.asks[0]!.scope !== (what.scope ?? ""))
          ? JSON.stringify(what.asks)
          : null,
        what.data !== undefined
          ? JSON.stringify(what.data)
          : what.details?.length || what.says
            ? JSON.stringify({ details: what.details, says: what.says })
            : null,
        what.draft ?? null,
        // Whose it is: the person whose turn asked (security #15). Acting on it is for them, whoever taps.
        askerOf(this.db, chatId),
      ) as Row;
    return this.publish(row);
  }

  /** Whose the approval is (security #15); undefined for one from before that was kept. */
  askerOf(id: number): string | undefined {
    return (this.db.query("SELECT asker FROM approvals WHERE id = ?").get(id) as { asker: string | null } | null)?.asker ?? undefined;
  }

  /** If this exact call was approved and not yet used, mark it used and return true. */
  consumeApproved(chatId: string, inputKey: string): Approval | undefined {
    const row = this.db
      .query(`SELECT * FROM approvals WHERE ${OF_CHAT} AND input_key = ? AND ${MINE} AND ${GRANTED} ORDER BY id LIMIT 1`)
      .get(chatId, chatId, inputKey, askerOf(this.db, chatId), ...this.grantCuts()) as Row | null;
    if (!row) return undefined;
    return this.publish(this.db.query("UPDATE approvals SET status = 'used' WHERE id = ? RETURNING *").get(row.id) as Row);
  }

  /** An approved call that hasn't run yet (consumeApproved without using it). */
  hasApproved(chatId: string, inputKey: string): boolean {
    return !!this.db
      .query(`SELECT 1 FROM approvals WHERE ${OF_CHAT} AND input_key = ? AND ${MINE} AND ${GRANTED} LIMIT 1`)
      .get(chatId, chatId, inputKey, askerOf(this.db, chatId), ...this.grantCuts());
  }

  /** What the user approved of what this chat asked, newest first, as the agent may read it. `ran`: the agent then ran it. */
  approvedIn(chatId: string, limit: number): Array<{ action: string; ran: boolean }> {
    const rows = this.db
      .query(`SELECT * FROM approvals WHERE chat_id = ? AND status IN ('approved', 'used') AND ${NOT_FRIENDS} ORDER BY id DESC LIMIT ?`)
      .all(chatId, limit) as Row[];
    return rows.map((r) => ({ action: this.forAgent(r.action), ran: r.status === "used" }));
  }

  private grantCuts(): [number, number] {
    const now = this.now();
    return [now - GRANT_TTL_MS, now - APPROVAL_TTL_MS];
  }

  /**
   * A turn of the chat's agent started: the go-aheads it now has (including scheduled runs) count their minutes from here;
   * only its person's (another person's turn can't use them).
   */
  pickedUp(chatId: string): void {
    this.db
      .query(`UPDATE approvals SET grant_from = ? WHERE ${OF_CHAT} AND ${MINE} AND status = 'approved' AND grant_from IS NULL`)
      .run(this.now(), chatId, chatId, askerOf(this.db, chatId));
  }

  /** The approved call stopped for a macOS permission: its minutes start again at the turn told it's on. */
  hold(chatId: string, inputKey: string): void {
    this.db
      .query(`UPDATE approvals SET grant_from = NULL WHERE ${OF_CHAT} AND input_key = ? AND ${MINE} AND ${GRANTED}`)
      .run(chatId, chatId, inputKey, askerOf(this.db, chatId), ...this.grantCuts());
  }

  /**
   * `always`: the card's Always allow — this kind and scope stop asking (only where the approval offersAlways).
   * `text`: an editable card's text as the user left it (only on a card with a draft, friends.md).
   */
  decide(id: number, decision: "approve" | "reject", opts: { always?: boolean; text?: string; details?: boolean } = {}): Approval {
    const row = this.db.query("SELECT * FROM approvals WHERE id = ?").get(id) as Row | null;
    if (!row) throw RpcError.notFound("Approval");
    if (row.status !== "pending") throw RpcError.conflict(`Approval #${id} is already ${row.status}`);
    const text = opts.text;
    if (text !== undefined && row.draft === null) throw RpcError.invalidParams(`Approval #${id} has no text to edit`);
    // An app's level changed in here calls refreshAlways: recheckWaiting waits (this card isn't decided yet).
    this.deciding++;
    let updated: Row;
    try {
      if (opts.always) {
        if (decision !== "approve" || !this.toApproval(row).offersAlways)
          throw RpcError.invalidParams("Only an approval that offers it can be allowed always");
        for (const a of asksOf(row)) {
          // A kind with its own levels (a connection's capability) keeps Always there: one source of truth.
          const own = this.levels.get(a.kind);
          if (own) own(a.scope);
          else
            this.db
              .query("INSERT OR IGNORE INTO always_allowed (kind, scope, created_at) VALUES (?, ?, ?)")
              .run(a.kind, a.scope, this.now());
        }
        this.alwaysChanged();
      }
      // "Always allow sending these details to any site": each detail is its own Always row.
      if (opts.details) {
        const details = this.toApproval(row).offersDetails;
        if (decision !== "approve" || !details) throw RpcError.invalidParams("Only an approval that offers it can save its details");
        for (const d of details)
          this.db
            .query("INSERT OR IGNORE INTO always_allowed (kind, scope, created_at) VALUES (?, ?, ?)")
            .run(DETAILS_KIND, normalizeDetail(d), this.now());
        this.alwaysChanged();
      }
      const status: ApprovalStatus = decision === "approve" ? "approved" : "rejected";
      updated = this.db
        .query("UPDATE approvals SET status = ?, decided_at = ?, draft = COALESCE(?, draft) WHERE id = ? RETURNING *")
        .get(status, this.now(), text ?? null, id) as Row;
    } finally {
      this.deciding--;
    }
    const approval = this.publish(updated);
    if (!approval.tool.startsWith("friend_")) this.onDecision?.(approval, this.waiters.has(id));
    if (opts.always || opts.details) this.recheckWaiting();
    return approval;
  }

  /**
   * Waiting cards that the rules allow now (owner 2026-12-21: "a card that would now be allowed must not sit waiting"):
   * every ask set to Always, every detail it offered saved, or `allows` (the current guard, at start) passing its call.
   * Each is approved as the person would, so a run still on it carries on and the card leaves their list. A card that
   * takes the passcode (paying, a command card) is answered only by `allows`, which passes a command the guard now runs
   * with no card at all; friends' cards never are.
   */
  recheckWaiting(allows?: (call: unknown) => boolean): Approval[] {
    // Not while a decision is being made (an app's level changing within it): decide checks again when it's done.
    if (this.deciding) return [];
    const rows = this.db
      .query("SELECT * FROM approvals WHERE status = 'pending' AND substr(tool, 1, 7) != 'friend_' ORDER BY id")
      .all() as Row[];
    const done: Approval[] = [];
    for (const r of rows) {
      const details = this.toApproval(r).offersDetails;
      const asks = asksOf(r);
      let call: unknown;
      try {
        call = JSON.parse(r.input_key);
      } catch {
        call = undefined;
      }
      // A card that offers details needs them saved too: its Always alone (the date of birth's) isn't enough.
      const covered = details
        ? this.detailsSaved(details) && (this.isAlways(asks) || asks.every((a) => a.kind === r.kind))
        : this.isAlways(asks);
      const allowed = (!r.critical && covered) || (!!allows && call !== undefined && allows(call));
      if (allowed) done.push(this.decide(r.id, "approve"));
    }
    return done;
  }

  /**
   * Answers withdrawn (approvals.withdraw), by device and answerId, with when: a decide carrying one, from that device,
   * is refused. Kept 10 minutes (ample for a late frame), at most 1000 per device, so one device withdrawing many
   * (a guest flooding) never drops another's. In memory: a restart drops what was on its way to the old process anyway.
   */
  /** Decisions under way (decide): recheckWaiting waits for them. */
  private deciding = 0;

  private withdrawn = new Map<string, Map<string, number>>();

  /** Withdraw a slow answer: from now on a decide carrying `answerId` from `deviceId` is refused. The approval as it stands. */
  withdraw(id: number, answerId: string, deviceId: string): Approval {
    const since = this.now() - WITHDRAWN_MS;
    for (const [device, answers] of this.withdrawn) {
      for (const [answer, at] of answers) {
        if (at >= since) break; // in the order withdrawn
        answers.delete(answer);
      }
      if (answers.size === 0) this.withdrawn.delete(device);
    }
    const mine = this.withdrawn.get(deviceId) ?? new Map<string, number>();
    this.withdrawn.set(deviceId, mine);
    mine.delete(answerId); // to the end: the order withdrawn
    mine.set(answerId, this.now());
    if (mine.size > 1000) mine.delete(mine.keys().next().value!);
    return this.get(id);
  }

  /** Throws if `deviceId` withdrew `answerId` (approvals.withdraw). */
  refuseWithdrawn(answerId: string | undefined, deviceId: string): void {
    if (answerId !== undefined && this.withdrawn.get(deviceId)?.has(answerId)) throw RpcError.conflict("That answer was withdrawn");
  }

  /** Kinds whose Always is set elsewhere (connections.ts: the connection's level), by kind: given the scope. */
  readonly levels = new Map<string, (scope: string) => void>();
  /**
   * Kinds whose Always choices live elsewhere and are listed here too (an app's tools at Allow, connectors.ts):
   * what's set, and Back to Ask for one.
   */
  readonly ownAlways = new Map<string, { list: () => Array<{ scope: string; createdAt: number }>; back: (scope: string) => void }>();

  /**
   * Chats whose turn has read input from outside (an email, a web page, an app's data, an attachment), with the
   * sites the person named in the turn's message. Until their next message, a link carrying data to another site,
   * and an app's change, ask first: what was read may be trying to send their information out or act for them.
   * shortcut: a deleted chat's entry stays until a restart (a few bytes); prune with the chat if that ever matters.
   */
  private turns = new Map<
    string,
    {
      untrusted: boolean;
      /** All it has from outside is the few words quoted in a question the server itself asked (proactive/questions.ts). */
      onlyQuestion?: boolean;
      named: string[];
      requestId?: string;
      seen?: Set<string>;
      wrote?: string[];
      own?: string[];
      given?: Set<string>;
      opened?: Set<string>;
      /** Sites a mail, an event or an app item named, its sender's too; and hosts the run's own web searches found. */
      pointedAt?: Set<string>;
      found?: Set<string>;
      draft?: HeldDraft | null;
      /** Addresses each connected app showed, for calls to that app. */
      byApp?: Map<string, Set<string>>;
      afterNotes?: boolean;
    }
  >();

  /**
   * Runs with nobody there to ask (a look, proactive/look.ts): what would need an approval is refused, never queued, and
   * a standing Always, given for what the person asks for, doesn't count.
   */
  private unasked = new Set<string>();

  neverAsk(runId: string): void {
    this.unasked.add(runId);
  }

  neverAsks(chatId: string): boolean {
    return this.unasked.has(chatId);
  }

  /** The person wrote: the turn starts clean, knowing the sites they named. */
  newTurn(chatId: string, named: string[] = [], requestId?: string): void {
    this.turns.set(chatId, { untrusted: false, named, requestId });
  }

  /** Keep the originating user's words separate from worker briefs and tool outputs. */
  inheritTurn(parent: string, worker: string): void {
    const turn = this.turns.get(parent);
    if (turn) this.turns.set(worker, { untrusted: turn.untrusted, named: [], requestId: turn.requestId, afterNotes: turn.afterNotes });
  }

  requestId(chatId: string): string | undefined {
    return this.turns.get(chatId)?.requestId;
  }

  readUntrusted(chatId: string, what?: "question"): void {
    const turn = this.turns.get(chatId);
    const onlyQuestion = what === "question" && (!turn?.untrusted || !!turn.onlyQuestion);
    this.turns.set(chatId, { named: [], ...turn, untrusted: true, onlyQuestion });
    kvSet(this.db, `outsideRead.${chatId}`, String(this.now()));
  }

  /** When the chat last read something from outside (0: never): its words stay in the chat's later turns. */
  outsideReadAt(chatId: string): number {
    return Number(kvGet(this.db, `outsideRead.${chatId}`) ?? 0);
  }

  /** A tool's result this turn: the links it shows may be opened without a card (seenLink). */
  sawLinks(chatId: string, text: string): void {
    const links = linksIn(text);
    if (!links.length) return;
    const turn = this.turns.get(chatId) ?? { untrusted: false, named: [] };
    turn.seen ??= new Set();
    for (const l of links) if (turn.seen.size < MAX_SEEN_LINKS) turn.seen.add(l);
    this.turns.set(chatId, turn);
  }

  /** What a run nobody follows wrote in its calls: a link of its own that a result repeats isn't one it was shown. */
  wrote(runId: string, input: unknown): void {
    const turn = this.turns.get(runId) ?? { untrusted: false, named: [] };
    const wrote = wordsIn(input);
    turn.wrote = [...(turn.wrote ?? []), ...wrote.map(flat)];
    // Links it made up, not ones it copied: a longer one built on them isn't shown either.
    const own = wrote.flatMap(linksIn).filter((l) => URL.canParse(l) && carriesAnything(new URL(l)) && !turn.seen?.has(new URL(l).href));
    turn.own = [...(turn.own ?? []), ...own.map(flat)];
    this.turns.set(runId, turn);
  }

  /**
   * sawLinks for such a run: whole addresses only (a page's own link belongs to its site, `base`), and none it wrote
   * itself, however the result spells it. `given`: not from a search or a page, so from the person's mail, calendar or
   * chats. `words`: the result may hold the assistant's own words of another run, or a model's answer; its links say where
   * a sign-in may come from, but aren't ones to open. `app`: an app's item (its tool's name), which names sites as a mail does.
   */
  wasShown(runId: string, text: string, from: { base?: string; given: boolean; words?: boolean; app?: string }): void {
    const turn = this.turns.get(runId) ?? { untrusted: false, named: [] };
    const seen = (turn.seen ??= new Set());
    const show = (l: string, href: string) => {
      if (wroteItself(turn, l)) return;
      if (from.app) theirs.add(href);
      else if (!from.words && seen.size < MAX_SEEN_LINKS) seen.add(href);
    };
    const theirs = new Set(from.app && turn.byApp?.get(appOf(from.app)));
    // An app answers in JSON or Markdown.
    if (from.app) text = text.replaceAll("\\/", "/").replaceAll("\\u0026", "&").replaceAll("`", " ");
    const base = from.base && URL.canParse(from.base) ? new URL(from.base) : undefined;
    if (base) (turn.opened ??= new Set()).add(base.href);
    // What a mail names, and what a page on such a site names in turn.
    const others = (from.given && (!from.words || !!from.app)) || (!!base && !!turn.pointedAt?.has(siteName(base.hostname)));
    for (const { site, url, address } of sitesIn(text)) {
      if (others) (turn.pointedAt ??= new Set()).add(site);
      if (address) continue;
      show(url.href, url.href);
    }
    for (const l of linksIn(text)) {
      if (!URL.canParse(l, from.base)) continue;
      const { href, hostname } = new URL(l, from.base);
      if (from.given) (turn.given ??= new Set()).add(hostname);
      show(l, href);
    }
    if (from.app) (turn.byApp ??= new Map()).set(appOf(from.app), theirs);
    this.turns.set(runId, turn);
  }

  /**
   * What such a run's own web search found: its results' addresses as the search gave them, never read out of its text.
   * One the query already holds isn't one to open.
   */
  searchFound(runId: string, query: string, urls: string[]): void {
    if (!this.neverAsks(runId)) return;
    this.wrote(runId, query);
    const turn = this.turns.get(runId)!;
    const seen = (turn.seen ??= new Set());
    for (const l of urls) {
      if (!URL.canParse(l)) continue;
      const u = new URL(l);
      if (u.protocol !== "https:" && u.protocol !== "http:") continue;
      (turn.found ??= new Set()).add(bareHost(u.hostname));
      if (!wroteItself(turn, l) && seen.size < MAX_SEEN_LINKS) seen.add(u.href);
    }
  }

  /** The addresses the person wrote themselves, in any chat, on this address's host. */
  private personWrote(u: URL): URL[] {
    const host = bareHost(u.hostname);
    const rows = this.db
      .query(
        `SELECT parts FROM messages WHERE author = 'user' AND hidden = 0 AND COALESCE(sender, '') = '' AND (parts LIKE ? OR parts LIKE ?)
         ORDER BY id DESC LIMIT 1000`,
      )
      .all(`%${host}%`, `%${domainToUnicode(host)}%`) as Array<{ parts: string }>;
    return rows
      .flatMap((r) =>
        (JSON.parse(r.parts) as Array<{ type: string; text?: string }>).flatMap((p) => (p.type === "text" ? sitesIn(p.text ?? "") : [])),
      )
      .flatMap((s) => (!s.address && bareHost(s.url.hostname) === host ? [s.url] : []));
  }

  /**
   * Whether a run nobody follows may open this address: one a result showed, one the person wrote, or the front page of
   * a site. Anything else it made up, and what it knows about the person must not end up in an address, however short.
   */
  mayOpen(runId: string, u: URL): boolean {
    if (this.seenLink(runId, u) || this.personWrote(u).some((w) => w.href === u.href)) return true;
    if (carriesAnything(u) || u.pathname !== "/") return false;
    const site = siteName(u.hostname);
    if (!u.port && (u.hostname === site || u.hostname === `www.${site}`)) return true;
    return [...(this.turns.get(runId)?.seen ?? [])].some((s) => new URL(s).host === u.host);
  }

  /**
   * Whether such a run may type, choose or press buttons on this host: one the person named, or one its own web search
   * found on a site no mail, event or app item named. Anywhere else someone may have sent it there, and it only reads.
   * The host, not the site: many sites give each customer a host of their own.
   */
  trusts(runId: string, host: string): boolean {
    if (!host) return false;
    const turn = this.turns.get(runId);
    if (turn?.found?.has(bareHost(host)) && !turn.pointedAt?.has(siteName(host))) return true;
    return this.personWrote(new URL(`http://${host}/`)).length > 0;
  }

  /**
   * Whether such a run may hand a connected app these words: every address in them is one it could open itself, or one
   * that app showed it (many look up a page by its address). An app that reads pages would take what an address carries there.
   */
  mayHand(runId: string, tool: string, input: unknown): boolean {
    const theirs = this.turns.get(runId)?.byApp?.get(appOf(tool));
    return wordsIn(input).every((text) =>
      [
        ...sitesIn(text).flatMap((s) => (s.address || s.bare ? [] : [s.url])),
        ...linksIn(text).flatMap((l) => (URL.canParse(l) ? [new URL(l)] : [])),
        ...[addressIn(text)].filter((u) => u !== undefined),
      ].every((u) => theirs?.has(u.href) || this.mayOpen(runId, u)),
    );
  }

  /** Holds the run's draft; null: its message has gone, so none is held any more. Says whether it's held. */
  holdDraft(runId: string, draft: HeldDraft | undefined | null): boolean {
    if (draft && this.turns.get(runId)?.draft === null) return false;
    this.turns.set(runId, { ...(this.turns.get(runId) ?? { untrusted: false, named: [] }), draft });
    return !!draft;
  }

  heldDraft(runId: string): HeldDraft | undefined {
    return this.turns.get(runId)?.draft ?? undefined;
  }

  /** Whether the person's own mail, calendar or chats linked to this site: opening it may sign the browser in. */
  givenLink(runId: string, u: URL): boolean {
    return !!this.turns.get(runId)?.given?.has(u.hostname);
  }

  /**
   * Whether a run nobody follows may say this to the person: every address in it is a page it opened itself, on a site it
   * trusts, and it names no site that a mail, event or app item named. In the assistant's own words, someone else's link
   * would look checked, and a warning with the address in it is still one tap from it.
   */
  mayPassOn(runId: string, text: string): boolean {
    const turn = this.turns.get(runId);
    // Spelled so that only what shows the message reads it as a link: entities, escapes, other schemes, bare targets.
    if (/&#?\w+;|\\[^\s\w]|[\u00ad\u200b-\u200f\u2060\ufeff。．｡]/i.test(text)) return false;
    if (/\b(?!https?:)[a-z][a-z0-9+.-]*:\/\/|(?<!:)\/\/|\]\((?!https?:\/\/\w)|\]:|<[^\s>]+@/i.test(text)) return false;
    // By name first: a private ending (".lan") is no site to sitesIn.
    const names = new Set(text.toLowerCase().match(/[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu));
    const others = turn?.pointedAt ?? new Set<string>();
    if ([...others].some((site) => [...names].some((n) => n === site || n.endsWith(`.${site}`)))) return false;
    return sitesIn(text).every(
      ({ url, bare, address }) => !address && (bare || (!!turn?.opened?.has(url.href) && this.trusts(runId, url.hostname))),
    );
  }

  /** A link shown in a result this turn (a page's own link): its data came from there, not from the person. */
  seenLink(chatId: string, u: URL): boolean {
    const seen = this.turns.get(chatId)?.seen;
    return !!seen && (this.neverAsks(chatId) ? seen.has(u.href) : sameLink(u, seen));
  }

  afterUntrusted(chatId: string): boolean {
    return !!this.turns.get(chatId)?.untrusted;
  }

  /**
   * The person's answer right after notes pasted from another AI (their yes to what was offered from them): a
   * schedule written now carries the notes' words, so its runs start as having read something from outside.
   */
  followsNotes(chatId: string): void {
    const turn = this.turns.get(chatId);
    if (turn) turn.afterNotes = true;
  }

  /** Written from outside words: this turn read them, or it's the person's answer right after pasted notes. */
  writesFromOutside(chatId: string): boolean {
    const turn = this.turns.get(chatId);
    return !!turn && (turn.untrusted || !!turn.afterNotes);
  }

  /** All this turn has from outside is the server's own question the person is answering. */
  answersQuestion(chatId: string): boolean {
    const turn = this.turns.get(chatId);
    return !!turn?.onlyQuestion && !turn.afterNotes;
  }

  /** A site data may go to without a card: one the person named this turn, or set to Always for sending data. */
  knownSite(chatId: string, host: string): boolean {
    return (
      (this.turns.get(chatId)?.named ?? []).some((n) => scopeCovers("upload", n, host)) ||
      (!this.neverAsks(chatId) && this.isAlways([{ kind: "upload", scope: host }]))
    );
  }

  /** A scheduled run's chat, or a worker of one: a scan the person set up. */
  scheduled(chatId: string): boolean {
    return this.scheduledRun(chatId) !== undefined;
  }

  /** The chat of the scheduled run this chat is, or is a worker of; undefined outside one. */
  scheduledRun(chatId: string): string | undefined {
    const row = this.db
      .query(
        "SELECT c.id id, c.schedule_id s, p.id pid, p.schedule_id ps FROM chats c LEFT JOIN chats p ON p.id = c.parent_chat_id WHERE c.id = ?",
      )
      .get(chatId) as { id: string; s: string | null; pid: string | null; ps: string | null } | null;
    return row?.s ? row.id : row?.ps ? row.pid! : undefined;
  }

  /** Whether the user set all of these asks to Always: they run without a card. */
  isAlways(asks: Array<{ kind: string; scope: string }>): boolean {
    if (!asks.length) return false;
    const rows = this.db.query("SELECT kind, scope FROM always_allowed").all() as Array<{ kind: string; scope: string }>;
    // Only kinds that may still be Always: a row saved before a kind lost its Always (restarts, crossings) is ignored.
    return asks.every((a) => canAlways(a.kind, a.scope) && rows.some((r) => r.kind === a.kind && scopeCovers(a.kind, r.scope, a.scope)));
  }

  /** Every one of these details is saved to go to any site. */
  detailsSaved(details: string[]): boolean {
    return details.length > 0 && this.isAlways(details.map((d) => ({ kind: DETAILS_KIND, scope: normalizeDetail(d) })));
  }

  /** The user's Always choices, newest first (Settings → Privacy & Security). */
  alwaysList(): AlwaysChoice[] {
    const rows = this.db.query("SELECT * FROM always_allowed ORDER BY created_at DESC").all() as Array<{
      kind: string;
      scope: string;
      created_at: number;
    }>;
    const own = [...this.ownAlways].flatMap(([kind, o]) => o.list().map((x) => ({ kind, scope: x.scope, created_at: x.createdAt })));
    return [...rows, ...own]
      .filter((r) => canAlways(r.kind, r.scope))
      .map((r) => ({
        kind: r.kind,
        scope: r.scope,
        label: describeKind(r.kind, r.scope),
        createdAt: r.created_at,
      }));
  }

  /**
   * "Back to Ask": the user takes an Always choice back. Only the user can (an RPC, never a tool). Approvals of
   * that kind given but not used yet go too: the next call asks.
   */
  backToAsk(kind: string, scope: string): void {
    const own = this.ownAlways.get(kind);
    if (own) {
      if (!own.list().some((x) => x.scope === scope)) throw RpcError.notFound("Always choice");
      own.back(scope); // its owner's change calls refreshAlways
    } else {
      const res = this.db.query("DELETE FROM always_allowed WHERE kind = ? AND scope = ?").run(kind, scope);
      if (!res.changes) throw RpcError.notFound("Always choice");
      this.alwaysChanged();
    }
    const granted = this.db.query("SELECT * FROM approvals WHERE status = 'approved'").all() as Row[];
    for (const r of granted.filter((r) => asksOf(r).some((a) => a.kind === kind && scopeCovers(kind, scope, a.scope))))
      // told_agent: the agent isn't sent an expiry note for a call it was already allowed.
      this.publish(
        this.db
          .query("UPDATE approvals SET status = 'expired', expired_reason = 'Back to Ask', told_agent = 1 WHERE id = ? RETURNING *")
          .get(r.id) as Row,
      );
  }

  /** The Always list changed elsewhere (an app tool's level): devices get it again. */
  refreshAlways(): void {
    this.alwaysChanged();
    this.recheckWaiting();
  }

  private alwaysChanged(): void {
    this.events.publish({ type: "always.changed", always: this.alwaysList() });
  }

  pendingForWorker(chatId: string): Approval | undefined {
    const row = this.db
      .query("SELECT * FROM approvals WHERE chat_id=? AND status='pending' AND substr(tool,1,7)!='friend_' ORDER BY id LIMIT 1")
      .get(chatId) as Row | null;
    return row ? this.toApproval(row) : undefined;
  }

  list(pendingOnly = false): Approval[] {
    const rows = this.db
      .query(`SELECT * FROM approvals ${pendingOnly ? "WHERE status = 'pending'" : ""} ORDER BY id DESC LIMIT 500`)
      .all() as Row[];
    return rows.map((r) => this.toApproval(r));
  }

  /** The card's data (Asks.data) and its text as decided, for whoever acts on it. */
  extras(id: number): { data: unknown; draft?: string } {
    const row = this.db.query("SELECT data, draft FROM approvals WHERE id = ?").get(id) as Pick<Row, "data" | "draft"> | null;
    if (!row) throw RpcError.notFound("Approval");
    return { data: row.data === null ? undefined : JSON.parse(row.data), ...(row.draft !== null ? { draft: row.draft } : {}) };
  }

  /** Marks a decided card used (its service carried it out), so nothing else acts on it. */
  markUsed(id: number): void {
    const row = this.db
      .query("UPDATE approvals SET status = 'used' WHERE id = ? AND status = 'approved' RETURNING *")
      .get(id) as Row | null;
    if (row) this.publish(row);
  }

  /** The arguments a KrewBot tool's card was queued with (mcp/approval.ts's input key), if it's one. */
  argsOf(id: number): Record<string, unknown> | undefined {
    const row = this.db.query("SELECT input_key FROM approvals WHERE id = ?").get(id) as { input_key: string } | null;
    try {
      const k = row && (JSON.parse(row.input_key) as { kind?: unknown; args?: unknown });
      return k && k.kind === "krewbot" && k.args && typeof k.args === "object" ? (k.args as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  get(id: number): Approval {
    const row = this.db.query("SELECT * FROM approvals WHERE id = ?").get(id) as Row | null;
    if (!row) throw RpcError.notFound("Approval");
    return this.toApproval(row);
  }

  /**
   * Notes for the agent about decisions it hasn't heard about yet (rejections and expiries) in this
   * chat. Each is returned once.
   */
  takeAgentNotes(chatId: string): string[] {
    const rows = this.db
      // Friends' cards aren't the agent's to hear about (friends/answer.ts acts on them).
      .query(
        `SELECT * FROM approvals WHERE ${OF_CHAT} AND status IN ('rejected','expired') AND told_agent = 0 AND substr(tool, 1, 7) != 'friend_' ORDER BY id`,
      )
      .all(chatId, chatId) as Row[];
    if (rows.length) {
      this.db.query(`UPDATE approvals SET told_agent = 1 WHERE id IN (${rows.map(() => "?").join(",")})`).run(...rows.map((r) => r.id));
    }
    return rows
      .map((row) => ({ ...row, action: this.forAgent(row.action) }))
      .map((r) =>
        r.status === "rejected"
          ? `#${r.id} (${r.action}) ${REJECTED}`
          : r.expired_reason === GRANT_LAPSED
            ? `#${r.id} (${r.action}) was approved, but it lapsed before your turn got to it. It wasn't done. If the task still needs it, do it again: that asks the user again.`
            : r.expired_reason?.endsWith(AFTER_APPROVED)
              ? `#${r.id} (${r.action}) was approved, but ${r.expired_reason.slice(0, -AFTER_APPROVED.length)} before it was done. It wasn't done. If the task still needs it, do it again (it needs a new approval).`
              : r.expired_reason
                ? `#${r.id} (${r.action}) expired before the user decided: ${r.expired_reason}. It wasn't done. If the task still needs it, do it again (it needs a new approval).`
                : `#${r.id} (${r.action}) expired without approval, which counts as a rejection. Don't retry it.`,
      );
  }

  /** A page handed to another chat takes its open approvals along: that chat acts on them (and its close expires them). */
  moveOpen(from: string, to: string, applies: (tool: string, inputKey: string) => boolean): Approval[] {
    const rows = (
      this.db.query("SELECT * FROM approvals WHERE chat_id = ? AND status IN ('pending', 'approved')").all(from) as Row[]
    ).filter((r) => applies(r.tool, r.input_key));
    const moved = rows.map((r) =>
      this.publish(this.db.query("UPDATE approvals SET chat_id = ? WHERE id = ? RETURNING *").get(to, r.id) as Row),
    );
    // Approved while the run still had the page: its chat wasn't told then (turn-runner approvalDecision). Now it can act.
    for (const a of moved) if (a.status === "approved") this.onDecision?.(a, false);
    return moved;
  }

  /**
   * Expires pending approvals that can no longer apply (`applies` looks at each one's tool and input
   * key), in one chat or all, e.g. those for a browser page that closed: the card says why, and so is
   * the agent.
   */
  expire(
    reason: string,
    applies: (tool: string, inputKey: string) => boolean,
    chatId?: string,
    /** Also approved ones not used yet: a page-bound grant whose page is gone can't be used any more. */
    unused = false,
  ): Approval[] {
    const which = unused ? "status IN ('pending', 'approved')" : "status = 'pending'";
    const pending = (
      chatId
        ? this.db.query(`SELECT * FROM approvals WHERE chat_id = ? AND ${which}`).all(chatId)
        : this.db.query(`SELECT * FROM approvals WHERE ${which}`).all()
    ) as Row[];
    const rows = pending.filter((r) => applies(r.tool, r.input_key));
    return rows.map((r) =>
      this.publish(
        this.db
          .query("UPDATE approvals SET status = 'expired', decided_at = ?, expired_reason = ? WHERE id = ? RETURNING *")
          .get(this.now(), r.status === "approved" ? `${reason}${AFTER_APPROVED}` : reason, r.id) as Row,
      ),
    );
  }

  /** Whether a pending approval in the chat matches (`applies` looks at its tool and input key, as in expire). */
  pendingWhere(chatId: string, applies: (tool: string, inputKey: string) => boolean): boolean {
    const rows = this.db.query("SELECT tool, input_key FROM approvals WHERE chat_id = ? AND status = 'pending'").all(chatId) as Row[];
    return rows.some((r) => applies(r.tool, r.input_key));
  }

  /** Retire pending requests and unused grants without prompting the parent to try again. */
  retireWorker(chatId: string, reason = "The worker stopped when KrewBot restarted"): string[] {
    const rows = this.db
      .query("SELECT id, action, status FROM approvals WHERE chat_id = ? AND status IN ('pending','approved','used')")
      .all(chatId) as Pick<Row, "id" | "action" | "status">[];
    for (const row of rows) if (row.status !== "used") this.drop(row.id, reason);
    return rows.filter((r) => r.status !== "pending").map((r) => `- #${r.id}: ${r.action}`);
  }

  /** An approval that can't apply any more (pending or approved): Expired, with why; the agent isn't told. */
  drop(id: number, reason: string): Approval {
    return this.publish(
      this.db
        .query(
          "UPDATE approvals SET status = 'expired', decided_at = coalesce(decided_at, ?), expired_reason = ?, told_agent = 1 WHERE id = ? RETURNING *",
        )
        .get(this.now(), reason, id) as Row,
    );
  }

  /**
   * The user tapped Try again on a card that expired because its page closed (owner, 2026-12-05): `start` asks the
   * agent to redo that step (a fresh page, a new approval); once it has, the card is marked, so it's offered once.
   * A `start` that throws leaves the card as it was.
   */
  retry(id: number, start: (a: Approval) => void): Approval {
    const a = this.get(id);
    if (!a.offersRetry)
      throw RpcError.conflict("Only a request that expired in the last day because its page closed can be tried again, once");
    start(a);
    return this.publish(this.db.query("UPDATE approvals SET retried_at = ? WHERE id = ? RETURNING *").get(this.now(), id) as Row);
  }

  /** The next reminder or expiry among waiting approvals (WakeClock). */
  nextDueAt(): number | undefined {
    let next: number | undefined;
    for (const r of this.db.query("SELECT * FROM approvals WHERE status = 'pending'").all() as Row[]) {
      const times = [r.expires_at];
      if (!r.reminded_4h) times.push(r.created_at + FOUR_HOURS_MS);
      if (!r.reminded_expiry_day) times.push(startOfLocalDay(r.expires_at));
      for (const t of times) if (next === undefined || t < next) next = t;
    }
    // Not when an approved one lapses: it can't be used past then anyway, and its card turns Expired at the next
    // tick (a hosted machine isn't woken for that).
    return next;
  }

  /**
   * Expire old approvals and send reminders (at 4 hours and on the expiry day). Call periodically. True when it
   * did something (expired one or sent a reminder).
   */
  tick(): boolean {
    let did = false;
    const now = this.now();
    const expired = this.db
      .query("UPDATE approvals SET status = 'expired', decided_at = ? WHERE status = 'pending' AND expires_at <= ? RETURNING *")
      .all(now, now) as Row[];
    for (const r of expired) this.publish(r);
    did ||= expired.length > 0;
    // Approved but not used in time: the card says so. The agent is told (takeAgentNotes) only of one its turn never
    // picked up: one a turn had and didn't use, it rightly skipped (done another way, or no longer needed).
    const [picked, unpicked] = this.grantCuts();
    const lapsed = this.db
      .query(
        `UPDATE approvals SET status = 'expired', expired_reason = ?, told_agent = (grant_from IS NOT NULL) WHERE status = 'approved' AND (grant_from <= ? OR (grant_from IS NULL AND decided_at <= ?)) AND ${NOT_FRIENDS} RETURNING *`,
      )
      .all(GRANT_LAPSED, picked, unpicked) as Row[];
    for (const r of lapsed) this.publish(r);
    did ||= lapsed.length > 0;

    const due4h = this.db
      .query("UPDATE approvals SET reminded_4h = 1 WHERE status = 'pending' AND reminded_4h = 0 AND created_at <= ? RETURNING *")
      .all(now - FOUR_HOURS_MS) as Row[];
    for (const r of due4h) this.events.publish({ type: "approval.reminder", approval: this.toApproval(r), reason: "four_hours" });
    did ||= due4h.length > 0;

    const pending = this.db.query("SELECT * FROM approvals WHERE status = 'pending' AND reminded_expiry_day = 0").all() as Row[];
    for (const r of pending) {
      if (startOfLocalDay(r.expires_at) <= now) {
        this.db.query("UPDATE approvals SET reminded_expiry_day = 1 WHERE id = ?").run(r.id);
        this.events.publish({ type: "approval.reminder", approval: this.toApproval(r), reason: "expiry_day" });
        did = true;
      }
    }
    return did;
  }

  private publish(row: Row): Approval {
    const approval = this.toApproval(row);
    this.events.publish({ type: "approval.upserted", approval });
    if (row.status !== "pending") for (const wake of this.waiters.get(row.id) ?? []) wake();
    return approval;
  }

  private waiters = new Map<number, Array<() => void>>();

  /** Whether a tool in this chat is waiting now for the person's decision on a card (waitFor). */
  awaited(chatId: string): boolean {
    const ids = [...this.waiters.keys()];
    if (!ids.length) return false;
    return !!this.db.query(`SELECT 1 FROM approvals WHERE chat_id = ? AND id IN (${ids.map(() => "?").join(",")})`).get(chatId, ...ids);
  }

  /** Approval `id` once it's decided or expired, or as it is after `ms` (a worker waits on its checkout). */
  async waitFor(id: number, ms: number): Promise<Approval> {
    if (this.get(id).status !== "pending") return this.get(id);
    let wake!: () => void;
    const woke = new Promise<void>((r) => (wake = r));
    this.waiters.set(id, [...(this.waiters.get(id) ?? []), wake]);
    const timer = setTimeout(wake, ms);
    await woke;
    clearTimeout(timer);
    const left = (this.waiters.get(id) ?? []).filter((w) => w !== wake);
    if (left.length) this.waiters.set(id, left);
    else this.waiters.delete(id);
    return this.get(id);
  }
}

/** An app's own tool: its scope is "<slug>/<tool>". */
export const isAppAction = (kind: string): boolean => kind === "app-action" || kind === "app-message";

function asksOf(r: Row): Array<{ kind: string; scope: string }> {
  if (r.asks) return JSON.parse(r.asks) as Array<{ kind: string; scope: string }>;
  return r.kind ? [{ kind: r.kind, scope: r.scope ?? "" }] : [];
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function toApproval(r: Row): Approval {
  const a: Approval = {
    id: r.id,
    chatId: r.chat_id,
    tool: r.tool,
    action: r.action,
    status: r.status,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
  };
  if (r.decided_at) a.decidedAt = r.decided_at;
  if (r.critical) a.critical = true;
  if (r.kind) {
    a.kind = r.kind;
    a.scope = r.scope ?? "";
  }
  const asks = asksOf(r);
  if (asks.length) a.kindLabel = asks.map((x) => describeKind(x.kind, x.scope)).join(", and ");
  // Always is offered for Ask kinds whose scope is known (kinds.ts canAlways).
  if (!r.critical && asks.length && asks.every((x) => canAlways(x.kind, x.scope))) {
    a.offersAlways = true;
    const warning = asks.map((x) => alwaysWarning(x.kind, x.scope)).find(Boolean);
    if (warning) a.alwaysWarning = warning;
    // A vault secret's Always says what it covers (security audit 2026-12-03): any command naming the host.
    // With another ask on the same card (an upload, #35) the label names both, as the Always covers both.
    // Deleting in one of the user's folders: an Always for that folder (security review 2026-12-06).
    if (asks.length === 1 && asks[0]!.kind === "delete-user-files") a.alwaysLabel = `Always allow deleting in ${asks[0]!.scope}`;
    // Sending data to a site: an Always for that site, named.
    if (asks.every((x) => x.kind === "upload")) a.alwaysLabel = `Always allow ${asks.map((x) => x.scope).join(" and ")}`;
    // A sensitive detail's Always names it and where it goes: "Always allow sending your passport number to evisa.example.org".
    // On a form, the date of birth's covers every site (owner 2026-12-21): "Always share my date of birth".
    if (asks.every((x) => x.kind === "sensitive-send" && x.scope.endsWith(ANY_SITE)))
      a.alwaysLabel = `Always share my ${asks.map((x) => x.scope.slice(0, -ANY_SITE.length)).join(" and ")}`;
    else if (asks.some((x) => x.kind === "sensitive-send"))
      a.alwaysLabel = asks.every((x) => x.kind === "sensitive-send")
        ? `Always allow ${asks.map((x) => describeKind(x.kind, x.scope).replace(/^Send /, "sending ")).join(", and ")}`
        : `Always allow: ${asks.map((x) => describeKind(x.kind, x.scope)).join("; ")}`;
    // "Always decline invites in me@icloud.com": the answer and the account it covers.
    if (asks.length === 1 && asks[0]!.kind === "calendar-reply")
      a.alwaysLabel = `Always ${describeKind("calendar-reply", asks[0]!.scope).replace(/^./, (c) => c.toLowerCase())}`;
    if (asks.some((x) => x.kind === "vault-send"))
      a.alwaysLabel = `Always ${asks.map((x) => describeKind(x.kind, x.scope).replace(/^./, (c) => c.toLowerCase())).join(", and ")}`;
  }
  // The way through the sandbox (a command, or one file): its card can also turn full access on (approvals.decide).
  if (r.tool === OUTSIDE_SANDBOX_TOOL || r.tool === USE_FILE_TOOL) a.offersFullAccess = true;
  if (r.expired_reason) a.expiredReason = r.expired_reason;
  if (r.status === "expired" && r.expired_reason?.startsWith(PAGE_CLOSED) && !r.retried_at) a.offersRetry = true;
  if (r.draft !== null && r.draft !== undefined) a.draft = r.draft;
  if (r.kind === "purchase" && r.data) {
    const says = (JSON.parse(r.data) as { says?: unknown }).says;
    if (typeof says === "string") a.says = says;
  }
  // A form of the user's details: the card can let them go to any site. Not on an Ask-only card.
  if (!r.critical && r.kind === "browser-act" && r.data) {
    const details = (JSON.parse(r.data) as { details?: unknown }).details;
    if (Array.isArray(details) && details.length && details.every((d) => typeof d === "string")) {
      a.offersDetails = details as string[];
      // Beside "Always send these details to any site", the site's own Always says it's for this site.
      if (a.offersAlways && !a.alwaysLabel && r.scope) a.alwaysLabel = `Always allow on ${r.scope}`;
    }
  }
  return a;
}
