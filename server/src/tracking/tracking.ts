import { noticeLabel } from "../checkin/notices.ts";
import { amounts, facts } from "../checkin/told.ts";
import type { ChatStore } from "../chats/chat-store.ts";
import { RpcError } from "../core/errors.ts";
import type { EventHub } from "../core/events.ts";
import { newId } from "../core/ids.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import { addDays } from "../memory/facts.ts";
import { ErrorCodes } from "../protocol/methods.ts";
import type { AccountNotice, TrackingItem, TrackingTidy } from "../protocol/models.ts";

/** Closed items are kept this long (for history and source dedupe), then removed. */
const CLOSED_RETENTION_MS = 30 * 86_400_000;
/** Old: added this long ago, its date this long past, and never put off or kept since. */
const OLD_DAYS = 14;
/** Fewer old ones than this aren't worth a question. */
const TIDY_FROM = 3;
const TIDY_EVERY_DAYS = 7;
/** kv: the day the person last answered the tidy question; the items from before who added them was kept are asked about once. */
const TIDIED = "tracking.tidied";
const TIDIED_FIRST = "tracking.tidiedFirst";

interface Row {
  id: string;
  title: string;
  status: string;
  state: TrackingItem["state"];
  urgent: number;
  due_date: string | null;
  snoozed_until: number | null;
  source_ref: string | null;
  source_url: string | null;
  source_label: string | null;
  wiki_page: string | null;
  chat_id: string;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  agent_told: number;
  /** The last day it's urgent, also once that has passed; null: never marked, or from before this was kept. */
  urgent_day: string | null;
  kind: "notices" | null;
  added_by: "person" | "assistant" | null;
  kept: number;
}

interface NoticeRow {
  id: string;
  item_id: string;
  source: string;
  what: AccountNotice["what"];
  service: string | null;
  sender: string | null;
  at: number;
  answer: AccountNotice["answer"] | null;
}

/** A mail about one of the person's accounts, as the server checked it (checkin/notices.ts). */
export interface NewNotice extends Pick<AccountNotice, "what" | "service" | "sender"> {
  source: string;
  /** "" when a mailbox couldn't be asked. */
  mailId: string;
  at?: number;
  /** To be said at once. */
  serious: boolean;
}

/** Who changes an item: the turn, and whether the person started it. No one: the server or the person's own tap. */
export interface From {
  turnId?: string;
  owner?: boolean;
}

export interface TrackInput {
  title: string;
  status: string;
  urgent?: boolean;
  dueDate?: string | null;
  sourceRef?: string;
  sourceUrl?: string;
  sourceLabel?: string;
  wikiPage?: string | null;
}

export type TrackChange = Partial<Omit<TrackInput, "sourceRef" | "sourceUrl" | "sourceLabel">> & { state?: TrackingItem["state"] };

/** Hears about urgent items (the server alerts on them), with the turn that marked it, when known. */
export type UrgentListener = (item: TrackingItem, turnId?: string) => void;

/**
 * Tracking (design §11): the short, curated list of open loops. The agent manages it through MCP tools;
 * the user ticks items done, snoozes or dismisses them. What the user did is told to the agent at the
 * start of its next turn in the item's chat, so it doesn't re-add or chase closed items.
 */
export class Tracking {
  private urgentListeners = new Set<UrgentListener>();
  /** A check-in going over a failed one's window: its own calls don't add back what the person closed (holdRepeats). */
  private held: { turnId: string; since: number } | undefined;
  /** The items a turn was shown, in the order of their numbers. */
  private numbered: { turnId: string; ids: string[] } | undefined;
  /** Whether a source had something new in the check-in that's running; undefined when that can't be told. */
  private day = "";
  private news: { turnId: string; of: (ref: string | undefined) => boolean | undefined } | undefined;

  constructor(
    private readonly db: Db,
    private readonly events: EventHub,
    private readonly chats: ChatStore,
    private readonly now: () => number = Date.now,
    /** The person's day (YYYY-MM-DD) at a moment. */
    private readonly dayAt: (ms: number) => string = (ms) => new Date(ms).toLocaleDateString("en-CA"),
  ) {}

  onUrgent(l: UrgentListener): () => void {
    this.urgentListeners.add(l);
    return () => this.urgentListeners.delete(l);
  }

