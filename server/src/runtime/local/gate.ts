// The local model's queue. OpenCode's model calls for "Run on this Mac" come here (through the model proxy), not
// straight to llama-server: a Mac reads a prompt at a few hundred tokens a second, so KrewBot decides who goes next.
// - At most `slots` calls run at once; a chat turn the person started goes before background work.
// - Each conversation keeps its llama slot's cache: a slot taken over by another conversation is saved to disk
//   first, and restored when its conversation comes back, so going back to a chat doesn't re-read it.
// - A call waiting (for the download, the load or a slot) isn't silence; prefill progress is a sign of life.
// - ds4-server and lamq (models on those engines) get none of llama-server's slot fields: they keep each
//   conversation's cache themselves.
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../../core/log.ts";

const log = logger("local-model");
/** Saved slot caches kept on disk, the most recently used. */
const SAVED_MAX = 24;

export interface GateTarget {
  url: string;
  key: string;
  slots: number;
  /** ds4-server: the model's settings, sent under each call's own fields (it takes none at start). */
  ds4?: Record<string, unknown>;
  /** lamq: it keeps its prompt snapshots itself, so no slot fields are sent and no slot files saved or restored. */
  lamq?: true;
  /** The model reads images (ds4-server with its vision encoder); otherwise they reach it as a note (withoutImages). */
  vision?: boolean;
}

export interface GateDeps {
  /** llama-server once the model is ready (waits for the download and the load); throws with words for the person. */
  ready(): Promise<GateTarget>;
  /** The llama-server loaded now, if any: a call that waited for a slot checks it still runs there. */
  current(): GateTarget | undefined;
  /** The call failed to reach llama-server: it crashed. Resolves once it's back, or throws (the second failure). */
  crashed(target: GateTarget): Promise<void>;
  /** A call of this OpenCode session goes first: its chat's turn was started by the person. */
  first(session: string | undefined): boolean;
  /** A call of `session` waits (`waiting`), or shows a sign of life. */
  activity(session: string | undefined, waiting: boolean): void;
  /** The slot caches' folder (llama-server's --slot-save-path). */
  slotsDir: string;
  /** A model call ran (the idle unload counts from the last one). */
  used(): void;
}

interface Waiter {
  first: boolean;
  session?: string;
  go(slot: number): void;
}

export class LocalGate {
  /** The OpenCode session whose cache each slot holds, and whether a call runs there now. */
  private slots: Array<{ owner?: string; busy: boolean; usedAt: number }> = [];
  private queue: Waiter[] = [];
  /** The llama-server these slots belong to: a new one starts empty. */
  private target?: GateTarget;
  /** Calls waiting for the download or the load. */
  private waiting = 0;
  /** Another model or context waits for the calls running: no other one starts. */
  private held = false;

  constructor(private readonly d: GateDeps) {}

