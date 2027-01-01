import { canonicalToolName } from "../turns/tool-display.ts";
import type { Db } from "../db/database.ts";
import type { EventHub } from "../core/events.ts";
import { newId } from "../core/ids.ts";
import { RpcError } from "../core/errors.ts";
import type { Author, Chat, Message, Part, ChatSearchHit, Worker } from "../protocol/models.ts";
import { couldNot, resultSaid } from "../schedules/run-lines.ts";

interface ChatRow {
  id: string;
  kind: "main" | "side";
  title: string;
  created_at: number;
  last_activity_at: number;
  archived: number;
  read_up_to: string | null;
  parent_chat_id: string | null;
  task_id: string | null;
  schedule_id: string | null;
  ended_at: number | null;
  waiting: number;
  /** A scheduled run that came late: when it was due, and how many more of its times passed before it. */
  due_at: number | null;
  missed: number | null;
}

/** How long an ended worker stays listed. */
const WORKERS_SHOWN_MS = 24 * 3600_000;

interface MessageRow {
  id: string;
  chat_id: string;
  author: Author;
  created_at: number;
  /** "taken": a hidden message a running turn took (markTaken). */
  status: Message["status"] | "taken";
  parts: string;
  error: string | null;
  client_msg_id?: string | null;
  idea_id?: string | null;
}

export const MAIN_CHAT_TITLE = "Main";
/** A stopped reply's note (on the message's `error`, with status complete). */
export const STOPPED = "Stopped";
/** The reply to a person's message a restart left unanswered and didn't resume (TurnRunner.resumeQueued). */
export const RESTARTED_NOTE = "KrewBot restarted before answering this. Send it again.";

/**
 * Engine-neutral chat storage (design §5, §6): chats, messages with parts, unread state, full-text
 * index and checkpoints. Every change is published on the event hub.
 */
/**
 * Whose Mac a chat's Mac tools run on (security #15): the account of the device whose message started its turn, a
 * worker's as it was made; "" is the owner's (and any chat no one wrote in: background work).
 */
export function askerOf(db: Db, chatId: string): string {
  for (let id: string | null = chatId, n = 0; id && n < 20; n++) {
    const r = db.query("SELECT parent_chat_id, asker FROM chats WHERE id = ?").get(id) as {
      parent_chat_id: string | null;
      asker: string | null;
    } | null;
    if (!r) break;
    if (r.asker !== null) return r.asker;
    id = r.parent_chat_id;
  }
  return "";
}

/** How a batch of only followed conversations' replies ends: its answer is held back unless it tells. */
export const FOLLOWS_END = '\nTell the user what matters, in one reply, or say only "Nothing to tell."';

export class ChatStore {
  /** Chats with a turn running; owned by the turn runner, reported in Chat.busy. */
  readonly busy = new Set<string>();
  /**
   * Replies being streamed, the very objects the turn runner appends to. Their text runs ahead of the
   * database (written at most every 750 ms), so messages.list returns these: the part.delta events that
   * follow then continue them exactly.
   */
  private readonly streaming = new Map<string, Message>();

  constructor(
    private readonly db: Db,
    private readonly events: EventHub,
    /** When things happen (AppOptions.clock); the real time unless a test moves it. */
    private readonly now: () => number = Date.now,
  ) {}

  // ---- chats ----

  ensureMainChat(): Chat {
    const row = this.db.query("SELECT * FROM chats WHERE kind = 'main'").get() as ChatRow | null;
    if (row) return this.toChat(row);
    const now = this.now();
    const id = newId();
    this.db
      .query("INSERT INTO chats (id, kind, title, created_at, last_activity_at) VALUES (?, 'main', ?, ?, ?)")
      .run(id, MAIN_CHAT_TITLE, now, now);
    return this.publishChat(id);
  }

  mainChatId(): string {
    return this.ensureMainChat().id;
  }

  list(includeArchived = false): Chat[] {
    const rows = this.db
      .query(
        `SELECT * FROM chats WHERE parent_chat_id IS NULL ${includeArchived ? "" : "AND archived = 0"} ORDER BY kind = 'main' DESC, last_activity_at DESC`,
      )
      .all() as ChatRow[];
    return rows.map((r) => this.toChat(r));
  }

  exists(chatId: string): boolean {
    return this.db.query("SELECT 1 FROM chats WHERE id = ?").get(chatId) !== null;
  }

  get(chatId: string): Chat {
    return this.toChat(this.row(chatId));
  }

  create(title?: string): Chat {
    const now = this.now();
    const id = newId();
    this.db
      .query("INSERT INTO chats (id, kind, title, created_at, last_activity_at) VALUES (?, 'side', ?, ?, ?)")
      .run(id, title?.trim() || "New chat", now, now);
    return this.publishChat(id);
  }

  // ---- workers: chats with a parent ----

  createWorker(
    parentChatId: string,
    title: string,
    opts: { taskId?: string; scheduleId?: string; waiting?: boolean; asker?: string; dueAt?: number; missed?: number } = {},
  ): Worker {
    this.assertOpen(parentChatId);
    const now = this.now();
    const id = newId();
    this.db
      .query(
        "INSERT INTO chats (id, kind, title, created_at, last_activity_at, parent_chat_id, task_id, schedule_id, waiting, asker, due_at, missed) VALUES (?, 'side', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        title.trim() || "Working on your request",
        now,
        now,
        parentChatId,
        opts.taskId ?? null,
        opts.scheduleId ?? null,
        opts.waiting ? 1 : 0,
        // A scheduled run uses the Mac of whoever made the task; any other worker, the person's whose turn started it,
        // or its chat's asker's (security #15).
        opts.scheduleId ? this.creatorOf(opts.scheduleId) : (opts.asker ?? this.askerOf(parentChatId)),
        opts.dueAt ?? null,
        opts.missed || null,
      );
    return this.publishWorker(id);
  }

  // Interactive waits last for one server session. The original card stays in the worker transcript.
  private readonly questions = new Map<string, NonNullable<Worker["question"]>>();

  pauseWorker(id: string, question: NonNullable<Worker["question"]>): void {
    this.db.query("UPDATE chats SET task_id = NULL WHERE id = ?").run(id);
    this.waitingForBrowser.delete(id);
    this.questions.set(id, question);
    this.publishWorker(id);
  }