  /**
   * Urgent holds through the day it's needed: the day it was marked, its due date, or the day it's snoozed to, whichever
   * is last. After that the mark goes and the item stays (Overdue).
   */
  private settle(): void {
    const today = this.dayAt(this.now());
    // Older apps sort the account notices by a date that's always today's.
    if (this.day !== today) {
      const before = this.day;
      this.day = today;
      if (before) for (const r of this.openNotices()) this.publish(r.id);
    }
    for (const r of this.db.query("SELECT * FROM tracking_items WHERE urgent = 1 AND state = 'open'").all() as Row[]) {
      const last = lastOf(r.urgent_day ?? lastOf(this.dayAt(r.updated_at), r.due_date), r.snoozed_until && this.dayAt(r.snoozed_until));
      if (last >= today) continue;
      this.db.query("UPDATE tracking_items SET urgent = 0, urgent_day = ? WHERE id = ?").run(last, r.id);
      this.publish(r.id);
    }
  }

  /** Until the returned function is called, turn `turnId` (a check-in) makes an item urgent again only for something new. */
  newsFor(turnId: string, of: (ref: string | undefined) => boolean | undefined): () => void {
    this.news = { turnId, of };
    return () => void (this.news = undefined);
  }

  /** Whether a change brings something new: the person asked for it, its source had news, or it names another amount. */
  private isNew(cur: Row, change: TrackChange, from?: From): boolean {
    if (!from || from.owner) return true;
    const news = this.news?.turnId === from.turnId ? this.news?.of(cur.source_ref ?? undefined) : undefined;
    if (news !== undefined) return news;
    const known = facts(`${cur.title} ${cur.status}`);
    // A time of day alone may be the run's own: "due today, 09:00".
    return [...facts(`${change.title ?? ""} ${change.status ?? ""}`)].some((f) => !known.has(f) && !f.includes(":"));
  }

  /** Open items plus those closed in the last day (so a tick can be undone). */
  list(): TrackingItem[] {
    this.settle();
    const since = this.now() - 86_400_000;
    const rows = this.db
      .query(
        "SELECT * FROM tracking_items WHERE state = 'open' OR closed_at >= ? ORDER BY state = 'open' DESC, due_date IS NULL, due_date, created_at",
      )
      .all(since) as Row[];
    return rows.map((r) => this.shown(r));
  }

  /** Closed in the last 30 days, the newest first: each can be brought back. */
  closed(): TrackingItem[] {
    const rows = this.db.query("SELECT * FROM tracking_items WHERE state != 'open' ORDER BY closed_at DESC").all() as Row[];
    return rows.map((r) => this.shown(r));
  }

  get(id: string): TrackingItem {
    return this.item(this.row(id));
  }

  /** The open item with this source, if any (Feed refuses posts for tracked sources). */
  openBySource(sourceRef: string): TrackingItem | undefined {
    const r = this.db.query("SELECT * FROM tracking_items WHERE source_ref = ? AND state = 'open'").get(sourceRef) as Row | null;
    return r ? this.item(r) : undefined;
  }

  /**
   * Until the returned function is called, for calls from turn `turnId` only (a check-in going over the window of one that
   * failed): an urgent item the person has closed since `since` isn't added back for the same source; the
   * closed one is returned. That check-in doesn't alert again for what the failed one already reported and the person
   * dealt with. Everyone else's calls, the person's own included, are unaffected.
   */
  holdRepeats(turnId: string, since: number): () => void {
    this.held = { turnId, since };
    return () => void (this.held = undefined);
  }

  /**
   * Until the returned function is called, turn `turnId` sees and names items as T1, T2, …: a model that writes an id by
   * hand gets a long one wrong. Only a number it was shown stands for an item; nothing is guessed.
   */
  numberFor(turnId: string): () => void {
    this.numbered = { turnId, ids: [] };
    return () => void (this.numbered = undefined);
  }

  /** An item's id as this turn sees it. */
  shownId(id: string, turnId?: string): string {
    const n = this.numbered;
    if (!n || n.turnId !== turnId) return id;
    if (!n.ids.includes(id)) n.ids.push(id);
    return `T${n.ids.indexOf(id) + 1}`;
  }

  /** The item's id behind what this turn wrote (its own id stays as it is). */
  meantId(shown: string, turnId?: string): string {
    const n = this.numbered;
    const m = n && n.turnId === turnId ? /^T([1-9]\d{0,3})$/i.exec(shown) : null;
    return (m && n!.ids[Number(m[1]) - 1]) ?? shown;
  }