  /** A model call (`path` after the base, e.g. /v1/chat/completions). */
  async handle(req: Request, path: string): Promise<Response> {
    const session = req.headers.get("x-opencode-session") ?? undefined;
    this.d.activity(session, true);
    const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : undefined;
    let target: GateTarget;
    let slot: number;
    for (;;) {
      this.waiting++;
      try {
        target = await this.d.ready();
      } catch (err) {
        this.d.activity(session, false);
        return modelError(err instanceof Error ? err.message : String(err));
      } finally {
        this.waiting--;
      }
      if (!body) return this.forward(target, path, req.method, undefined);
      this.use(target);
      slot = await this.acquire(this.d.first(session), session);
      // Another model or context loaded while it waited: that one's ready() instead of a stopped llama-server.
      if (this.d.current() === target) break;
      this.release(slot);
    }
    this.d.activity(session, false);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.release(slot);
    };
    try {
      await this.prepare(target, slot, session);
      // Prefill progress (a long prompt takes minutes on a base chip), and the slot this conversation's cache is in.
      const read = target.vision ? body : withoutImages(body);
      const sent = JSON.stringify(
        target.ds4
          ? { ...target.ds4, ...read }
          : target.lamq
            ? read
            : { ...read, id_slot: slot, cache_prompt: true, ...(body.stream ? { return_progress: true } : {}) },
      );
      let res: Response;
      for (;;) {
        try {
          res = await this.forward(target, path, "POST", sent, req.signal);
          break;
        } catch (err) {
          if (req.signal.aborted) throw err;
          // Crashed (out of memory, most likely): restarted once, silently, and the call tried again; crashed()
          // throws our words the second time. The restart is waiting, not silence.
          this.d.activity(session, true);
          await this.d.crashed(target);
          target = await this.d.ready();
          this.d.activity(session, false);
          this.use(target);
        }
      }
      if (!res.body) {
        release();
        return res;
      }
      const reader = res.body.getReader();
      // The caller went away (its turn stopped, OpenCode exited) without reading to the end: the slot is free at
      // once (else the idle unload never runs), and llama-server stops writing the answer.
      req.signal.addEventListener(
        "abort",
        () => {
          release();
          reader.cancel().catch(() => {});
        },
        { once: true },
      );
      const stream = new ReadableStream<Uint8Array>({
        pull: async (c) => {
          try {
            const { done, value } = await reader.read();
            if (done) {
              release();
              c.close();
              return;
            }
            this.d.activity(session, false);
            c.enqueue(value);
          } catch (err) {
            release();
            c.error(err);
          }
        },
        cancel: (reason) => {
          release();
          return reader.cancel(reason);
        },
      });
      return new Response(stream, { status: res.status, headers: res.headers });
    } catch (err) {
      release();
      if (req.signal.aborted) return new Response(null, { status: 499 });
      return modelError(err instanceof Error ? err.message : String(err));
    }
  }

  private use(target: GateTarget) {
    if (this.target === target) return;
    this.target = target;
    const waiting = this.slots.length ? this.slots : [];
    this.slots = Array.from({ length: target.slots }, (_, i) => ({ busy: waiting[i]?.busy ?? false, usedAt: 0 }));
  }

  private acquire(first: boolean, session: string | undefined): Promise<number> {
    const free = this.freeSlot(session);
    if (free !== undefined && !this.queue.length && !this.held) {
      this.slots[free]!.busy = true;
      return Promise.resolve(free);
    }
    return new Promise((go) => {
      const w = { first, session, go };
      // After the other first ones, before every background call.
      const at = first ? this.queue.findIndex((q) => !q.first) : -1;
      if (at === -1) this.queue.push(w);
      else this.queue.splice(at, 0, w);
      this.next();
    });
  }

  /** A free slot: the one already holding `session`'s cache, else the one used longest ago (its cache is the
   *  least likely to be wanted). */
  private freeSlot(session?: string): number | undefined {
    const own = session ? this.slots.findIndex((s) => s.owner === session && !s.busy) : -1;
    if (own !== -1) return own;
    let best: number | undefined;
    this.slots.forEach((s, i) => {
      if (!s.busy && (best === undefined || s.usedAt < this.slots[best]!.usedAt)) best = i;
    });
    return best;
  }

  private release(slot: number) {
    const s = this.slots[slot];
    if (s) {
      s.busy = false;
      s.usedAt = Date.now();
    }
    this.d.used();
    this.next();
  }

  private next() {
    if (this.held) return;
    const free = this.freeSlot(this.queue[0]?.session);
    if (free === undefined || !this.queue.length) return;
    this.slots[free]!.busy = true;
    this.queue.shift()!.go(free);
  }

  /** Puts `session`'s cache in `slot`: the slot's other conversation is saved first, and this one's restored. */
  private async prepare(target: GateTarget, slot: number, session: string | undefined) {
    const s = this.slots[slot]!;
    if (!session || s.owner === session || target.ds4 || target.lamq) return;
    // A conversation is in one slot at a time: another slot holding it is now stale.
    for (const other of this.slots) if (other.owner === session) other.owner = undefined;
    if (s.owner) await this.slotAction(target, slot, "save", s.owner);
    s.owner = undefined;
    if (this.saved().includes(fileOf(session))) await this.slotAction(target, slot, "restore", session);
    s.owner = session;
  }

  private async slotAction(target: GateTarget, slot: number, action: "save" | "restore", session: string) {
    const res = await fetch(`${target.url}/slots/${slot}?action=${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${target.key}`, "content-type": "application/json" },
      body: JSON.stringify({ filename: fileOf(session) }),
    }).catch((err: unknown) => ({ ok: false, status: String(err) }) as const);
    // Not fatal: the conversation is then read again in full.
    if (!res.ok) log.warn(`couldn't ${action} a conversation's cache`, { status: res.status });
    if (action === "save") this.prune();
  }

  private saved(): string[] {
    try {
      return readdirSync(this.d.slotsDir);
    } catch {
      return [];
    }
  }

  /** Keeps the most recently saved SAVED_MAX caches (each can be hundreds of MB). */
  private prune() {
    const files = this.saved()
      .map((f) => ({ f, at: statSync(join(this.d.slotsDir, f)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const { f } of files.slice(SAVED_MAX)) rmSync(join(this.d.slotsDir, f), { force: true });
  }

  private forward(target: GateTarget, path: string, method: string, body: string | undefined, signal?: AbortSignal) {
    return fetch(`${target.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${target.key}`, ...(body ? { "content-type": "application/json" } : {}) },
      body,
      signal,
    });
  }

  /** A call runs in a slot now. */
  get running(): boolean {
    return this.slots.some((s) => s.busy);
  }

  /** While on: calls wait for a slot (another model or context waits for the ones running to end). */
  hold(on: boolean) {
    this.held = on;
    if (!on) this.next();
  }

  /** A call runs, or waits for the model or a slot. */
  get busy(): boolean {
    return this.waiting > 0 || this.queue.length > 0 || this.slots.some((s) => s.busy);
  }

  /** For the logs: calls waiting for the model and for a slot, and the slots running one. */
  state() {
    return { waitingForModel: this.waiting, queued: this.queue.length, slotsBusy: this.slots.filter((s) => s.busy).length };
  }

  /** A deleted chat's conversation: its saved cache goes. */
  drop(session: string) {
    rmSync(join(this.d.slotsDir, fileOf(session)), { force: true });
    for (const s of this.slots) if (s.owner === session) s.owner = undefined;
  }

  /** The slot caches are llama-server's: a new one (another model) starts without them. */
  forget() {
    for (const f of this.saved()) rmSync(join(this.d.slotsDir, f), { force: true });
    for (const s of this.slots) s.owner = undefined;
  }
}

