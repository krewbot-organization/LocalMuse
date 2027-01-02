// The local model's queue. OpenCode's model calls for "Run on this Mac" come here (through the model proxy), not
// straight to llama-server: a Mac reads a prompt at a few hundred tokens a second, so KrewBot decides who goes next.
// - At most `slots` calls run at once; a chat turn the person started goes before background work.
// - Each conversation keeps its llama slot's cache: a slot taken over by another conversation is saved to disk
//   first, and restored when its conversation comes back, so going back to a chat doesn't re-read it.
// - A call waiting (for the download, the load or a slot) isn't silence; prefill progress is a sign of life.
// - Every chat starts with the same instructions and tools: that start is read once (readStart) and saved apart, and a
//   chat with no cache of its own starts from it, so it reads only its own messages.
// - ds4-server and lamq (models on those engines) get none of llama-server's slot fields: they keep each
//   conversation's cache themselves.
import { createHash } from "node:crypto";
import { splitAnswerStream, splitThinkingStream } from "./think-split.ts";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomToken } from "../../core/ids.ts";
import type { Chat } from "../../protocol/models.ts";
import { logger } from "../../core/log.ts";
import { leastThinking, SUMMARY_RETRY_TOKENS } from "./summary.ts";
import { isImagePart } from "./images.ts";

const log = logger("local-model");
export const CONTEXT_EXCEEDED = "The prompt exceeds the context window.";
/** What llama-server answers once its GPU failed (and every call after). */
const COMPUTE_ERROR = '"message":"Compute error."';
/** Saved conversation caches kept on disk, the most recently used, off the stable context. */
const SAVED_MAX = 24;
/** On the stable context: conversations' saved caches (about 1 GiB each at 20K tokens): the smaller of this and 5% of the disk, the least recently used deleted first. */
export const SAVED_MAX_BYTES = 10 * 2 ** 30;
/** Conversations whose last request is kept (lastRequest). */
const LAST_BODIES = 8;
/** No cache is saved with less free disk than this: the conversation is read again instead. */
export const MIN_FREE_BYTES = 20e9;

export interface GateTarget {
  url: string;
  key: string;
  slots: number;
  /** ds4-server: the model's settings, sent under each call's own fields (it takes none at start). */
  ds4?: Record<string, unknown>;
  /** The shared start's name for this model and its settings: none, it isn't read ahead. */
  start?: string;
  /** This model and its settings, for the saved caches: a cache is restored only into the model and engine build that
   *  wrote it (an app update brings another llama-server). None: not checked. */
  cache?: string;
  /** lamq: it keeps its prompt snapshots itself, so no slot fields are sent and no slot files saved or restored. */
  lamq?: true;
  omlx?: { id: string; publicId: string; context: number };
  /** The model reads images (ds4-server with its vision encoder); otherwise they reach it as a note (withoutImages). */
  vision?: boolean;
  /** Its entry turns thinking on: reply text before a bare `</think>` is reasoning (think-split.ts). */
  thinks?: boolean;
}

export interface GateDeps {
  /** Check live memory pressure before starting a second oMLX request. */
  omlxOverlap?(): boolean;
  /** Serialize large histories even before macOS reports memory pressure. */
  omlxSerialBytes?: number;
  /** Shared with OpenCode only for the lifetime of this turn, including provider retries. */
  localTurn?(session: string): { terminalError?: string } | undefined;
  stage?(session: string, stage: Chat["modelWait"]): void;
  /** llama-server once the model is ready (waits for the download and the load); throws with words for the person. */
  ready(): Promise<GateTarget>;
  /** The llama-server loaded now, if any: a call that waited for a slot checks it still runs there. */
  current(): GateTarget | undefined;
  /** The call failed to reach llama-server: it crashed. Resolves once it's back, or throws (the second failure). */
  crashed(target: GateTarget): Promise<void>;
  /** llama-server answered "Compute error": its GPU failed (out of memory, most likely) and every later call fails
   *  the same way, so it's stopped and the next call loads it again. */
  broken?(target: GateTarget): void;
  /** A call of this OpenCode session goes first: its chat's turn was started by the person. */
  first(session: string | undefined): boolean;
  /** A call of `session` waits (`waiting`), or shows a sign of life. */
  activity(session: string | undefined, waiting: boolean): void;
  /** The slot caches' folder (llama-server's --slot-save-path). */
  slotsDir: string;
  /** The shared start's folder (beside slotsDir, on the same disk): not pruned, and kept across models. */
  sharedDir?: string;
  /** A background re-read of the shared start may run now (on power, or the battery above half). */
  mayRead?(): boolean;
  /**
   * The stable context (settings.json model.stableContext): saved caches are kept within a byte budget (else the 24 most
   * recent) and none is saved on a nearly full disk.
   */
  stable?(): boolean;
  warmMemory?(): string;
  /** The disk's free and total bytes (tests). */
  disk?(): { free: number; total: number };
  /** A model call ran (the idle unload counts from the last one). */
  used(): void;
}

/** oMLX's memory guard refused the request: the engine is healthy, so it is neither restarted again nor marked broken. */
class MemoryRefusal extends Error {}
const MEMORY_REFUSAL = "There isn't enough free memory for this request. Close other apps or choose a smaller model in Settings → Model.";
const STOPPED_AGAIN = "The model on this Mac stopped again. Try a shorter conversation or close other apps.";

interface Waiter {
  exclusive: boolean;
  first: boolean;
  /** A background call a person's turn stopped: back ahead of the other background calls. */
  resumed?: boolean;
  session?: string;
  go(slot: number): void;
}

/** After a resume, how long a call that reports no reading progress runs before it may be stopped again. */
export const RESTOP_AFTER_MS = 10_000;
/** How long a call waits for an engine that answers it's busy (one still ending a stopped request), and how often it asks. */
export const BUSY_WAIT_MS = 30_000;
const BUSY_RETRY_MS = 200;

/** A background call running now, which a person's turn may stop while it's still reading its prompt (D87). */
interface Running {
  session?: string;
  /** Nothing but prompt progress forwarded yet. */
  reading: boolean;
  /** It may be stopped (never twice without having read further in between: it always gets on). */
  stoppable(): boolean;
  stop(): void;
}

export class LocalGate {
  /** The OpenCode session whose cache each slot holds, and whether a call runs there now. */
  private slots: Array<{ owner?: string; busy: boolean; exclusive?: boolean; usedAt: number }> = [];
  private queue: Waiter[] = [];
  private pressureRetry?: ReturnType<typeof setTimeout>;
  /** Background calls running now (D87). */
  private background = new Set<Running>();
  /** People's calls holding or waiting for a slot: no background call starts reading meanwhile (D87). */
  private people = 0;
  /** The llama-server these slots belong to: a new one starts empty. */
  private target?: GateTarget;
  /** The check of the saved caches against the stamp, once per target (concurrent calls share it). */
  private stamping?: { target: GateTarget; check: Promise<boolean> };
  /** Calls waiting for the download or the load. */
  private waiting = 0;
  /** Another model or context waits for the calls running: no other one starts. */
  private held = false;
  /**
   * The read of the shared start waiting for its call: the one whose last message is `marker`, from the hidden turn's
   * `session` (once the engine named it). `refused`: that session sent something else first (see handle()).
   */
  private reading?: {
    marker: string;
    background: boolean;
    abort: AbortController;
    done(ok: boolean): void;
    session?: string;
    refused?: boolean;
  };
  /** Background reads (the shared start re-read, a chat's start read ahead by prefill()): a person's turn stops them. */
  private yielding = new Map<AbortController, string | undefined>();
  /** A conversation's start being read ahead: its next call waits for it, and goes on from there. */
  private prefilling = new Map<string, Promise<unknown>>();
  /** The shared start may be out of date: its re-read gave way to a chat or wasn't allowed yet. */
  stale = false;
  /** Reported cache hits for the most recent sessions. */
  private reuse = new Map<string, { matched: number; prompt: number }>();
  /** The shared instructions and tools also serve stable chats outside the recent session list. */
  private sharedOmlx?: Record<string, unknown>;
  private lastBodies = new Map<string, Record<string, unknown>>();
  /** The shared start's length in tokens, once read (or found read) this run. */
  private sharedTokens?: number;
  /** Conversations whose next call logs how much of its prompt the cache had: what it was expected to have, and why. */
  private checkReuse = new Map<string, { why: string; expected?: number }>();