  queueContinuation(id: string): void {
    this.questions.delete(id);
    this.waitingForBrowser.delete(id);
    this.db.query("UPDATE chats SET waiting = 1, task_id = NULL WHERE id = ?").run(id);
    this.publishWorker(id);
  }

  /** A waiting worker gets its slot: queue time counts toward its lifetime. */
  startWaiting(id: string): Worker {
    this.db.query("UPDATE chats SET waiting = 0 WHERE id = ?").run(id);
    return this.publishWorker(id);
  }

  /** Workers waiting for a free slot, oldest first. */
  waitingWorkers(): Worker[] {
    const rows = this.db
      .query("SELECT * FROM chats WHERE parent_chat_id IS NOT NULL AND waiting = 1 ORDER BY created_at")
      .all() as ChatRow[];
    return rows.map((r) => this.toWorker(r));
  }

  /** Preserve the transcript and mark the worker stopped even if it never got a slot. */
  endStopped(id: string): void {
    const m = this.addMessage(id, "agent", [], "complete");
    this.updateMessage({ ...m, error: STOPPED });
    this.endWorker(id);
  }

  endWorker(id: string): Worker {
    this.markEnded(id);
    return this.publishEnd(id);
  }

  private markEnded(id: string) {
    return this.db.query("UPDATE chats SET ended_at = ?, waiting = 0 WHERE id = ? AND ended_at IS NULL").run(this.now(), id).changes;
  }

  private publishEnd(id: string) {
    this.waitingForBrowser.delete(id);
    this.questions.delete(id);
    return this.publishWorker(id);
  }

  /** Observers of the worker ending can already find its answer. */
  finishWithReport(id: string, describe: (worker: Worker) => string) {
    const saved = this.db.transaction(() => {
      if (!this.markEnded(id)) return;
      const worker = this.worker(id);
      const asker = this.askerOf(id);
      const message = this.addHiddenMessage(worker.chatId, "system", [{ type: "text", text: describe(worker) }], asker);
      return { message, asker };
    })();
    if (saved) this.publishEnd(id);
    return saved;
  }

  worker(id: string): Worker {
    const row = this.row(id);
    if (!row.parent_chat_id) throw RpcError.notFound("Worker");
    return this.toWorker(row);
  }

  /** A worker's brief: its chat's first message. */
  briefOf(workerId: string): string {
    const row = this.db.query("SELECT parts FROM messages WHERE chat_id = ? ORDER BY id LIMIT 1").get(workerId) as { parts: string } | null;
    return ((row ? JSON.parse(row.parts) : []) as Part[]).map((p) => (p.type === "text" ? p.text : "")).join("\n");
  }

  taskOf(workerId: string): string | undefined {
    return this.row(workerId).task_id ?? undefined;
  }

  /** First reply to the brief or to a particular continuation. A later handback can have a reply of its own. */
  workerRun(workerId: string, after = ""): Message | undefined {
    const row = this.db
      .query("SELECT * FROM messages WHERE chat_id = ? AND author = 'agent' AND hidden = 0 AND id > ? ORDER BY id LIMIT 1")
      .get(workerId, after) as MessageRow | null;
    return row ? toMessage(row) : undefined;
  }

  /** A chat's worker by its engine task id. */
  workerOfTask(chatId: string, taskId: string): string | undefined {
    const r = this.db.query("SELECT id FROM chats WHERE parent_chat_id = ? AND task_id = ?").get(chatId, taskId) as { id: string } | null;
    return r?.id;
  }

  /**
   * Whose Mac this chat's Mac tools run on (security #15): the account of the device whose message started its
   * turn, a worker's as it was made; "" is the owner's (and any chat no one wrote in: background work).
   */
  /** The owner's latest message in a chat of theirs, or the latest before one of them; undefined in a worker's or a task's, whose messages are the assistant's. */
  lastSaid(chatId: string, before?: string): { id: string; text: string } | undefined {
    const r = this.db
      .query(
        `SELECT m.id, m.parts FROM messages m JOIN chats c ON c.id = m.chat_id WHERE m.chat_id = ?1 AND m.author = 'user' AND m.hidden = 0
         AND c.parent_chat_id IS NULL AND c.schedule_id IS NULL AND (?2 IS NULL OR m.id < ?2) ORDER BY m.id DESC LIMIT 1`,
      )
      .get(chatId, before ?? null) as { id: string; parts: string } | null;
    if (!r || this.personOf(r.id) !== "") return undefined;
    return { id: r.id, text: (JSON.parse(r.parts) as Part[]).map((p) => (p.type === "text" ? p.text : "")).join("\n") };
  }

  /** The last thing the assistant wrote in the chat before this message. */
  replyBefore(chatId: string, messageId: string): string {
    const r = this.db
      .query("SELECT parts FROM messages WHERE chat_id = ? AND id < ? AND author = 'agent' AND hidden = 0 ORDER BY id DESC LIMIT 1")
      .get(chatId, messageId) as { parts: string } | null;
    return r ? (JSON.parse(r.parts) as Part[]).map((p) => (p.type === "text" ? p.text : "")).join("\n") : "";
  }

  askerOf(chatId: string): string {
    return askerOf(this.db, chatId);
  }

  /**
   * Whose a card or KrewBot's note is (security #15): the person whose turn, worker or schedule made it ("" the
   * owner's); one from before that was kept, the chat's asker's now.
   */
  personOf(messageId: string): string {
    const r = this.db.query("SELECT chat_id, sender FROM messages WHERE id = ?").get(messageId) as {
      chat_id: string;
      sender: string | null;
    } | null;
    if (!r) throw RpcError.notFound("Message");
    return r.sender ?? this.askerOf(r.chat_id);
  }

  setAsker(chatId: string, asker: string): void {
    this.db.query("UPDATE chats SET asker = ? WHERE id = ?").run(asker, chatId);
  }

  /** The schedule a worker chat is a run of, if it is one. */
  scheduleOf(chatId: string): string | undefined {
    return (
      (this.db.query("SELECT schedule_id FROM chats WHERE id = ?").get(chatId) as { schedule_id: string | null } | null)?.schedule_id ??
      undefined
    );
  }

  creatorOf(scheduleId: string): string {
    return (
      (this.db.query("SELECT creator FROM schedules WHERE id = ?").get(scheduleId) as { creator: string | null } | null)?.creator ?? ""
    );
  }

  /** A stopped worker keeps its transcript but can no longer ask new questions. */
  canAsk(chatId: string): boolean {
    return !!this.db.query("SELECT 1 FROM chats WHERE id = ? AND ended_at IS NULL").get(chatId);
  }