/** A slot file per conversation: llama-server accepts plain names only. */
const fileOf = (session: string) => `${session.replace(/[^\w-]/g, "_")}.bin`;

/**
 * Our words, as a request error OpenCode doesn't retry (400): retrying wouldn't help, and the turn ends with them.
 */
export function modelError(message: string): Response {
  return Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 });
}

/** What a text-only model reads in place of an image (a browser screenshot, a photo in the chat). */
export const IMAGE_LEFT_OUT =
  "[An image was here, left out: the model on this Mac reads text only. Read the page's text or ask the user instead.]";

/**
 * A model on this Mac without vision (llama-server, ds4-server without its encoder) refuses a whole call with an
 * image in it: one screenshot in a chat would fail every later call. Each image part of a chat call's messages
 * becomes a short note.
 */
export function withoutImages(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.messages)) return body;
  let changed = false;
  const messages = (body.messages as Array<Record<string, unknown>>).map((m) => {
    if (!m || !Array.isArray(m.content)) return m;
    const content = (m.content as Array<Record<string, unknown>>).map((p) => {
      if (!p || typeof p.type !== "string" || !/image/.test(p.type)) return p;
      changed = true;
      return { type: "text", text: IMAGE_LEFT_OUT };
    });
    return { ...m, content };
  });
  return changed ? { ...body, messages } : body;
}