  constructor(private readonly d: GateDeps) {}

  /** A stopped caller leaves immediately. Other chats still share the model load. */
  private async waitForModel(signal: AbortSignal) {
    signal.throwIfAborted();
    let cancel!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
    });
    this.waiting++;
    try {
      return await Promise.race([this.d.ready(), stopped]);
    } finally {
      this.waiting--;
      signal.removeEventListener("abort", cancel);
    }
  }

  /** A model call (`path` after the base, e.g. /v1/chat/completions). */
  async handle(req: Request, path: string): Promise<Response> {
    const session = req.headers.get("x-opencode-session-id") ?? req.headers.get("x-opencode-session") ?? undefined;
    this.d.activity(session, true);
    const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : undefined;
    const reading = this.reading;
    const marked = !!body && !!reading && JSON.stringify((body.messages as unknown[] | undefined)?.at(-1) ?? "").includes(reading.marker);
    // The hidden turn's engine asked for something before the start's own call: OpenCode summarizing it first, when
    // the start alone is past its summary point (a small context). That call would wait for the model to be ready,
    // and the model waits for this read: neither would move. The read gives up; the turn's calls are answered without
    // the model, and chats read the start themselves.
    if (reading && session && reading.session === session && (reading.refused || !marked)) {
      this.d.activity(session, false);
      if (!reading.refused) log.info("the hidden turn didn't send the start first (a summary): the start isn't read ahead");
      reading.refused = true;
      reading.done(false);
      return marked && body ? emptyReply(body) : modelError("The start isn't read ahead: it doesn't fit before a summary.");
    }
    if (body && reading && marked) {
      this.d.activity(session, false);
      const cancel = () => reading.abort.abort();
      req.signal.addEventListener("abort", cancel, { once: true });
      if (req.signal.aborted) cancel();
      try {
        return await this.startCall(reading, body);
      } finally {
        req.signal.removeEventListener("abort", cancel);
      }
    }
    if (this.d.first(session)) for (const [abort, owner] of this.yielding) if (owner !== session || this.target?.omlx) abort.abort();
    // Let llama.cpp finish this session’s slot snapshot. oMLX can reuse completed pages after cancellation.
    if (session) await this.prefilling.get(session);
    if (!body) {
      // Model discovery never acquires a generation slot, so it cannot finish a loading card.
      try {
        const target = await this.d.ready();
        if (target.omlx) {
          this.d.activity(session, false);
          return path === "/v1/models" && req.method === "GET"
            ? Response.json({ object: "list", data: [{ id: target.omlx.publicId, object: "model" }] })
            : new Response(null, { status: 404 });
        }
        return this.forward(target, path, req.method, undefined);
      } catch (err) {
        this.d.activity(session, false);
        return modelError(err instanceof Error ? err.message : String(err));
      }
    }
    const turn = session ? this.d.localTurn?.(session) : undefined;
    if (turn?.terminalError) {
      this.d.activity(session, false);
      return modelError(turn.terminalError);
    }
    const first = this.d.first(session);
    // A person's call holding or waiting for a slot (or for the model): background calls don't start reading
    // meanwhile, and one still reading its prompt is stopped, as it would hold the person up even on another slot
    // (the engine reads one prompt at a time); it goes on from where it was once the person's calls are done (D87).
    let person = first;
    if (first) {
      this.people++;
      for (const r of this.background) if (r.session !== session && r.reading && r.stoppable()) r.stop();
    }
    const personDone = () => {
      if (!person) return;
      person = false;
      this.people--;
      this.next();
    };
    let target!: GateTarget;
    let slot = -1;
    let released = true;
    let preparing = false;
    const release = () => {
      if (released || preparing) return;
      released = true;
      this.release(slot);
    };
    // The engine request now: dropped when the caller goes away, or when a person's turn stops this call (D87).
    let upstream = new AbortController();
    // An interrupted worker can resume. A cancelled request or response stream cannot.
    const lifetime = new AbortController();
    const callerGone = () => {
      lifetime.abort();
      upstream.abort();
    };
    if (req.signal.aborted) callerGone();
    req.signal.addEventListener("abort", callerGone, { once: true });
    let retried = false;
    let pending = "";
    let ended = false;
    let stopped = false;
    let progress = -1;
    let progressAtStop = -1;
    let stoppedAt: number | undefined;
    const run: Running = {
      session,
      reading: true,
      // Only while it holds a slot; stopped before, only once it has read further since (its progress), or ran a
      // while on an engine that reports none: stopped again and again, it would never get on.
      stoppable: () =>
        !released &&
        !stopped &&
        !(target.omlx && pending.trim()) &&
        (stoppedAt === undefined || progress > progressAtStop || Date.now() - stoppedAt >= RESTOP_AFTER_MS),
      // Drop the engine request immediately. A snapshot already in progress must finish before the next
      // owner can save or restore the same physical slot. In that case again() or end() releases it.
      stop: () => {
        stopped = true;
        progressAtStop = progress;
        stoppedAt = Date.now();
        upstream.abort();
        release();
      },
    };
    if (!first) this.background.add(run);
    let waitingStage: Chat["modelWait"];
    const stage = (value: typeof waitingStage) => {
      if (!session || waitingStage === value) return;
      waitingStage = value;
      this.d.stage?.(session, value);
    };
    const end = () => {
      stage(undefined);
      ended = true;
      this.background.delete(run);
      req.signal.removeEventListener("abort", callerGone);
      release();
      personDone();
    };
    const gone = () => new DOMException("The caller went away", "AbortError");
    // One run of the call: a slot, the conversation's cache in it, and the engine's response.
    const open = async (resumed: boolean): Promise<Response> => {
      for (;;) {
        target = await this.waitForModel(lifetime.signal);
        this.use(target);
        const exclusive = this.exclusive(target, body.messages);
        if (this.freeSlot(session, exclusive) === undefined || this.queue.length || this.held || (!first && this.deferBackground()))
          stage("queued");
        slot = await this.acquire(first, session, resumed, lifetime.signal, exclusive);
        released = false;
        // Another model or context loaded while it waited: that one's ready() instead of a stopped llama-server.
        if (this.d.current() === target) break;
        release();
      }
      if (lifetime.signal.aborted) throw gone();
      stage("prefill");
      if (session) this.reuse.delete(session);
      this.d.activity(session, false);
      if (target.omlx && path !== "/v1/chat/completions") return new Response(null, { status: 404 });
      if (session && Array.isArray(body.messages) && (target.omlx || this.d.stable?.())) this.remember(session, body);
      preparing = true;
      try {
        await this.prepare(target, slot, session);
      } finally {
        preparing = false;
        if (ended) release();
      }
      // Prefill progress (a long prompt takes minutes on a base chip), and the slot this conversation's cache is in.
      const read = target.vision ? body : withoutImages(body);
      const sent = target.omlx
        ? undefined
        : JSON.stringify(
            target.ds4
              ? { ...target.ds4, ...read }
              : target.lamq
                ? read
                : { ...read, id_slot: slot, cache_prompt: true, ...(body.stream ? { return_progress: true } : {}) },
          );
      const busySince = Date.now();
      for (;;) {
        if (stopped || lifetime.signal.aborted) throw gone();
        upstream = new AbortController();
        try {
          const res = target.omlx
            ? await this.omlxChat(target, read, upstream.signal)
            : await this.forward(target, path, "POST", sent, upstream.signal);
          if (
            target.omlx &&
            (res.status === 507 ||
              (res.status === 400 &&
                memoryRefusal(
                  await res
                    .clone()
                    .json()
                    .catch(() => null),
                )))
          ) {
            await res.body?.cancel();
            throw new MemoryRefusal(MEMORY_REFUSAL);
          }
          // An engine that serves one request at a time (lamq) may still be ending one a person's turn just stopped
          // (it stops within a chunk): busy for a moment, so the call waits and is sent again (D87).
          if (res.status === 503 && Date.now() - busySince < BUSY_WAIT_MS) {
            await res.body?.cancel().catch(() => {});
            await Bun.sleep(BUSY_RETRY_MS);
            continue;
          }
          return res;
        } catch (err) {
          if (upstream.signal.aborted) throw err;
          // Crashed (out of memory, most likely): restarted once, silently, and the call tried again; crashed()
          // throws our words the second time. The restart is waiting, not silence.
          this.d.activity(session, true);
          release();
          if (retried) {
            // Refused again by the guard: marking a healthy engine broken would also fail the next turn, even after
            // the person freed memory.
            if (err instanceof MemoryRefusal) throw err;
            this.d.broken?.(target);
            throw new Error(STOPPED_AGAIN, { cause: err });
          }
          retried = true;
          stage("recovering");
          await this.d.crashed(target);
          return open(resumed);
        }
      }
    };
    // Stopped by a person's turn before it wrote anything: it waits again (ahead of the other background calls,
    // after the person's) and sends the same request; the engine kept what it had read.
    const again = async (): Promise<Response> => {
      for (;;) {
        release();
        if (stopped) log.info("a background call gave way to a person's turn", { session });
        stopped = false;
        this.d.activity(session, true);
        try {
          return await open(true);
        } catch (err) {
          if (!stopped || lifetime.signal.aborted) throw err;
        }
      }
    };
    let res: Response;
    try {
      try {
        res = await open(false);
      } catch (err) {
        if (!stopped || lifetime.signal.aborted) throw err;
        res = await again();
      }
    } catch (err) {
      end();
      this.d.activity(session, false);
      if (lifetime.signal.aborted) return new Response(null, { status: 499 });
      return modelError(err instanceof Error ? err.message : String(err));
    }
    if (!res.body) {
      end();
      return res;
    }
    let reader = res.body.getReader();
    // The call after a read ahead: how much of its prompt the cache had (llama-server's timings, at the end).
    const check = session ? this.checkReuse.get(session) : undefined;
    if (session) this.checkReuse.delete(session);
    let tail = "";
    const tailDecoder = new TextDecoder();
    const logReuse = () => {
      if (!check) return;
      const n = (k: string) => Number(tail.match(new RegExp(`"${k}":(\\d+)`))?.[1] ?? NaN);
      log.info("prompt cache reuse", { why: check.why, matched: n("cache_n"), read: n("prompt_n"), expected: check.expected });
    };
    const gpuText = new TextDecoder();
    let gpuTail = "";
    // What it has sent so far, while nothing but prompt progress: an event cut between two reads waits for the next.
    const decoder = new TextDecoder();
    let finished = false;
    const watch = (value: Uint8Array) => {
      if (!run.reading && !target.omlx) return;
      pending += decoder.decode(value, { stream: true });
      const events = pending.split(/\r?\n\r?\n/);
      pending = events.pop() ?? "";
      for (const e of events) {
        // Skip the common finish_reason: null token chunks without parsing them a second time.
        if (target.omlx && (e.includes("[DONE]") || /"finish_reason"\s*:\s*"/.test(e))) {
          for (const line of e.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (data === "[DONE]") finished = true;
            else if (data.includes("finish_reason")) {
              try {
                if (JSON.parse(data)?.choices?.some((choice: { finish_reason?: string }) => choice.finish_reason)) finished = true;
              } catch {
                /* An incomplete event cannot confirm the end of a reply. */
              }
            }
          }
        }
        if (target.omlx && session && e.includes("cached_tokens") && this.target === target) {
          for (const line of e.split("\n")) {
            if (!line.startsWith("data:")) continue;
            try {
              const usage = JSON.parse(line.slice(5))?.usage;
              const matched = usage?.prompt_tokens_details?.cached_tokens;
              const prompt = usage?.prompt_tokens;
              if (
                Number.isSafeInteger(prompt) &&
                Number.isSafeInteger(matched) &&
                matched >= 0 &&
                matched <= prompt &&
                this.lastBodies.has(session)
              ) {
                this.reuse.set(session, { matched, prompt });
                log.info("oMLX prompt reuse", { matched, prompt });
              }
            } catch {
              /* Optional usage is never required to deliver a reply. */
            }
          }
        }
        // A guard refusal before any output is safe to retry. Once generation starts, never replay a tool or text.
        if (target.omlx && e.includes("prefill_memory_")) {
          for (const line of e.split("\n")) {
            if (!line.startsWith("data:")) continue;
            let data: unknown;
            try {
              data = JSON.parse(line.slice(5));
            } catch {
              continue;
            }
            if (memoryRefusal(data)) {
              if (run.reading && !retried) throw new Error("oMLX memory guard during prefill");
              if (turn) turn.terminalError = MEMORY_REFUSAL;
            }
          }
        }
        if (!run.reading) continue;
        const seen = readingProgress(e);
        if (seen === undefined) run.reading = false;
        else if (seen >= 0) progress = seen;
      }
      if (!run.reading) {
        stage(undefined);
        this.background.delete(run);
      }
    };
    // The caller went away (its turn stopped, OpenCode exited) without reading to the end: the slot is free at
    // once (else the idle unload never runs), and llama-server stops writing the answer.
    req.signal.addEventListener(
      "abort",
      () => {
        end();
        reader.cancel().catch(() => {});
      },
      { once: true },
    );
    const omlxStream = target.omlx && body.stream && res.ok && res.headers.get("content-type")?.includes("text/event-stream");
    // A provider can retry outside this gate. Keep a truncated reply from being joined
    // to the output of a second attempt, even if another slot restarted the engine.
    const interrupted = () => {
      if (!omlxStream || !turn || turn.terminalError || finished || ended || req.signal.aborted) return;
      if (!run.reading || pending.trim()) turn.terminalError = "The local model stopped partway through this reply. Please retry.";
      else if (retried) turn.terminalError = STOPPED_AGAIN;
    };
    const stream = new ReadableStream<Uint8Array>({
      pull: async (c) => {
        for (;;) {
          try {
            if (stopped) throw gone();
            const { done, value } = await reader.read();
            // Stopped while this was on its way: not passed on (only progress was, so the caller can't tell).
            if (stopped) throw gone();
            if (done) {
              if (omlxStream && run.reading && !ended) throw new Error("oMLX stopped while reading the prompt");
              interrupted();
              end();
              logReuse();
              c.close();
              return;
            }
            if (check) tail = (tail + tailDecoder.decode(value, { stream: true })).slice(-4096);
            watch(value);
            // llama-server reports a failed GPU inside the answer (its status already sent): the text is watched for it.
            const seen = gpuTail + gpuText.decode(value, { stream: true });
            if (!target.omlx && seen.includes(COMPUTE_ERROR)) {
              log.warn("llama-server's GPU failed (Compute error); it starts again on the next call");
              this.d.broken?.(target);
            }
            gpuTail = seen.slice(-COMPUTE_ERROR.length);
            this.d.activity(session, false);
            c.enqueue(value);
            return;
          } catch (err) {
            // A disconnect while reading optional usage after the finish frame must
            // not turn a completed reply into a retryable provider error.
            if (omlxStream && finished && !ended && !req.signal.aborted) {
              end();
              c.close();
              return;
            }
            // oMLX sends HTTP 200 before prefill. Until a result or a partial frame
            // reaches the client, the same single retry covers a transport failure here.
            const recover = omlxStream && !stopped && !retried && !pending.trim() && !upstream.signal.aborted;
            if ((stopped || recover) && run.reading && !ended && !req.signal.aborted) {
              reader.cancel().catch(() => {});
              try {
                if (recover) {
                  retried = true;
                  this.d.activity(session, true);
                  release();
                  stage("recovering");
                  await this.d.crashed(target);
                  if (ended || req.signal.aborted) throw gone();
                }
                const next = await again();
                if (!next.ok || !next.body) throw new Error(`the model answered ${next.status} on retry`, { cause: err });
                reader = next.body.getReader();
                pending = "";
                continue;
              } catch (e) {
                if (omlxStream && turn && !req.signal.aborted && !ended)
                  turn.terminalError = e instanceof Error ? e.message : "The model on this Mac stopped.";
                end();
                c.error(e);
                return;
              }
            }
            interrupted();
            end();
            c.error(err);
            return;
          }
        }
      },
      cancel: (reason) => {
        callerGone();
        end();
        return reader.cancel(reason).catch(() => {});
      },
    });
    // With thinking on, reasoning that came back as reply text is moved out of it, on every engine.
    const thinking = target.thinks && res.ok && path.endsWith("/chat/completions") && !thinkingOff(body);
    if (!thinking) return new Response(stream, { status: res.status, headers: res.headers });
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(body.stream ? splitThinkingStream(stream) : stream.pipeThrough(splitAnswerStream()), {
      status: res.status,
      headers,
    });
  }

  private use(target: GateTarget) {
    if (this.target === target) return;
    this.target = target;
    this.sharedOmlx = undefined;
    this.reuse.clear();
    const waiting = this.slots.length ? this.slots : [];
    this.slots = Array.from({ length: target.slots }, (_, i) => ({
      busy: waiting[i]?.busy ?? false,
      exclusive: waiting[i]?.exclusive,
      usedAt: 0,
    }));
  }

  // A byte threshold is an admission heuristic, never the fit check. Count variable history
  // (including tool results), leaving the shared system prompt and tool definitions out.
  private exclusive(target: GateTarget, messages: unknown): boolean {
    const limit = this.d.omlxSerialBytes;
    if (!limit || !target.omlx || target.slots !== 2 || !Array.isArray(messages)) return false;
    let bytes = 0;
    for (const m of messages) {
      if (m?.role === "system" || m?.role === "developer") continue;
      bytes += Buffer.byteLength(JSON.stringify(m));
      if (bytes >= limit) return true;
    }
    return false;
  }

  private acquire(first: boolean, session: string | undefined, resumed = false, signal?: AbortSignal, exclusive = false): Promise<number> {
    signal?.throwIfAborted();
    const free = this.freeSlot(session, exclusive);
    if (free !== undefined && !this.queue.length && !this.held && (first || !this.deferBackground())) {
      this.slots[free]!.exclusive = exclusive;
      this.slots[free]!.busy = true;
      return Promise.resolve(free);
    }
    return new Promise((resolve, reject) => {
      const cancel = () => {
        const index = this.queue.indexOf(w);
        if (index < 0) return;
        this.queue.splice(index, 1);
        reject(signal?.reason);
        this.next();
      };
      const w: Waiter = {
        exclusive,
        first,
        resumed,
        session,
        go(slot) {
          signal?.removeEventListener("abort", cancel);
          resolve(slot);
        },
      };
      signal?.addEventListener("abort", cancel, { once: true });
      // After the other first ones, before every background call; a stopped one before the other background ones.
      const at = first ? this.queue.findIndex((q) => !q.first) : resumed ? this.queue.findIndex((q) => !q.first && !q.resumed) : -1;
      if (at === -1) this.queue.push(w);
      else this.queue.splice(at, 0, w);
      this.next();
    });
  }

  /** A free slot: the one already holding `session`'s cache, else the one used longest ago (its cache is the
   *  least likely to be wanted). */
  private freeSlot(session: string | undefined, exclusive: boolean, retry = false): number | undefined {
    // Let both existing streams drain. Either physical slot may be the last one still writing.
    if (this.target?.omlx && this.slots.length === 2 && this.running && this.d.omlxOverlap?.() === false) {
      // Reconsider a queued request even if the remaining stream is still writing when pressure clears.
      if (retry && this.slots.some((s) => !s.busy)) {
        this.pressureRetry = setTimeout(() => this.next(), 1000);
        this.pressureRetry.unref?.();
      }
      return undefined;
    }
    if (this.running && (exclusive || this.slots.some((s) => s.busy && s.exclusive))) return undefined;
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

  private deferBackground() {
    // Two hidden generations cannot yield once writing. Keep one slot available for a person.
    return this.people > 0 || (!!this.target?.omlx && this.slots.length > 1 && this.slots.filter((s) => !s.busy).length <= 1);
  }

  private next() {
    clearTimeout(this.pressureRetry);
    this.pressureRetry = undefined;
    for (;;) {
      if (this.held || !this.queue.length) return;
      // The engine reads one prompt at a time: a background call reading now would hold a person's call up (D87).
      if (this.queue[0] && !this.queue[0].first && this.deferBackground()) return;
      const free = this.freeSlot(this.queue[0]!.session, this.queue[0]!.exclusive, true);
      if (free === undefined) return;
      this.slots[free]!.busy = true;
      const next = this.queue.shift()!;
      this.slots[free]!.exclusive = next.exclusive;
      next.go(free);
      if (!this.d.omlxSerialBytes || !this.target?.omlx || this.slots.length !== 2 || !this.slots.some((s) => !s.busy)) return;
    }
  }

  /** Puts `session`'s cache in `slot`: the slot's other conversation is saved first, and this one's restored. */
  private async prepare(target: GateTarget, slot: number, session: string | undefined) {
    const s = this.slots[slot]!;
    if (!session || s.owner === session || target.ds4 || target.lamq || target.omlx) return;
    const checked = await this.stamp(target);
    // A conversation is in one slot at a time: another slot holding it is now stale.
    for (const other of this.slots) if (other.owner === session) other.owner = undefined;
    await this.evict(target, slot);
    // Unchecked (the build unknown): nothing is restored, the conversation is read again in full.
    if (checked && this.saved().includes(fileOf(session))) await this.slotAction(target, slot, "restore", fileOf(session));
    else if (checked && (await this.restoreShared(target, slot)))
      this.checkReuse.set(session, {
        why: "first call from the shared start",
        ...(this.sharedTokens ? { expected: this.sharedTokens } : {}),
      });
    s.owner = session;
  }

  /** The slot's conversation is saved, so the slot can take another. */
  private async evict(target: GateTarget, slot: number) {
    const s = this.slots[slot]!;
    if (s.owner) await this.slotAction(target, slot, "save", fileOf(s.owner));
    s.owner = undefined;
  }

  /** Not fatal: the conversation is then read again in full. True when done. */
  private async slotAction(target: GateTarget, slot: number, action: "save" | "restore", filename: string): Promise<boolean> {
    const stable = this.d.stable?.() ?? false;
    if (action === "save" && stable && this.disk().free < MIN_FREE_BYTES) {
      log.info("not saving a conversation's cache: the disk is nearly full");
      return false;
    }
    const res = await this.post(target, `/slots/${slot}?action=${action}`, { filename }).catch(
      (err: unknown) => ({ ok: false, status: String(err) }) as const,
    );
    if (!res.ok) log.warn(`couldn't ${action} a conversation's cache`, { status: res.status });
    if (action === "save") this.prune();
    // Restored: recently used, so pruned last.
    else if (res.ok && stable) utimesSync(join(this.d.slotsDir, filename), new Date(), new Date());
    return res.ok;
  }

  /** The shared start of this model, into `slot` (llama-server reads plain names in its folder only: a link there); true when restored. */
  private async restoreShared(target: GateTarget, slot: number): Promise<boolean> {
    const file = this.sharedFile(target);
    if (!file || !existsSync(file)) return false;
    // A link per slot: two slots restoring at once would each remove the other's.
    const link = `start-${target.start}-${slot}.bin`;
    try {
      rmSync(join(this.d.slotsDir, link), { force: true });
      linkSync(file, join(this.d.slotsDir, link));
      return await this.slotAction(target, slot, "restore", link);
    } catch (err) {
      log.warn("couldn't restore the shared start", { error: String(err) });
      return false;
    } finally {
      rmSync(join(this.d.slotsDir, link), { force: true });
    }
  }

  private sharedFile(target: GateTarget, ext = "bin") {
    return target.start && this.d.sharedDir ? join(this.d.sharedDir, `${target.start}.${ext}`) : undefined;
  }

  /**
   * Reads every chat's shared start (instructions and tools) ahead and saves it, through `send`: one hidden turn whose
   * last message is the marker it's given, so the bytes are exactly a chat's. `background`: a re-read that gives way to
   * a person's turn and runs only when mayRead(). True once the saved start is current. Never throws.
   */
  async readStart(send: (marker: string, session: (id: string) => void) => Promise<unknown>, background: boolean): Promise<boolean> {
    if (this.reading) return false;
    let ok: boolean | undefined;
    const marker = `krewbot-start-${randomToken(12)}`;
    const reading: NonNullable<LocalGate["reading"]> = {
      marker,
      background,
      abort: new AbortController(),
      done: (v: boolean) => void (ok ??= v),
    };
    this.reading = reading;
    if (background) this.yielding.set(reading.abort, undefined);
    try {
      await send(marker, (id) => void (reading.session = id));
    } catch (err) {
      log.warn("the shared start's turn failed", { error: String(err) });
    } finally {
      if (this.reading === reading) this.reading = undefined;
      if (ok === undefined) reading.abort.abort();
      this.yielding.delete(reading.abort);
    }
    if (ok) this.stale = false;
    return ok ?? false;
  }

  /** The hidden turn's call: the shared start is read (no reply written) and saved, and the turn gets an empty reply. */
  private async startCall(r: NonNullable<LocalGate["reading"]>, body: Record<string, unknown>): Promise<Response> {
    this.reading = undefined;
    const target = this.d.current();
    let ok = false;
    try {
      if (target && (target.start || target.omlx) && !target.ds4)
        ok = target.omlx ? await this.warmOmlx(target, body, r.abort.signal, r.background) : await this.readShared(target, r, body);
    } catch (err) {
      if (r.abort.signal.aborted) this.stale = true;
      else log.warn("couldn't read the shared start ahead", { error: String(err) });
    }
    r.done(ok);
    return emptyReply(body);
  }

  private async readShared(target: GateTarget, r: { background: boolean; abort: AbortController }, body: Record<string, unknown>) {
    const messages = (body.messages ?? []) as Array<{ role?: string }>;
    const system = messages.filter((m, i) => messages.slice(0, i + 1).every((x) => x.role === "system" || x.role === "developer"));
    const role = messages[system.length]?.role ?? "user";
    const tokens = await this.common(target, (v) => ({ ...body, messages: [...system, { role, content: v }] }));
    this.sharedTokens = tokens.length;
    const props = (await (await this.get(target, "/props")).json()) as { build_info?: string };
    await this.stamp(target, props.build_info ?? "");
    // The start's bytes (as tokens) and llama-server's build; the model and its settings are in target.start.
    const key = createHash("sha256")
      .update(JSON.stringify([target.start, props.build_info, tokens]))
      .digest("hex");
    const file = this.sharedFile(target)!;
    if (existsSync(file) && readText(this.sharedFile(target, "key")!) === key) return true;
    if (r.background && !(this.d.mayRead?.() ?? true)) {
      this.stale = true;
      return false;
    }
    this.use(target);
    // At setup chats wait for it: it goes as theirs. A re-read in the background gives way (D87).
    const slot = await this.acquire(!r.background, undefined, false, r.abort.signal);
    try {
      r.abort.signal.throwIfAborted();
      await this.evict(target, slot);
      await this.prefillTokens(target, slot, tokens, r.abort.signal);
      const tmp = `start-${target.start}.bin`;
      if (!(await this.slotAction(target, slot, "save", tmp))) return false;
      // One shared start kept: another model's (or settings') goes.
      mkdirSync(this.d.sharedDir!, { recursive: true });
      for (const f of readdirSync(this.d.sharedDir!)) rmSync(join(this.d.sharedDir!, f), { force: true });
      renameSync(join(this.d.slotsDir, tmp), file);
      writeFileSync(this.sharedFile(target, "key")!, key);
      log.info("read the shared start ahead", { tokens: tokens.length });
      return true;
    } finally {
      this.release(slot);
    }
  }

  /**
   * Reads `session`'s conversation (`body`: a chat request without its next message, e.g. a chat's start after its
   * summary) ahead. oMLX yields to any foreground turn. A llama.cpp turn waits for its own slot snapshot.
   * True when done. Never throws.
   */
  async prefill(session: string, body: Record<string, unknown>): Promise<boolean> {
    const target = this.d.current();
    if (!target || target.ds4 || (target.omlx && (this.busy || this.held || this.people))) return false;
    const abort = new AbortController();
    this.yielding.set(abort, session);
    const run = (async () => {
      this.use(target);
      const slot = await this.acquire(false, session, false, abort.signal, this.exclusive(target, body.messages));
      try {
        abort.signal.throwIfAborted();
        if (this.d.current() !== target) return false;
        if (target.omlx) return await this.readOmlx(target, body, abort.signal);
        // From the shared start: the conversation's old cache (before its summary) parts from the new one early.
        for (const other of this.slots) if (other.owner === session) other.owner = undefined;
        const checked = await this.stamp(target);
        await this.evict(target, slot);
        if (checked) await this.restoreShared(target, slot);
        this.slots[slot]!.owner = session;
        const messages = (body.messages ?? []) as unknown[];
        const tokens = await this.common(target, (v) => ({ ...body, messages: [...messages, { role: "user", content: v }] }));
        await this.prefillTokens(target, slot, tokens, abort.signal);
        const saved = await this.slotAction(target, slot, "save", fileOf(session));
        if (saved) this.checkReuse.set(session, { why: "read ahead", expected: tokens.length });
        return saved;
      } finally {
        this.release(slot);
      }
    })().catch((err: unknown) => {
      if (!abort.signal.aborted) log.warn("couldn't read a conversation ahead", { error: String(err) });
      return false;
    });
    this.prefilling.set(session, run);
    try {
      return await run;
    } finally {
      this.yielding.delete(abort);
      if (this.prefilling.get(session) === run) this.prefilling.delete(session);
    }
  }

  /** Last measured prefix reuse, never a promise that an SSD page is still resident. */
  lastReuse(session: string) {
    return this.d.current() === this.target ? this.reuse.get(session) : undefined;
  }

  cached(session: string): boolean | undefined {
    if (this.d.current()?.omlx || this.target?.omlx) {
      // A shared prefix hit cannot prove this session is resident. Keep its snapshot
      // while unknown so a restart can reuse matching SSD pages.
      return this.lastReuse(session)?.matched === 0 ? false : undefined;
    }
    return !!this.target?.ds4 || this.slots.some((s) => s.owner === session) || this.saved().includes(fileOf(session));
  }

  /** The conversation's last request on the stable context. */
  lastRequest(session: string, stable = false): Record<string, unknown> | undefined {
    return this.lastBodies.get(session) ?? (stable && this.target === this.d.current() ? this.sharedOmlx : undefined);
  }

  private remember(session: string, body: Record<string, unknown>) {
    this.lastBodies.delete(session);
    // Only the shared prefix is needed for post-summary hydration.
    this.lastBodies.set(session, { ...body, messages: instructions(body) });
    for (const k of this.lastBodies.keys())
      if (this.lastBodies.size > LAST_BODIES) {
        this.lastBodies.delete(k);
        this.reuse.delete(k);
      }
  }

  /** Per model loaded: whether its template thinks less with the retry's fields (lessThinking). */
  private readonly lessChecked = new WeakMap<GateTarget, Map<string, Promise<boolean>>>();

  /**
   * `body` asked again thinking least, when this model's engine and template think less that way; undefined when they
   * don't, so the retry would ask the same or think more (owner, 2026-12-25: no retry then). Templates differ: some have
   * no off switch, and llama-server then leaves the level out, so the template's own default applies (higher than the
   * list's, on some). So a short request is rendered by the model's own template, as a chat call would be (llama-server's
   * /apply-template, oMLX's /v1/tokenize): as asked, with the retry's fields, and with only the off switch. The retry
   * goes when it renders and differs, and either the switch changes the template or llama-server passes it "none" as a
   * level. Checked once per model and settings. ds4-server's models all turn thinking off; lamq takes it only at start.
   */
  async lessThinking(body: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    const target = this.d.current();
    if (!target || target.lamq) return undefined;
    if (target.ds4) return leastThinking(body, "ds4");
    const engine = target.omlx ? "omlx" : undefined;
    const key = JSON.stringify(thinkingFields(body));
    let checked = this.lessChecked.get(target);
    if (!checked) this.lessChecked.set(target, (checked = new Map()));
    let less = checked.get(key);
    if (!less) {
      less = this.checkLess(target, thinkingFields(body), engine).then(
        (v) => (log.info(v ? "a retry thinking least thinks less on this model" : "this model doesn't think less on a retry", {}), v),
      );
      checked.set(key, less);
      // An engine that didn't answer (a hiccup, a crash) says nothing about the template: checked again next time.
      less.catch((err: unknown) => {
        if (checked.get(key) === less) checked.delete(key);
        log.warn("couldn't check whether this model thinks less on a retry", { error: String(err) });
      });
    }
    return (await less.catch(() => false)) ? leastThinking(body, engine) : undefined;
  }

  /**
   * `body`'s prompt in tokens as the loaded model reads it: rendered by its own template and counted by its tokenizer
   * (llama-server's /apply-template and /tokenize, oMLX's /v1/tokenize). Undefined when it can't be known here: no model
   * loaded, ds4-server or lamq (neither counts for us), or the engine didn't answer.
   */
  async promptTokens(body: Record<string, unknown>, signal?: AbortSignal): Promise<number | undefined> {
    const target = this.d.current();
    if (!target || target.lamq || target.ds4) return undefined;
    const json = async (res: Response) => {
      if (res.ok) return (await res.json()) as Record<string, unknown>;
      await res.body?.cancel();
      return undefined;
    };
    try {
      if (target.omlx) {
        const count = (await json(await this.post(target, "/v1/tokenize", { ...body, model: target.omlx.id }, signal)))?.count;
        return Number.isSafeInteger(count) && (count as number) >= 0 ? (count as number) : undefined;
      }
      const { stream: _s, ...asked } = body;
      const prompt = (await json(await this.post(target, "/apply-template", asked, signal)))?.prompt;
      if (typeof prompt !== "string") return undefined;
      const tokens = (await json(await this.post(target, "/tokenize", { content: prompt, add_special: true, parse_special: true }, signal)))
        ?.tokens;
      return Array.isArray(tokens) ? tokens.length : undefined;
    } catch {
      return undefined;
    }
  }

  private async checkLess(target: GateTarget, asked: Record<string, unknown>, engine: string | undefined): Promise<boolean> {
    const messages = [{ role: "user", content: "Hello." }];
    // The rendered prompt; undefined: the template refused these fields (a 4xx). Anything else throws: no answer.
    const render = async (b: Record<string, unknown>): Promise<string | undefined> => {
      const res = target.omlx
        ? await this.post(
            target,
            "/v1/tokenize",
            { model: target.omlx.id, messages, add_generation_prompt: true, chat_template_kwargs: omlxKwargs(b) },
            AbortSignal.timeout(30_000),
          )
        : await this.post(target, "/apply-template", { messages, ...b }, AbortSignal.timeout(30_000));
      if (res.status >= 400 && res.status < 500) return undefined;
      if (!res.ok) throw new Error(`the engine answered ${res.status}`);
      const out = (await res.json()) as { prompt?: string; tokens?: number[] };
      if (out.prompt === undefined && !Array.isArray(out.tokens)) throw new Error("no prompt rendered");
      return JSON.stringify(out.prompt ?? out.tokens);
    };
    const kwargs = (asked.chat_template_kwargs as Record<string, unknown> | undefined) ?? {};
    const [as, least, off] = await Promise.all([
      render(asked),
      render(thinkingFields(leastThinking(asked, engine))),
      render({ ...asked, chat_template_kwargs: { ...kwargs, enable_thinking: false } }),
    ]);
    if (as === undefined) throw new Error("the request as asked didn't render");
    if (least === undefined || least === as) return false;
    // The off switch changes the template (or it refuses the switch with the level it's given: it reads it).
    if (off !== as) return true;
    if (target.omlx) return false;
    const res = await this.get(target, "/props");
    if (!res.ok) throw new Error(`the engine answered ${res.status}`);
    const props = (await res.json()) as { chat_template_caps?: { reasoning_effort_levels?: string[] } };
    return !!props.chat_template_caps?.reasoning_effort_levels?.includes("none");
  }

  /**
   * The tokens every request built by `vary` shares: rendered by the model's own template (/apply-template, as a chat
   * call is) with next messages that start differently, tokenized as llama-server does, cut where they part. A cut
   * mid-template or mid-word would differ from a real chat's tokens, so the next messages start with a letter, a newline
   * and a space.
   */
  private async common(target: GateTarget, vary: (next: string) => Record<string, unknown>): Promise<number[]> {
    const all = await Promise.all(
      ["A", "\n", " 1"].map(async (v) => {
        const { stream: _s, ...b } = vary(v);
        const { prompt } = (await (await this.post(target, "/apply-template", b)).json()) as { prompt: string };
        const res = await this.post(target, "/tokenize", { content: prompt, add_special: true, parse_special: true });
        return ((await res.json()) as { tokens: number[] }).tokens;
      }),
    );
    const first = all[0]!;
    let n = 0;
    while (n < first.length && all.every((t) => t[n] === first[n])) n++;
    if (!n) throw new Error("no shared start");
    return first.slice(0, n);
  }

  /** Reads `tokens` into `slot` and writes nothing (n_predict 0): the cache ends exactly there, where sliding-window
   *  and hybrid models keep their last checkpoint. */
  private async prefillTokens(target: GateTarget, slot: number, tokens: number[], signal: AbortSignal) {
    const res = await this.post(target, "/completion", { prompt: tokens, n_predict: 0, id_slot: slot, cache_prompt: true }, signal);
    if (!res.ok) throw new Error(`prefill: ${res.status}`);
    await res.body?.cancel();
  }

  private post(target: GateTarget, path: string, body: unknown, signal?: AbortSignal) {
    return this.forward(target, path, "POST", JSON.stringify(body), signal);
  }

  private get(target: GateTarget, path: string) {
    return this.forward(target, path, "GET", undefined);
  }

  private disk(): { free: number; total: number } {
    if (this.d.disk) return this.d.disk();
    try {
      const s = statfsSync(this.d.slotsDir);
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    } catch {
      return { free: 0, total: 0 };
    }
  }

  /**
   * The saved caches (each conversation's and the shared start) were written by this model and llama-server build, else
   * they go before any is restored: another build may read an old file without an error and continue from wrong state.
   * The stamp is kept beside the caches' folder. `build`: /props' build_info, when the caller has it. False: the build
   * couldn't be asked (nothing is removed and nothing may be restored; the next call asks again).
   */
  private stamp(target: GateTarget, build?: string): Promise<boolean> {
    if (!target.cache) return Promise.resolve(true);
    if (this.stamping?.target !== target) {
      const check = this.checkStamp(target, target.cache, build).then((ok) => {
        if (!ok && this.stamping?.check === check) this.stamping = undefined;
        return ok;
      });
      this.stamping = { target, check };
    }
    return this.stamping.check;
  }

  private async checkStamp(target: GateTarget, cache: string, build?: string): Promise<boolean> {
    if (build === undefined) {
      const props = await this.forward(target, "/props", "GET", undefined, AbortSignal.timeout(5000))
        .then((r) => (r.ok ? (r.json() as Promise<{ build_info?: string }>) : undefined))
        .catch(() => undefined);
      if (!props) return false;
      build = props.build_info ?? "";
    }
    const now = JSON.stringify([cache, build]);
    const file = `${this.d.slotsDir}.key`;
    if (readText(file) === now) return true;
    const old = this.saved().filter((f) => f.endsWith(".bin"));
    for (const f of old) rmSync(join(this.d.slotsDir, f), { force: true });
    if (this.d.sharedDir) rmSync(this.d.sharedDir, { recursive: true, force: true });
    try {
      writeFileSync(file, now);
    } catch (err) {
      log.warn("couldn't keep the saved caches' stamp", { error: String(err) });
    }
    if (old.length) log.info("saved caches cleared: another model or llama-server build wrote them", { files: old.length });
    return true;
  }

  private saved(): string[] {
    try {
      return readdirSync(this.d.slotsDir);
    } catch {
      return [];
    }
  }

  /** Keeps the most recently used caches within the budget (each can be a GiB), the newest always; off the stable
   *  context, the SAVED_MAX most recent. */
  private prune() {
    if (!(this.d.stable?.() ?? false)) {
      const files = this.saved()
        .map((f) => ({ f, at: statSync(join(this.d.slotsDir, f)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
      for (const { f } of files.slice(SAVED_MAX)) rmSync(join(this.d.slotsDir, f), { force: true });
      return;
    }
    const budget = Math.min(SAVED_MAX_BYTES, this.disk().total * 0.05);
    const files = this.saved()
      .flatMap((f) => {
        try {
          const s = statSync(join(this.d.slotsDir, f));
          return [{ f, at: s.mtimeMs, size: s.size }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.at - a.at);
    let used = 0;
    for (const [i, { f, size }] of files.entries()) if ((used += size) > budget && i > 0) rmSync(join(this.d.slotsDir, f), { force: true });
  }

  /** Admit a large paste before the engine persists it. The final request still has its exact check. */
  async promptFit(session: string | undefined, prompt: string, used: number, signal: AbortSignal): Promise<"fit" | "compact" | "split"> {
    const target = await this.waitForModel(signal);
    if (!target.omlx) return "fit";
    const { id, context } = target.omlx;
    const prefix = (session ? this.lastBodies.get(session) : undefined) ?? this.sharedOmlx;
    const count = async (messages: unknown[], tools: unknown = undefined) => {
      const r = await this.post(target, "/v1/tokenize", { model: id, messages, tools }, signal);
      if (!r.ok) {
        await r.body?.cancel();
        throw new Error("Couldn't check the message length. Try again.");
      }
      const { count } = (await r.json()) as { count: number };
      if (!Number.isSafeInteger(count) || count < 0) throw new Error("Couldn't check the message length. Try again.");
      return count;
    };
    const input = [{ role: "user", content: prompt }];
    const incoming = await count(input);
    // Allow room for the turn notes, chat framing and an answer.
    const limit = context - 1024;
    if (incoming >= limit) return "split";
    if (session && used > 0 && incoming + used < limit) return "fit";
    if (prefix && (await count([...instructions(prefix), ...input], prefix.tools)) >= limit) return "split";
    return session && used > 0 ? "compact" : "fit";
  }

  private async omlxChat(target: GateTarget, body: Record<string, unknown>, signal: AbortSignal) {
    const { id, context } = target.omlx!;
    const request = { ...body, model: id };
    const tokens = await this.post(target, "/v1/tokenize", request, signal);
    if (!tokens.ok) return tokens;
    const { count } = (await tokens.json()) as { count: number };
    if (!Number.isSafeInteger(count) || count < 0 || count >= context)
      return Response.json(
        { error: { message: CONTEXT_EXCEEDED, type: "invalid_request_error", code: "context_length_exceeded" } },
        { status: 400 },
      );
    const requested = body.max_tokens ?? body.max_completion_tokens ?? 8192;
    if (typeof requested !== "number" || !Number.isSafeInteger(requested) || requested <= 0) return modelError("Invalid output length.");
    // A summary's retry gets its longer answer: with the prompt it still ends within the context, as a full reply does.
    const max = Math.min(requested === SUMMARY_RETRY_TOKENS ? requested : 8192, context - count, requested);
    const chat: Record<string, unknown> = {
      ...request,
      max_tokens: max,
      return_progress: !!body.stream,
      ...(body.stream ? { stream_options: { include_usage: true } } : {}),
    };
    delete chat.max_completion_tokens;
    return this.post(target, "/v1/chat/completions", chat, signal);
  }

  private async readOmlx(target: GateTarget, body: Record<string, unknown>, signal: AbortSignal) {
    const { stream_options: _, ...request } = body;
    const response = await this.omlxChat(target, { ...request, stream: false, max_tokens: 1 }, signal);
    // oMLX starts its HTTP 200 early and sends whitespace to keep a long prefill alive.
    // Releasing the reader at the headers cancels the very work the hidden turn requested.
    const result = (await response.json()) as {
      choices?: unknown[];
      error?: unknown;
      usage?: { prompt_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    };
    if (!response.ok || result.error || !result.choices?.length) return false;
    // Two different endings let oMLX save the shared prefix between block boundaries.
    // Skip the second read when the first already hit the cache or a person is waiting.
    const prompt = result.usage?.prompt_tokens;
    const matched = result.usage?.prompt_tokens_details?.cached_tokens;
    if (signal.aborted) return false;
    if (prompt === undefined || matched === undefined || prompt - matched < 512 || this.people) return true;
    const messages = body.messages as { role: string; content: string }[];
    const last = messages.at(-1);
    if (last?.role !== "user" || typeof last.content !== "string") return true;
    // Leave room for the checkpoint footer and chat template beyond oMLX's 512-token minimum.
    const content =
      last.content === "."
        ? "A"
        : prompt - matched >= 576
          ? last.content.replace(/\n<\/summary>\n<\/conversation-checkpoint>$/, " …\n</summary>\n</conversation-checkpoint>")
          : last.content;
    if (content === last.content) return true;
    const second = await this.omlxChat(
      target,
      { ...request, messages: [...messages.slice(0, -1), { ...last, content }], stream: false, max_tokens: 1 },
      signal,
    );
    const warmed = (await second.json()) as typeof result;
    return second.ok && !warmed.error && !!warmed.choices?.length;
  }

  private async warmOmlx(target: GateTarget, body: Record<string, unknown>, signal: AbortSignal, background: boolean) {
    if (background && (signal.aborted || this.held || this.people || this.busy)) return false;
    const memory = this.d.stable?.() ? this.d.warmMemory?.() : undefined;
    const messages =
      memory === undefined ? (body.messages as unknown[]).slice(0, -1) : [...instructions(body), { role: "user", content: memory }];
    this.use(target);
    if (memory !== undefined) this.sharedOmlx = { ...body, messages: instructions(body) };
    const slot = await this.acquire(!background, undefined, false, signal, this.exclusive(target, messages));
    try {
      return await this.readOmlx(target, { ...body, messages: [...messages, { role: "user", content: "." }] }, signal);
    } finally {
      this.release(slot);
    }
  }

  private forward(target: GateTarget, path: string, method: string, body: string | undefined, signal?: AbortSignal) {
    return fetch(`${target.url}${path}`, {
      method,
      redirect: "error",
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
    for (const [abort, owner] of this.yielding) if (owner === session) abort.abort();
    this.lastBodies.delete(session);
    this.reuse.delete(session);
    this.checkReuse.delete(session);
    rmSync(join(this.d.slotsDir, fileOf(session)), { force: true });
    for (const s of this.slots) if (s.owner === session) s.owner = undefined;
  }

  /** The slot caches are llama-server's: a new one (another model) starts without them. */
  forget() {
    this.sharedOmlx = undefined;
    this.reuse.clear();
    this.lastBodies.clear();
    this.checkReuse.clear();
    for (const f of this.saved()) rmSync(join(this.d.slotsDir, f), { recursive: true, force: true });
    for (const s of this.slots) s.owner = undefined;
  }
}

function instructions(body: Record<string, unknown>) {
  const messages = (body.messages ?? []) as Array<{ role?: string }>;
  const end = messages.findIndex((m) => m.role !== "system" && m.role !== "developer");
  return messages.slice(0, end < 0 ? messages.length : end);
}

/** A slot file per conversation: llama-server accepts plain names only. */
const fileOf = (session: string) => `${session.replace(/[^\w-]/g, "_")}.bin`;

function readText(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** An empty answer (streamed when asked): the hidden turn that read the shared start ends with it. */
function emptyReply(body: Record<string, unknown>): Response {
  const base = { id: "krewbot-start", created: Math.floor(Date.now() / 1000), model: String(body.model ?? "") };
  const choice = { index: 0, finish_reason: "stop" };
  if (!body.stream)
    return Response.json({ ...base, object: "chat.completion", choices: [{ ...choice, message: { role: "assistant", content: "" } }] });
  const chunk = { ...base, object: "chat.completion.chunk", choices: [{ ...choice, delta: { role: "assistant", content: "" } }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

/**
 * Our words, as a request error OpenCode doesn't retry (400): retrying wouldn't help, and the turn ends with them.
 */
export function modelError(message: string): Response {
  return Response.json({ error: { message, type: "invalid_request_error" } }, { status: 400 });
}

/** What a text-only model reads in place of an image (a browser screenshot, a photo in the chat). */
export const IMAGE_LEFT_OUT =
  "[An image was here, left out: the model on this Mac reads text only and can't see pictures. Tell the person so plainly if they asked about it; read the page's text or ask them instead.]";

/**
 * A model without vision (llama-server without its mmproj, ds4-server without its encoder, most model servers)
 * refuses a whole call with an image in it: one screenshot in a chat would fail every later call. Each image part of
 * a chat call's messages becomes a short note.
 */
export function withoutImages(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.messages)) return body;
  let changed = false;
  const messages = (body.messages as Array<Record<string, unknown>>).map((m) => {
    if (!m || !Array.isArray(m.content)) return m;
    const content = (m.content as Array<Record<string, unknown>>).map((p) => {
      if (!isImagePart(p)) return p;
      changed = true;
      return { type: "text", text: IMAGE_LEFT_OUT };
    });
    return { ...m, content };
  });
  return changed ? { ...body, messages } : body;
}

/**
 * One server-sent event of a streamed answer: the tokens of its prompt read so far (-1 when it doesn't say) while it
 * only reports reading, undefined once it carries anything else (text, reasoning, a tool call, the end, usage).
 */
export function readingProgress(event: string): number | undefined {
  const data = event
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .join("");
  if (!data) return -1;
  if (data === "[DONE]") return undefined;
  let o: {
    choices?: Array<{ finish_reason?: unknown; delta?: { content?: unknown; reasoning_content?: unknown; tool_calls?: unknown[] } }>;
    usage?: unknown;
    error?: unknown;
    prompt_progress?: { processed?: number };
  };
  try {
    o = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (o.usage || o.error) return undefined;
  for (const c of o.choices ?? []) {
    const d = c.delta ?? {};
    if (c.finish_reason || d.content || d.reasoning_content || d.tool_calls?.length) return undefined;
  }
  return typeof o.prompt_progress?.processed === "number" ? o.prompt_progress.processed : -1;
}

/**
 * The template's kwargs oMLX renders a request with: an API reasoning effort goes in as the level when the kwargs name
 * none, and "none"/"off" also turn the switch off (oMLX's merge_reasoning_effort_chat_template_kwargs).
 */
function omlxKwargs(b: Record<string, unknown>): Record<string, unknown> {
  const kw = { ...((b.chat_template_kwargs as Record<string, unknown> | undefined) ?? {}) };
  const e = b.reasoning_effort;
  if (typeof e !== "string") return kw;
  if ((e === "none" || e === "off") && !("reasoning_effort" in kw)) kw.enable_thinking ??= false;
  kw.reasoning_effort ??= e;
  return kw;
}

/** A request's thinking fields (what the template and llama-server read of it). */
function thinkingFields(b: Record<string, unknown>) {
  return {
    ...(b.reasoning_effort !== undefined ? { reasoning_effort: b.reasoning_effort } : {}),
    ...(b.chat_template_kwargs ? { chat_template_kwargs: b.chat_template_kwargs } : {}),
  };
}

/** The call itself turns thinking off (the summary's lowest-reasoning call, a call that asks for none). */
function thinkingOff(body: Record<string, unknown>) {
  const kwargs = body.chat_template_kwargs as { enable_thinking?: unknown } | undefined;
  return kwargs?.enable_thinking === false || body.think === false || body.reasoning_effort === "none";
}

function memoryRefusal(value: unknown) {
  const error = (value as { error?: { code?: unknown; omlx_code?: unknown } } | null)?.error;
  const code = error?.omlx_code ?? error?.code;
  return code === "prefill_memory_aborted" || code === "prefill_memory_exceeded";
}