  /** Adds an item, or updates the open item with the same source. */
  track(chatId: string, input: TrackInput, from?: From): { item: TrackingItem; created: boolean } {
    validateDue(input.dueDate);
    const existing = input.sourceRef ? this.openBySource(input.sourceRef) : undefined;
    const addedBy = !from || from.owner ? "person" : "assistant";
    if (existing) {
      // Asked for by the person too: theirs from now on.
      if (addedBy === "person") this.db.query("UPDATE tracking_items SET added_by = 'person' WHERE id = ?").run(existing.id);
      return { item: this.update(existing.id, input, from), created: false };
    }
    const held = this.held;
    if (input.sourceRef && held && from?.turnId === held.turnId) {
      const handled = this.db
        .query(
          "SELECT * FROM tracking_items WHERE source_ref = ? AND state != 'open' AND urgent = 1 AND closed_at >= ? ORDER BY closed_at DESC",
        )
        .get(input.sourceRef, held.since) as Row | null;
      if (handled) return { item: this.item(handled), created: false };
    }
    const id = newId();
    const now = this.now();
    this.db
      .query(
        `INSERT INTO tracking_items (id, title, status, urgent, urgent_day, due_date, source_ref, source_url, source_label, wiki_page, chat_id, created_at, updated_at, added_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title,
        input.status,
        input.urgent ? 1 : 0,
        input.urgent ? lastOf(this.dayAt(now), input.dueDate) : null,
        input.dueDate ?? null,
        input.sourceRef ?? null,
        input.sourceUrl ?? null,
        input.sourceLabel ?? null,
        input.wikiPage ?? null,
        chatId,
        now,
        now,
        addedBy,
      );
    const item = this.publish(id);
    if (item.urgent) for (const l of this.urgentListeners) l(item, from?.turnId);
    return { item, created: true };
  }

  /**
   * The agent's changes. Closing an item here doesn't create a note back to the agent. On its own, with nothing new, it
   * doesn't keep an item urgent: one whose day has passed isn't marked again, and one that's due isn't put off by a day.
   */
  update(id: string, change: TrackChange, from?: From): TrackingItem {
    this.settle();
    const cur = this.row(id);
    // Whether those were theirs is the person's to say; the words are the server's.
    if (cur.kind === "notices" && from) {
      if (!from.owner || change.state === undefined || change.state === "open") return this.item(cur);
      return this.userClose(id, "done");
    }
    validateDue(change.dueDate);
    const today = this.dayAt(this.now());
    const isNew = this.isNew(cur, change, from);
    const due = change.dueDate === undefined ? cur.due_date : change.dueDate;
    const putOff = !isNew && !!due && !!cur.due_date && cur.due_date <= today && due > cur.due_date && due <= addDays(today, 1);
    const dueDate = putOff ? cur.due_date : due;
    const state = change.state ?? cur.state;
    const wasUrgent = cur.urgent === 1;
    const over = !wasUrgent && !!cur.urgent_day && cur.urgent_day < today;
    const urgent = (change.urgent ?? wasUrgent) && !(over && !isNew && !(dueDate && dueDate >= today));
    // While it's urgent, only a new date or something new moves the day it ends.
    const urgentDay =
      urgent && (!wasUrgent || (isNew && change.dueDate !== undefined)) ? lastOf(today, dueDate) : urgent || over ? cur.urgent_day : null;
    this.db
      .query(
        `UPDATE tracking_items SET title = ?, status = ?, urgent = ?, urgent_day = ?, due_date = ?, wiki_page = ?, state = ?, closed_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        change.title ?? cur.title,
        change.status ?? cur.status,
        urgent ? 1 : 0,
        urgentDay,
        dueDate,
        change.wikiPage === undefined ? cur.wiki_page : change.wikiPage,
        state,
        state === "open" ? null : (cur.closed_at ?? this.now()),
        this.now(),
        id,
      );
    const item = this.publish(id);
    if (item.urgent && !wasUrgent && item.state === "open") for (const l of this.urgentListeners) l(item, from?.turnId);
    return item;
  }

  // ---- the user's actions (Tracking screen) ----