  /** A finished worker can still own a tab for the user, or be busy again after a handback. */
  usingWorkerSlot(chatId: string): boolean {
    const row = this.row(chatId);
    return !!row.parent_chat_id && (row.ended_at === null || this.busy.has(chatId));
  }

  parentOf(chatId: string): string | undefined {
    return this.row(chatId).parent_chat_id ?? undefined;
  }

  /** Filter before choosing a conversation. A worker retains its own asker across parent turns. */
  activeWorkerChat(asker: string): string | undefined {
    const row = this.db
      .query(
        "SELECT parent_chat_id FROM chats WHERE parent_chat_id IS NOT NULL AND ended_at IS NULL AND asker = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(asker) as { parent_chat_id: string } | null;
    return row?.parent_chat_id;
  }

  /** Running workers, then those that ended in the last day; newest first. */
  workers(): Worker[] {
    const rows = this.db
      .query(
        `SELECT * FROM chats WHERE parent_chat_id IS NOT NULL AND (ended_at IS NULL OR ended_at > ?)
         ORDER BY ended_at IS NULL DESC, created_at DESC`,
      )
      .all(this.now() - WORKERS_SHOWN_MS) as ChatRow[];
    return rows.map((r) => this.toWorker(r));
  }

  /** Whether one of the chat's workers is running (started, not ended). */
  hasRunningWorker(chatId: string): boolean {
    return !!this.db.query("SELECT 1 FROM chats WHERE parent_chat_id = ? AND ended_at IS NULL AND waiting = 0 LIMIT 1").get(chatId);
  }

  /** Workers whose run started and has no end (after a restart: cut off). Not those waiting for a slot. */
  unendedWorkers(): Worker[] {
    const rows = this.db
      .query("SELECT * FROM chats WHERE parent_chat_id IS NOT NULL AND ended_at IS NULL AND waiting = 0")
      .all() as ChatRow[];
    return rows.map((r) => this.toWorker(r));
  }

  rename(chatId: string, title: string): Chat {
    this.row(chatId);
    this.db.query("UPDATE chats SET title = ? WHERE id = ?").run(title.trim(), chatId);
    return this.publishChat(chatId);
  }

  setArchived(chatId: string, archived: boolean): Chat {
    if (this.row(chatId).kind === "main") throw RpcError.forbidden("The main chat can't be archived");
    this.db.query("UPDATE chats SET archived = ? WHERE id = ?").run(archived ? 1 : 0, chatId);
    return this.publishChat(chatId);
  }

  private readonly closing = new Set<string>();

  isClosing(chatId: string): boolean {
    return this.closing.has(chatId);
  }

  workerIds(chatId: string): string[] {
    return (this.db.query("SELECT id FROM chats WHERE parent_chat_id = ?").all(chatId) as Array<{ id: string }>).map((r) => r.id);
  }

  assertOpen(chatId: string): void {
    const row = this.row(chatId);
    if (this.closing.has(chatId) || (row.parent_chat_id && this.closing.has(row.parent_chat_id)))
      throw RpcError.conflict("This chat is being deleted.");
  }

  private deletable(chatId: string): ChatRow {
    const row = this.row(chatId);
    if (row.kind === "main") throw RpcError.forbidden("The main chat can't be deleted");
    return row;
  }

  /** Reserve the chat before stopping turns or waiting for the shared engine to drain. */
  async deleteAfter(chatId: string, stop: () => Promise<void>): Promise<string[]> {
    this.assertOpen(chatId);
    this.deletable(chatId);
    this.closing.add(chatId);
    try {
      await stop();
      return this.delete(chatId);
    } finally {
      this.closing.delete(chatId);
    }
  }

  /** Deletes the chat with its workers' chats; the ids of all of them. */
  delete(chatId: string): string[] {
    const row = this.deletable(chatId);
    // Its workers' chats go with it (the rows by ON DELETE CASCADE).
    const workers = this.workerIds(chatId);
    this.db.transaction(() => {
      for (const id of [chatId, ...workers]) {
        this.db.query("DELETE FROM messages_fts WHERE chat_id = ?").run(id);
        this.db.query("DELETE FROM kv WHERE key = ?").run(`outsideRead.${id}`);
      }
      this.db.query("DELETE FROM chats WHERE id = ?").run(chatId);
    })();
    for (const id of [chatId, ...workers]) this.questions.delete(id);
    for (const workerId of workers) this.events.publish({ type: "worker.deleted", workerId });
    if (row.parent_chat_id) this.events.publish({ type: "worker.deleted", workerId: chatId });
    else this.events.publish({ type: "chat.deleted", chatId });
    return [chatId, ...workers];
  }

  markRead(chatId: string, through?: string): Chat {
    const row = this.row(chatId);
    // Older clients omit the boundary. Never advance past a reply still streaming.
    const last = this.db
      .query(
        `SELECT id FROM messages WHERE chat_id = ? AND hidden = 0 AND status != 'streaming'
      AND (? IS NULL OR id = ?) AND NOT EXISTS (SELECT 1 FROM messages pending WHERE pending.chat_id = messages.chat_id
      AND pending.hidden = 0 AND pending.status = 'streaming' AND pending.id < messages.id)
      ORDER BY id DESC LIMIT 1`,
      )
      .get(chatId, through ?? null, through ?? null) as { id: string } | null;
    if (!last || (row.read_up_to && row.read_up_to >= last.id)) return this.toChat(row);
    this.db.query("UPDATE chats SET read_up_to = ? WHERE id = ?").run(last.id, chatId);
    return this.publishChat(chatId);
  }

  /**
   * What the chat shows while the local model works on a summary of it (OpenCode's compaction): "summarizing" from the
   * start of its reading to the end of its answer, so the wait has a reason. A queue or a restart still says so.
   */
  static shownWait(stage: Chat["modelWait"], summarizing: boolean): Chat["modelWait"] {
    return summarizing && stage !== "queued" && stage !== "recovering" ? "summarizing" : stage;
  }

  private modelWait = new Map<string, NonNullable<Chat["modelWait"]>>();
  setModelWait(chatId: string, stage: Chat["modelWait"]): void {
    if (!this.busy.has(chatId) || this.modelWait.get(chatId) === stage || !this.exists(chatId)) return;
    if (stage) this.modelWait.set(chatId, stage);
    else this.modelWait.delete(chatId);
    this.publishChat(chatId);
  }

  setBusy(chatId: string, busy: boolean): void {
    if (busy) this.busy.add(chatId);
    else {
      this.busy.delete(chatId);
      this.modelWait.delete(chatId);
    }
    if (this.exists(chatId)) this.publishChat(chatId); // a turn ends after its chat was deleted
  }

  engineSession(chatId: string, engine: string): string | undefined {
    return (
      this.db.query("SELECT session_id FROM chat_engine_sessions WHERE chat_id = ? AND engine = ?").get(chatId, engine) as {
        session_id: string;
      } | null
    )?.session_id;
  }

  setEngineSession(chatId: string, engine: string, sessionId: string): void {
    this.db
      .query(
        `INSERT INTO chat_engine_sessions (chat_id, engine, session_id, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(chat_id, engine) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`,
      )
      .run(chatId, engine, sessionId, this.now());
  }

  // ---- messages ----

  /** The user message an app already sent with this ID of its own, if any. */
  findByClientId(chatId: string, clientMsgId: string): Message | undefined {
    const r = this.db.query("SELECT id FROM messages WHERE chat_id = ? AND client_msg_id = ?").get(chatId, clientMsgId) as {
      id: string;
    } | null;
    return r ? this.getMessage(r.id) : undefined;
  }

  /** `sender`: a person's message's sending account (Account.macAccount; "" the owner's). */
  addMessage(
    chatId: string,
    author: Author,
    parts: Part[],
    status: Message["status"] = "complete",
    clientMsgId?: string,
    sender?: string,
    /** A user message sent by an idea's Let's do it (ideas.md). */
    ideaId?: string,
    ideaBrief?: string,
  ): Message {
    this.row(chatId);
    const id = newId();
    const now = this.now();
    this.db
      .query(
        "INSERT INTO messages (id, chat_id, author, created_at, status, parts, client_msg_id, sender, idea_id, idea_brief) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        chatId,
        author,
        now,
        status,
        JSON.stringify(parts),
        clientMsgId ?? null,
        // A card is the person's whose turn posted it (personOf): acting on it is for them.
        sender ?? (author === "system" && parts.some((p) => p.type === "card") ? this.askerOf(chatId) : null),
        ideaId ?? null,
        ideaBrief ?? null,
      );
    this.db.query("UPDATE chats SET last_activity_at = ? WHERE id = ?").run(now, chatId);
    // The sender has obviously read their own message.
    if (author === "user") this.db.query("UPDATE chats SET read_up_to = ? WHERE id = ?").run(id, chatId);
    this.reindex(id, chatId, parts);
    const message = this.getMessage(id);
    if (status === "streaming") this.streaming.set(id, message);
    this.events.publish({ type: "message.upserted", message });
    this.publishChat(chatId);
    return message;
  }

  queueReport(workerId: string, chatId: string, asker: string, title: string, note: string, untrusted: boolean) {
    this.db
      .query("INSERT INTO scheduled_reports (worker_id, chat_id, asker, title, note, untrusted) VALUES (?, ?, ?, ?, ?, ?)")
      .run(workerId, chatId, asker, title, note, Number(untrusted));
  }

  pendingReports() {
    return this.db.query("SELECT DISTINCT chat_id AS chatId, asker FROM scheduled_reports").all() as { chatId: string; asker: string }[];
  }

  /** Move one person's batch into the ordinary resumable chat queue in one transaction. */
  takeReports(chatId: string, asker: string, removed: boolean) {
    return this.db.transaction(() => {
      const rows = this.db
        .query("SELECT worker_id, title, note, untrusted FROM scheduled_reports WHERE chat_id = ? AND asker = ? ORDER BY rowid")
        .all(chatId, asker) as { worker_id: string; title: string; note: string; untrusted: number }[];
      if (!rows.length) return;
      this.db.query("DELETE FROM scheduled_reports WHERE chat_id = ? AND asker = ?").run(chatId, asker);
      if (removed) return;
      // Only replies in followed conversations: the answer shows only if it has something to tell.
      const follows = rows.every((r) => r.worker_id.startsWith("follow:"));
      const text = rows.map((r) => r.note).join("\n\n") + (follows ? FOLLOWS_END : "\nTell the user what matters, in one reply.");
      const message = this.addHiddenMessage(chatId, "system", [{ type: "text", text }], asker);
      return { message, titles: rows.map((r) => r.title), untrusted: rows.some((r) => r.untrusted), follows };
    })();
  }

  /**
   * A message only the agent reads (e.g. "#N approved, do it now"): stored with the chat's history but
   * never listed, searched, counted as unread or sent to the apps.
   */
  addHiddenMessage(chatId: string, author: Author, parts: Part[], sender?: string): Message {
    this.row(chatId);
    const id = newId();
    this.db
      .query(
        "INSERT INTO messages (id, chat_id, author, created_at, status, parts, hidden, sender) VALUES (?, ?, ?, ?, 'complete', ?, 1, ?)",
      )
      .run(id, chatId, author, this.now(), JSON.stringify(parts), sender ?? null);
    return this.getMessage(id);
  }

  /**
   * A reply held back until it's clear it has something to tell (a followed conversation's wake): stored
   * hidden, never resumed as a queued note, shown by reveal().
   */
  addHeldReply(chatId: string): Message {
    this.row(chatId);
    const id = newId();
    this.db
      .query(
        "INSERT INTO messages (id, chat_id, author, created_at, status, parts, hidden) VALUES (?, ?, 'agent', ?, 'streaming', '[]', 1)",
      )
      .run(id, chatId, Date.now());
    return this.getMessage(id);
  }

  /** A held reply that has something to tell: shown in the chat, as any reply (searchable, the chat moves up). */
  reveal(message: Message): void {
    this.db.query("UPDATE messages SET hidden = 0 WHERE id = ?").run(message.id);
    this.db.query("UPDATE chats SET last_activity_at = ? WHERE id = ?").run(Date.now(), message.chatId);
    this.reindex(message.id, message.chatId, message.parts);
    this.events.publish({ type: "message.upserted", message: structuredClone(message) });
    this.publishChat(message.chatId);
  }

  /** Removes a hidden message (one saved again after a reply, so a restart still resumes it). */
  deleteHiddenMessage(id: string): boolean {
    return this.db.query("DELETE FROM messages WHERE id = ? AND hidden = 1").run(id).changes > 0;
  }

  /** A hidden message a running turn took: kept in the chat's history (seeds), but a restart doesn't resume it. */
  markTaken(id: string): void {
    this.db.query("UPDATE messages SET status = 'taken' WHERE id = ? AND hidden = 1").run(id);
  }

  /** Reject an unsent row without making a private note searchable or broadcasting it. */
  rejectQueued(message: Message): void {
    const error = "Not sent because the sender could not be verified.";
    const row = this.db.query("UPDATE messages SET status = 'error', error = ? WHERE id = ? RETURNING hidden").get(error, message.id) as {
      hidden: number;
    } | null;
    if (row && !row.hidden) this.events.publish({ type: "message.upserted", message: { ...message, status: "error", error } });
  }

  /** A reply the agent started on its own while messages waited, from `first` on: it isn't their answer. */
  setWaiting(replyId: string, first: string): void {
    this.db.query("UPDATE messages SET waiting_id = ? WHERE id = ?").run(first, replyId);
  }

  /** Persist the message's current parts and publish it. Used for streaming updates and completion. */
  /** `held`: a reply held back (addHeldReply): neither published nor searchable until revealed. */
  updateMessage(message: Message, opts: { publish?: boolean; held?: boolean } = {}): void {
    this.db
      .query("UPDATE messages SET parts = ?, status = ?, error = ? WHERE id = ?")
      .run(JSON.stringify(message.parts), message.status, message.error ?? null, message.id);
    if (message.status === "streaming") this.streaming.set(message.id, message);
    else {
      this.streaming.delete(message.id);
      if (!opts.held) this.reindex(message.id, message.chatId, message.parts);
      this.events.collapseMessage(message.id);
    }
    if (opts.publish !== false && !opts.held) this.events.publish({ type: "message.upserted", message: structuredClone(message) });
  }

  /** This chat's cards of these kinds that aren't done yet. */
  openCardsIn(chatId: string, kinds: string[]) {
    return this.cardsIn(chatId, kinds, { open: true });
  }

  cardsIn(
    chatId: string,
    kinds: string[],
    opts: { open?: boolean } = {},
  ): Array<{ message: Message; card: Extract<Message["parts"][number], { type: "card" }> }> {
    const rows = this.db
      .query(
        "SELECT * FROM messages WHERE chat_id = ? AND author = 'system' AND hidden = 0 AND parts LIKE '%\"type\":\"card\"%' ORDER BY id",
      )
      .all(chatId) as MessageRow[];
    return rows.flatMap((row) => {
      const message = toMessage(row);
      const card = message.parts.find((p) => p.type === "card" && kinds.includes(p.card) && (!opts.open || !p.done));
      return card?.type === "card" ? [{ message, card }] : [];
    });
  }

  /** Cards of this kind that aren't done yet, in agent-facing system messages. */
  /** Whether somebody has written in the chat since this message. */
  wroteAfter(chatId: string, messageId: string): boolean {
    return !!this.db.query("SELECT 1 FROM messages WHERE chat_id = ? AND author = 'user' AND id > ? LIMIT 1").get(chatId, messageId);
  }

  openCards(kind: string): Array<{ message: Message; card: Extract<Message["parts"][number], { type: "card" }> }> {
    const rows = this.db
      .query("SELECT * FROM messages WHERE author = 'system' AND hidden = 0 AND parts LIKE ? ORDER BY id")
      .all(`%"card":"${kind}"%`) as MessageRow[];
    return rows.flatMap((row) => {
      const message = toMessage(row);
      const card = message.parts.find((p) => p.type === "card" && p.card === kind && !p.done);
      return card?.type === "card" ? [{ message, card }] : [];
    });
  }

  findMessage(id: string): Message | undefined {
    const row = this.db.query("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow | null;
    return row ? toMessage(row) : undefined;
  }

  /** The chat's replies after a message, oldest first. */
  repliesAfter(message: Message): Message[] {
    const rows = this.db
      .query("SELECT * FROM messages WHERE chat_id = ? AND author = 'agent' AND hidden = 0 AND id > ? ORDER BY id")
      .all(message.chatId, message.id) as MessageRow[];
    return rows.map(toMessage);
  }

  /** The person wrote in the chat after this message. */
  wroteSince(message: Message): boolean {
    return !!this.db
      .query("SELECT 1 FROM messages WHERE chat_id = ? AND author = 'user' AND id > ? LIMIT 1")
      .get(message.chatId, message.id);
  }

  /** Something after this message was answered, or the chat started fresh since. */
  movedOn(message: Message): boolean {
    const later = this.db
      .query("SELECT * FROM messages WHERE chat_id = ? AND hidden = 0 AND id > ?")
      .all(message.chatId, message.id) as MessageRow[];
    return later
      .map(toMessage)
      .some(
        (m) =>
          (m.author === "agent" && m.status === "complete" && !m.error) ||
          m.parts.some((p) => p.type === "card" && p.card === "started_fresh"),
      );
  }

  /** A device has read the chat up to this message. */
  readThrough(message: Message): boolean {
    return (this.row(message.chatId).read_up_to ?? "") >= message.id;
  }

  /** A reply that was cut off or failed, written again from the start, in its place and unread. */
  streamAgain(reply: Message): Message {
    const { error: _, ...rest } = reply;
    const message: Message = { ...rest, parts: [], status: "streaming" };
    this.db
      .query(
        "UPDATE chats SET read_up_to = (SELECT MAX(id) FROM messages WHERE chat_id = ?1 AND id < ?2) WHERE id = ?1 AND read_up_to >= ?2",
      )
      .run(reply.chatId, reply.id);
    this.updateMessage(message);
    this.publishChat(reply.chatId);
    return message;
  }

  getMessage(id: string): Message {
    const row = this.db.query("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow | null;
    if (!row) throw RpcError.notFound("Message");
    return toMessage(row);
  }

  listMessages(chatId: string, opts: { before?: string; limit?: number } = {}): { messages: Message[]; hasMore: boolean } {
    this.row(chatId);
    const limit = opts.limit ?? 50;
    const rows = this.db
      .query(`SELECT * FROM messages WHERE chat_id = ? AND hidden = 0 ${opts.before ? "AND id < ?" : ""} ORDER BY id DESC LIMIT ?`)
      .all(...(opts.before ? [chatId, opts.before, limit + 1] : [chatId, limit + 1])) as MessageRow[];
    const hasMore = rows.length > limit;
    const messages = rows
      .slice(0, limit)
      .reverse()
      .map((row) => {
        const live = this.streaming.get(row.id);
        return live ? structuredClone(live) : toMessage(row);
      });
    return { messages, hasMore };
  }

  /** Messages around a given message, for the agent's "read around a match" tool. */
  around(messageId: string, before: number, after: number): { chat: Chat; messages: Message[] } {
    const m = this.getMessage(messageId);
    const older = this.db
      .query("SELECT * FROM messages WHERE chat_id = ? AND hidden = 0 AND id < ? ORDER BY id DESC LIMIT ?")
      .all(m.chatId, m.id, before) as MessageRow[];
    const newer = this.db
      .query("SELECT * FROM messages WHERE chat_id = ? AND hidden = 0 AND id > ? ORDER BY id ASC LIMIT ?")
      .all(m.chatId, m.id, after) as MessageRow[];
    return { chat: this.get(m.chatId), messages: [...older.reverse().map(toMessage), m, ...newer.map(toMessage)] };
  }

  /** Recover from a crash: anything still marked streaming is finished as an error. */
  failInterruptedMessages(): void {
    // A held reply (a followed conversation's wake) was never shown: it goes, and its wake is resumed like any note.
    this.db.query("DELETE FROM messages WHERE status = 'streaming' AND hidden = 1 AND author = 'agent'").run();
    const rows = this.db.query("SELECT * FROM messages WHERE status = 'streaming'").all() as MessageRow[];
    for (const row of rows) {
      const m = toMessage(row);
      m.status = "error";
      m.error = "Interrupted when the server stopped";
      for (const p of m.parts) if (p.type === "tool" && p.status === "running") p.status = "error";
      this.updateMessage(m);
    }
  }

  /**
   * After a restart: the messages a chat's agent was still to answer, oldest first (the turn queue lives in memory).
   * Those after the chat's last reply or Start fresh: the person's, and the hidden ones KrewBot queued for the agent
   * (an approval's go-ahead, a worker's report). A reply that ended in an error answered what came before it.
   * Interactive workers close on restart. Only ordinary chats recover queued messages.
   */
  unansweredMessages(chatId: string): Array<{ message: Message; sender?: string; askedAgain?: true; ideaBrief?: string }> {
    // Stop reading at the first reply or divider, even in a long chat. Sender checks cover the whole pending tail.
    const rows = this.db.query("SELECT * FROM messages WHERE chat_id = ? ORDER BY id DESC").iterate(chatId) as Iterable<
      MessageRow & { hidden: number; sender: string | null; idea_brief: string | null; waiting_id: string | null }
    >;
    // A person's message's sender: undefined when it was sent before senders were kept. `askedAgain`: a restart's
    // ask-again reply came after it (it was told, or resumed and not answered yet: a second restart before it ran).
    const left: Array<{ message: Message; sender?: string; askedAgain?: true; ideaBrief?: string }> = [];
    let askedAgain = false;
    /** A reply the agent started on its own answered only what came before this message. */
    let from: string | undefined;
    for (const row of rows) {
      if (from && row.id < from) break;
      const m = toMessage(row);
      if (m.author === "agent" && row.waiting_id) {
        from = row.waiting_id;
        continue;
      }
      if (m.author === "agent" && m.error === RESTARTED_NOTE) {
        askedAgain = true;
        continue;
      }
      if (m.author === "agent" || m.parts.some((p) => p.type === "card" && p.card === "started_fresh")) break;
      if (m.status === "error") continue;
      if (m.author === "user" || (row.hidden && row.status !== "taken"))
        left.push({
          message: m,
          ...(row.idea_brief ? { ideaBrief: row.idea_brief } : {}),
          ...(row.sender !== null ? { sender: row.sender } : {}),
          ...(askedAgain && m.author === "user" ? { askedAgain: true as const } : {}),
        });
    }
    return left.reverse();
  }

  /** The chats (not workers'), the one with the latest message first. */
  chatsByActivity(): string[] {
    return (
      this.db
        .query(
          "SELECT id FROM chats c WHERE parent_chat_id IS NULL ORDER BY (SELECT MAX(created_at) FROM messages m WHERE m.chat_id = c.id) DESC",
        )
        .all() as Array<{ id: string }>
    ).map((r) => r.id);
  }

  // ---- checkpoints ----

  clearEngineSession(chatId: string, engine: string): void {
    this.db.query("DELETE FROM chat_engine_sessions WHERE chat_id = ? AND engine = ?").run(chatId, engine);
  }

  /** The last message this engine's session for the chat has seen, and the last notice it was told of, if recorded. */
  engineSeen(chatId: string, engine: string): { upTo: string; notices: string } | undefined {
    const r = this.db
      .query("SELECT seen_up_to, notices_up_to FROM chat_engine_sessions WHERE chat_id = ? AND engine = ?")
      .get(chatId, engine) as { seen_up_to: string | null; notices_up_to: string | null } | null;
    return r?.seen_up_to ? { upTo: r.seen_up_to, notices: r.notices_up_to ?? r.seen_up_to } : undefined;
  }

  /** `notices`: the last one its turn was told of; none, as before (a turn told of none). */
  setEngineSeenUpTo(chatId: string, engine: string, messageId: string, notices?: string): void {
    this.db
      .query(
        "UPDATE chat_engine_sessions SET seen_up_to = ?, notices_up_to = COALESCE(?, notices_up_to, seen_up_to) WHERE chat_id = ? AND engine = ?",
      )
      .run(messageId, notices ?? null, chatId, engine);
  }

  userWroteSince(chatId: string, since: number): boolean {
    return !!this.db.query("SELECT 1 FROM messages WHERE chat_id = ? AND author = 'user' AND created_at >= ? LIMIT 1").get(chatId, since);
  }

  lastMessageId(chatId: string, before?: string): string | undefined {
    if (before)
      return (
        this.db.query("SELECT id FROM messages WHERE chat_id = ? AND id < ? ORDER BY id DESC LIMIT 1").get(chatId, before) as {
          id: string;
        } | null
      )?.id;
    return (this.db.query("SELECT id FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT 1").get(chatId) as { id: string } | null)?.id;
  }

  /**
   * The text of the agent's messages (hidden ones too) since the person's message before `beforeId`, up to it: what
   * the agent said that this message answers, even with a scheduled result or a report posted in between.
   */
  agentTextSincePerson(chatId: string, beforeId: string): string {
    const prev = this.db
      .query("SELECT id FROM messages WHERE chat_id = ? AND id < ? AND author = 'user' ORDER BY id DESC LIMIT 1")
      .get(chatId, beforeId) as { id: string } | null;
    const rows = this.db
      .query("SELECT * FROM messages WHERE chat_id = ? AND id > ? AND id < ? AND author = 'agent' ORDER BY id DESC LIMIT 20")
      .all(chatId, prev?.id ?? "", beforeId) as MessageRow[];
    return rows.flatMap((r) => toMessage(r).parts.map((p) => (p.type === "text" ? p.text : ""))).join("\n");
  }

  /** Messages strictly between two ids (either end open), oldest first. */
  messagesBetween(chatId: string, afterId: string | undefined, beforeId?: string): Message[] {
    const rows = this.db
      .query("SELECT * FROM messages WHERE chat_id = ?1 AND id > ?2 AND (?3 IS NULL OR id < ?3) ORDER BY id")
      .all(chatId, afterId ?? "", beforeId ?? null) as MessageRow[];
    return rows.map(toMessage);
  }

  // A queued message can arrive while a summary is being generated. Only advance
  // through the input of that turn, never to the latest row at completion time.
  // `notices`: the last one the summarized session was told of, when its turn is still under way (else as recorded).
  addCheckpoint(
    chatId: string,
    engine: string,
    summary: string,
    through: string | null = this.lastMessageId(chatId) ?? null,
    notices?: string,
  ): void {
    this.db
      .query(
        "INSERT INTO checkpoints (id, chat_id, engine, summary, up_to_message_id, notices_up_to, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(newId(), chatId, engine, summary, through, notices ?? this.engineSeen(chatId, engine)?.notices ?? null, this.now());
  }

  /**
   * Start fresh: every engine's session for the chat goes, and an empty checkpoint at the divider seeds the next
   * one with nothing from before it. The messages stay.
   */
  startFresh(chatId: string): Message {
    const divider = this.addMessage(chatId, "system", [{ type: "card", card: "started_fresh" }]);
    this.db.query("DELETE FROM chat_engine_sessions WHERE chat_id = ?").run(chatId);
    this.addCheckpoint(chatId, "", "");
    return divider;
  }

  latestCheckpoint(
    chatId: string,
  ): { summary: string; upToMessageId: string | null; noticesUpTo: string | null; engine: string } | undefined {
    const r = this.db
      .query("SELECT summary, up_to_message_id, notices_up_to, engine FROM checkpoints WHERE chat_id = ? ORDER BY id DESC LIMIT 1")
      .get(chatId) as { summary: string; up_to_message_id: string | null; notices_up_to: string | null; engine: string } | null;
    return r ? { summary: r.summary, upToMessageId: r.up_to_message_id, noticesUpTo: r.notices_up_to, engine: r.engine } : undefined;
  }

  // ---- search ----

  search(q: string, limit = 30): ChatSearchHit[] {
    const match = toFtsQuery(q);
    if (!match) return [];
    const rows = this.db
      .query(
        `SELECT f.message_id AS messageId, f.chat_id AS chatId, c.title AS chatTitle, m.created_at AS createdAt,
                snippet(messages_fts, 0, '[', ']', '…', 16) AS snippet
         FROM messages_fts f JOIN messages m ON m.id = f.message_id JOIN chats c ON c.id = f.chat_id
         WHERE messages_fts MATCH ? AND c.parent_chat_id IS NULL ORDER BY rank LIMIT ?`,
      )
      .all(match, limit) as Omit<ChatSearchHit, "kind">[];
    return rows.map((r) => ({ kind: "chat" as const, ...r }));
  }

  // ---- internals ----

  private row(chatId: string): ChatRow {
    const row = this.db.query("SELECT * FROM chats WHERE id = ?").get(chatId) as ChatRow | null;
    if (!row) throw RpcError.notFound("Chat");
    return row;
  }

  /** Running workers waiting for a free browser: in memory, as the wait itself. */
  private waitingForBrowser = new Set<string>();

  waitForBrowser(workerId: string, on: boolean): void {
    if (on === this.waitingForBrowser.has(workerId)) return;
    if (on) this.waitingForBrowser.add(workerId);
    else this.waitingForBrowser.delete(workerId);
    if (this.exists(workerId)) this.publishWorker(workerId);
  }

  /** A running worker's step started or ended: its card's line follows it (Muse's browser card, owner 2026-12-13). */
  workerStepped(id: string): void {
    if (this.exists(id)) this.publishWorker(id);
  }

  /** A schedule's finished runs, newest first. */
  runsOf(scheduleId: string, limit: number): Worker[] {
    const rows = this.db
      .query("SELECT * FROM chats WHERE schedule_id = ? AND ended_at IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(scheduleId, limit) as ChatRow[];
    return rows.map((r) => this.toWorker(r));
  }

  /** A schedule's runs, one going now too, newest first: a page of its history, before that run. */
  history(scheduleId: string, limit: number, before?: string): { runs: Worker[]; hasMore: boolean } {
    const rows = this.db
      .query("SELECT * FROM chats WHERE schedule_id = ?1 AND (?2 IS NULL OR id < ?2) ORDER BY id DESC LIMIT ?3")
      .all(scheduleId, before ?? null, limit + 1) as ChatRow[];
    return { runs: rows.slice(0, limit).map((r) => this.toWorker(r)), hasMore: rows.length > limit };
  }

  private publishWorker(id: string): Worker {
    const worker = this.worker(id);
    this.events.publish({ type: "worker.upserted", worker });
    return worker;
  }

  /** Its state, derived: running until its run ends, then how its last reply ended; a scheduled run's result too. */
  private toWorker(row: ChatRow): Worker {
    const last = this.db
      .query("SELECT status, error, parts FROM messages WHERE chat_id = ? AND author = 'agent' ORDER BY id DESC LIMIT 1")
      .get(row.id) as { status: string; error: string | null; parts: string } | null;
    const state = row.waiting
      ? "waiting"
      : row.ended_at === null
        ? "running"
        : last?.status === "error"
          ? "failed"
          : last?.error === STOPPED
            ? "stopped"
            : row.schedule_id && last && couldNot(textIn(last.parts))
              ? "failed"
              : "done";
    return {
      id: row.id,
      title: row.title,
      chatId: row.parent_chat_id!,
      ...(row.schedule_id ? { scheduleId: row.schedule_id } : {}),
      state,
      startedAt: row.created_at,
      ...(this.questions.has(row.id) ? { question: this.questions.get(row.id) } : {}),
      ...(row.ended_at !== null ? { endedAt: row.ended_at } : {}),
      ...(row.ended_at === null && this.waitingForBrowser.has(row.id) ? { waitingFor: "browser" as const } : {}),
      ...(row.ended_at === null && last ? stepOf(last.parts) : {}),
      ...(row.schedule_id && row.ended_at !== null && state !== "waiting" ? { result: runResult(state, last) } : {}),
      ...(row.due_at !== null ? { dueAt: row.due_at } : {}),
      ...(row.missed !== null ? { missed: row.missed } : {}),
    };
  }

  private toChat(row: ChatRow): Chat {
    const unread = this.db
      .query(
        `SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND hidden = 0 AND author != 'user' AND status != 'streaming'
         AND id > COALESCE(?, '')`,
      )
      .get(row.id, row.read_up_to) as { n: number };
    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      createdAt: row.created_at,
      lastActivityAt: row.last_activity_at,
      archived: row.archived === 1,
      unreadCount: unread.n,
      busy: this.busy.has(row.id),
      ...(this.modelWait.has(row.id) ? { modelWait: this.modelWait.get(row.id) } : {}),
      ...this.preview(row.id),
    };
  }

  /** The last text of the last user or assistant message, as one short line, for chat lists. */
  private preview(chatId: string): { preview?: string } {
    const last = this.db
      .query(
        `SELECT parts FROM messages WHERE chat_id = ? AND hidden = 0 AND author != 'system' AND parts LIKE '%"type":"text"%'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(chatId) as { parts: string } | null;
    if (!last) return {};
    const parts = JSON.parse(last.parts) as Part[];
    // A reply can have several text parts around its tool calls; the last one is where it ended up.
    const lastText = parts.findLast((p) => p.type === "text");
    const text = (lastText?.type === "text" ? lastText.text : "")
      .replace(/[#*_`>[\]]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return text ? { preview: text.length > 120 ? `${text.slice(0, 119)}…` : text } : {};
  }

  publishChat(chatId: string): Chat {
    const chat = this.get(chatId);
    // A worker's chat is published as the worker: apps never list it as a chat.
    if (this.row(chatId).parent_chat_id) {
      this.publishWorker(chatId);
      return chat;
    }
    this.events.publish({ type: "chat.upserted", chat });
    return chat;
  }

  private reindex(messageId: string, chatId: string, parts: Part[]) {
    const text = parts
      .map((p) => (p.type === "text" ? p.text : p.type === "attachment" ? p.name : ""))
      .filter(Boolean)
      .join("\n");
    this.db.query("DELETE FROM messages_fts WHERE message_id = ?").run(messageId);
    if (text) this.db.query("INSERT INTO messages_fts (text, message_id, chat_id) VALUES (?, ?, ?)").run(text, messageId, chatId);
  }

  /** Search rows whose text holds the words (forget's plan). */
  indexedMatching(matches: (s: string) => boolean): number[] {
    return (this.db.query("SELECT rowid AS id, text FROM messages_fts").all() as Array<{ id: number; text: string }>)
      .filter((r) => matches(r.text))
      .map((r) => r.id);
  }

  /** Forget (design §7): the matching messages leave chat search; the chats themselves stay readable. */
  unindex(matches: (s: string) => boolean): number {
    const ids = this.indexedMatching(matches);
    for (const id of ids) this.db.query("DELETE FROM messages_fts WHERE rowid = ?").run(id);
    return ids.length;
  }
}

function toMessage(row: MessageRow): Message {
  const m: Message = {
    id: row.id,
    chatId: row.chat_id,
    author: row.author,
    createdAt: row.created_at,
    status: row.status === "taken" ? "complete" : row.status,
    parts: JSON.parse(row.parts),
  };
  if (row.error) m.error = row.error;
  if (row.client_msg_id) m.clientMsgId = row.client_msg_id;
  if (row.idea_id) m.ideaId = row.idea_id;
  return m;
}

/**
 * A scheduled run's result: its report's `Result:` line once done ("done" without one), "stopped", or "failed"
 * with the line if it gave one. Shown in its Schedules row.
 */
/** A worker's latest step in words, from its reply's parts: what it's doing while it runs, else what it did. */
function stepOf(parts: string): { doing?: string } {
  let list: Part[];
  try {
    list = JSON.parse(parts) as Part[];
  } catch {
    return {};
  }
  const step = list.findLast((p) => p.type === "tool");
  if (step?.type !== "tool") return {};
  // Keep the task title while housekeeping runs. Browser intents and described browser-harness steps stay live.
  const tool = canonicalToolName(step.rawName);
  if (!tool.startsWith("mcp__krewbot__browser_") && tool !== "Bash") return {};
  const line = step.status === "running" ? step.doing : step.status === "done" ? step.did : undefined;
  if (line === "Running a command" || line === "Ran a command" || line === "Used the browser") return {};
  return line ? { doing: line } : {};
}

const textIn = (parts: string) => (JSON.parse(parts) as Part[]).map((p) => (p.type === "text" ? p.text : "")).join("\n");

export function runResult(state: Worker["state"], last: { error: string | null; parts: string } | null): string {
  const text = last ? textIn(last.parts) || last.error || "" : "";
  const said = resultSaid(text)?.slice(0, 80);
  return state === "done" ? said || "done" : state === "stopped" ? "stopped" : `failed${said ? `: ${said}` : ""}`;
}

/** Turn free text into a safe FTS5 query: each word becomes a quoted prefix term. */
export function toFtsQuery(q: string): string {
  // Every word must appear; "a OR b" for either (search-words.ts). Only quoted words and our own OR and brackets.
  const groups: string[][] = [];
  let or = false;
  for (const token of q.split(/\s+/)) {
    if (token === "OR" && groups.length) {
      or = true;
      continue;
    }
    const words = (token.match(/[\p{L}\p{N}_]+/gu) ?? []).map((w) => `"${w}"*`);
    if (!words.length) continue;
    if (or) groups.at(-1)!.push(words.shift()!);
    for (const w of words) groups.push([w]);
    or = false;
  }
  // Joined with AND: FTS5 takes no implicit AND next to brackets.
  return groups.map((g) => (g.length === 1 ? g[0]! : `(${g.join(" OR ")})`)).join(" AND ");
}