  /** "Was this you?", for one of them. The last answer closes the question; "no" leaves what to do as an urgent item. */
  answerNotice(id: string, noticeId: string, mine: boolean): TrackingItem {
    const cur = this.row(id);
    const n = this.notices(id).find((x) => x.id === noticeId);
    if (!n) throw new RpcError(ErrorCodes.NotFound, "No such notice");
    if (n.answer) return this.item(cur);
    this.db.query("UPDATE account_notices SET answer = ?, untold = 0 WHERE id = ?").run(mine ? "mine" : "not_mine", noticeId);
    if (!mine) {
      const account = n.service ? `your ${n.service} account` : n.sender ? `your account at ${n.sender.split("@")[1]}` : "your account";
      this.track(
        cur.chat_id,
        {
          title: `Secure ${account}`,
          status: `Not you: ${n.label.toLowerCase()}, ${dayName(this.dayAt(n.at))}. Open it yourself, not through the mail. Change the password and sign out other devices.`,
          urgent: true,
          dueDate: this.dayAt(this.now()),
        },
        { turnId: TAPPED, owner: true },
      );
    }
    if (this.notices(id).every((x) => x.answer)) return this.userClose(id, "done");
    return this.describeNotices(id);
  }

  /** Adds a mail to the open question, or opens one; false when it's there already, answered or not. */
  addNotice(chatId: string, n: NewNotice): boolean {
    const now = this.now();
    const same = n.mailId
      ? this.db.query("SELECT 1 FROM account_notices WHERE mail_id = ? AND what = ?").get(n.mailId, n.what)
      : this.db.query("SELECT 1 FROM account_notices WHERE source = ? AND what = ? AND at > ?").get(n.source, n.what, now - 3 * 86_400_000);
    if (same) return false;
    let id = this.openNotices()[0]?.id;
    if (!id) {
      id = newId();
      this.db
        .query(
          "INSERT INTO tracking_items (id, title, status, kind, added_by, chat_id, created_at, updated_at) VALUES (?, '', '', 'notices', 'assistant', ?, ?, ?)",
        )
        .run(id, chatId, now, now);
    }
    this.db
      .query(
        "INSERT INTO account_notices (id, item_id, source, mail_id, what, service, sender, at, untold) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(newId(), id, n.source, n.mailId, n.what, n.service ?? null, n.sender ?? null, n.at ?? now, n.serious ? 1 : 0);
    // Put off before this came: what's serious is back at once.
    if (n.serious) this.db.query("UPDATE tracking_items SET snoozed_until = NULL WHERE id = ?").run(id);
    this.describeNotices(id);
    return true;
  }

  /** Serious ones the person hasn't been told of and hasn't answered. */
  untoldNotices(): { item: TrackingItem; notices: AccountNotice[] } | undefined {
    const item = this.openNotices()[0];
    if (!item) return undefined;
    const ids = new Set(
      (this.db.query("SELECT id FROM account_notices WHERE item_id = ? AND untold = 1").all(item.id) as Array<{ id: string }>).map(
        (r) => r.id,
      ),
    );
    const notices = this.notices(item.id).filter((n) => ids.has(n.id));
    return notices.length ? { item: this.item(item), notices } : undefined;
  }

  noticesTold(ids: string[]): void {
    for (const id of ids) this.db.query("UPDATE account_notices SET untold = 0 WHERE id = ?").run(id);
  }

  private openNotices(): Row[] {
    return this.db.query("SELECT * FROM tracking_items WHERE kind = 'notices' AND state = 'open'").all() as Row[];
  }

  private notices(id: string): AccountNotice[] {
    const rows = this.db.query("SELECT * FROM account_notices WHERE item_id = ? ORDER BY at DESC, id DESC").all(id) as NoticeRow[];
    return rows.map((r) => ({
      id: r.id,
      what: r.what,
      label: noticeLabel(r.what),
      at: r.at,
      ...(r.service ? { service: r.service } : {}),
      ...(r.sender ? { sender: r.sender } : {}),
      ...(r.answer ? { answer: r.answer } : {}),
    }));
  }

  /** The question's title and line, for the lists and for apps that don't know this kind: by what's still open. */
  private describeNotices(id: string): TrackingItem {
    const open = this.notices(id).filter((n) => !n.answer);
    const parts = open.slice(0, 3).map((n) => n.label + (n.service ? ` (${n.service})` : ""));
    if (open.length > 3) parts.push(`${open.length - 3} more`);
    const days = [...new Set(open.map((n) => dayName(this.dayAt(n.at))).reverse())];
    const when = days.length > 1 ? `${days[0]} to ${days.at(-1)}` : days[0];
    this.db
      .query("UPDATE tracking_items SET title = ?, status = ?, updated_at = ? WHERE id = ?")
      .run(
        open.length > 1 ? `Were these you? ${open.length} account notices` : "Was this you? An account notice",
        `${parts.join(", ")}. ${when}. Done means: ${open.length > 1 ? "all of them were" : "it was"} you.`,
        this.now(),
        id,
      );
    return this.publish(id);
  }

  /**
   * The old things nobody did anything about, to ask about in one go: once a week those the assistant added itself, and a
   * single time those from before it was kept who added what. Never a bill, something due ahead, the account notices, or
   * what the person added. Asking closes nothing.
   */
  tidy(): TrackingTidy | undefined {
    const today = this.dayAt(this.now());
    const before = addDays(today, -OLD_DAYS);
    const old = (
      this.db.query("SELECT * FROM tracking_items WHERE state = 'open' AND kind IS NULL AND kept = 0 ORDER BY created_at").all() as Row[]
    )
      .filter((r) => lastOf(lastOf(this.dayAt(r.created_at), r.due_date), r.snoozed_until && this.dayAt(r.snoozed_until)) <= before)
      .filter((r) => !amounts(`${r.title} ${r.status}`).size);
    const ids = (by: Row["added_by"]) => old.filter((r) => r.added_by === by).map((r) => r.id);
    const first = ids(null);
    if (first.length >= TIDY_FROM && !kvGet(this.db, TIDIED_FIRST)) return { kind: "first", itemIds: first };
    const last = kvGet(this.db, TIDIED);
    const weekly = ids("assistant");
    if (weekly.length < TIDY_FROM || (last && addDays(last, TIDY_EVERY_DAYS) > today)) return undefined;
    return { kind: "weekly", itemIds: weekly };
  }

  /** The person's answer: these are closed, the others stay and aren't asked about again. */
  answerTidy(kind: TrackingTidy["kind"], close: string[]): TrackingItem[] {
    const asked = this.tidy();
    if (asked?.kind !== kind) throw new RpcError(ErrorCodes.InvalidParams, "That question isn't open any more.");
    const shut = asked.itemIds.filter((id) => close.includes(id)).map((id) => this.userClose(id, "dismissed"));
    for (const id of asked.itemIds) if (!close.includes(id)) this.db.query("UPDATE tracking_items SET kept = 1 WHERE id = ?").run(id);
    if (kind === "first") kvSet(this.db, TIDIED_FIRST, "1");
    kvSet(this.db, TIDIED, this.dayAt(this.now()));
    return shut;
  }

  setDone(id: string, done: boolean): TrackingItem {
    return this.userClose(id, done ? "done" : "open");
  }

  dismiss(id: string): TrackingItem {
    return this.userClose(id, "dismissed");
  }

  snooze(id: string, until: number): TrackingItem {
    this.row(id);
    this.db.query("UPDATE tracking_items SET snoozed_until = ?, updated_at = ? WHERE id = ?").run(until, this.now(), id);
    return this.publish(id);
  }

  private userClose(id: string, state: TrackingItem["state"]): TrackingItem {
    const cur = this.row(id);
    if (cur.state === state) return this.item(cur);
    if (state === "open" && cur.kind === "notices" && this.openNotices().length)
      throw new RpcError(ErrorCodes.InvalidParams, "There's a newer question about your accounts already.");
    if (state === "open" && cur.source_ref && this.openBySource(cur.source_ref))
      throw new RpcError(ErrorCodes.InvalidParams, "This item is already being tracked again.");
    this.db
      .query("UPDATE tracking_items SET state = ?, closed_at = ?, updated_at = ?, agent_told = 0 WHERE id = ?")
      .run(state, state === "open" ? null : this.now(), this.now(), id);
    // Closed: the rest were theirs. Brought back: those are open again.
    if (cur.kind === "notices") {
      if (state === "open") this.db.query("UPDATE account_notices SET answer = NULL WHERE item_id = ? AND answer = 'mine'").run(id);
      else this.db.query("UPDATE account_notices SET answer = 'mine', untold = 0 WHERE item_id = ? AND answer IS NULL").run(id);
      if (state === "open") return this.describeNotices(id);
    }
    return this.publish(id);
  }

  /** What the user did to items from this chat since the agent last heard; marks them told. */
  takeAgentNotes(chatId: string): string[] {
    const rows = this.db.query("SELECT * FROM tracking_items WHERE chat_id = ? AND agent_told = 0").all(chatId) as Row[];
    if (!rows.length) return [];
    this.db.query("UPDATE tracking_items SET agent_told = 1 WHERE chat_id = ? AND agent_told = 0").run(chatId);
    return rows.map((r) => {
      const what = r.state === "done" ? "marked done" : r.state === "dismissed" ? "dismissed (don't re-add it)" : "reopened";
      return `The user ${what} To-do item "${r.title}" [${r.id}].`;
    });
  }

  /** Title and status search for the user's search box. */
  search(q: string, limit = 20): TrackingItem[] {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const rows = this.db.query("SELECT * FROM tracking_items ORDER BY state = 'open' DESC, updated_at DESC").all() as Row[];
    return rows
      .map((r) => this.item(r))
      .filter((i) => words.every((w) => `${i.title} ${i.status}`.toLowerCase().includes(w)))
      .slice(0, limit);
  }

  /** Removes items closed more than 30 days ago. */
  prune(): void {
    this.settle();
    const old = this.db
      .query("SELECT id FROM tracking_items WHERE state != 'open' AND closed_at < ?")
      .all(this.now() - CLOSED_RETENTION_MS) as Array<{ id: string }>;
    for (const { id } of old) {
      this.db.query("DELETE FROM tracking_items WHERE id = ?").run(id);
      // Kept longer than the mails are looked at (30 days), so an answered one isn't asked about again.
      this.db.query("DELETE FROM account_notices WHERE item_id = ? AND at < ?").run(id, this.now() - 2 * CLOSED_RETENTION_MS);
      this.events.publish({ type: "tracking.deleted", itemId: id });
    }
  }

  /** Items for the agent: open ones (snoozed ones say so). */
  openItems(): TrackingItem[] {
    this.settle();
    return (this.db.query("SELECT * FROM tracking_items WHERE state = 'open' ORDER BY created_at").all() as Row[]).map((r) => this.item(r));
  }

  chatOf(id: string): string {
    const chatId = this.row(id).chat_id;
    return this.chats.exists(chatId) ? chatId : this.chats.mainChatId();
  }

  private publish(id: string): TrackingItem {
    const row = this.row(id);
    this.events.publish({ type: "tracking.upserted", item: this.shown(row) });
    return this.item(row);
  }

  private item(r: Row): TrackingItem {
    return { ...toItem(r), ...(r.kind ? { kind: r.kind, notices: this.notices(r.id) } : {}) };
  }

  /** As the apps get it: one that doesn't know the account notices sorts by date, and would put them last. */
  private shown(r: Row): TrackingItem {
    return { ...this.item(r), ...(r.kind && r.state === "open" ? { dueDate: this.dayAt(this.now()) } : {}) };
  }

  private row(id: string): Row {
    const r = this.db.query("SELECT * FROM tracking_items WHERE id = ?").get(id) as Row | null;
    if (!r) throw new RpcError(ErrorCodes.NotFound, "No such To-do item");
    return r;
  }
}

/** The turn of an item the person's own tap made: they needn't be alerted to it. */
export const TAPPED = "tapped";

/** "Dec 14". */
const dayName = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** The later of two days. */
const lastOf = (a: string, b: string | null | undefined | 0) => (b && b > a ? b : a);

function validateDue(due: string | null | undefined) {
  if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due))
    throw new RpcError(ErrorCodes.InvalidParams, `Due date must look like 2026-11-14, got "${due}"`);
}

function toItem(r: Row): TrackingItem {
  return {
    id: r.id,
    title: r.title,
    status: r.status,
    state: r.state,
    urgent: r.urgent === 1,
    ...(r.due_date ? { dueDate: r.due_date } : {}),
    ...(r.snoozed_until ? { snoozedUntil: r.snoozed_until } : {}),
    ...(r.source_ref ? { sourceRef: r.source_ref } : {}),
    ...(r.source_url ? { sourceUrl: r.source_url } : {}),
    ...(r.source_label ? { sourceLabel: r.source_label } : {}),
    ...(r.wiki_page ? { wikiPage: r.wiki_page } : {}),
    ...(r.added_by ? { addedBy: r.added_by } : {}),
    chatId: r.chat_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(r.closed_at ? { closedAt: r.closed_at } : {}),
  };
}
