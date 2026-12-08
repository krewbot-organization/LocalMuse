// "Run on this Mac" (provider mac-local): the model's download, its llama-server, and what Settings → Model shows
// (ServerInfo.localModel). Nothing here ever reaches a cloud model: while the model downloads or loads, model calls
// wait (runtime/local/gate.ts), and turns are answered once it's ready.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../../core/log.ts";
import { RpcError } from "../../core/errors.ts";
import { VERSION } from "../../core/version.ts";
import type { LocalModelInfo } from "../../protocol/models.ts";
import { download, LowDiskError, sha256File, WordsError } from "./download.ts";
import { LocalGate, type GateTarget } from "./gate.ts";
import { startLlama, stopLeftover, type Loaded } from "./llama-server.ts";
import { LocalModelCatalog, manifestUrl } from "./manifest.ts";
import {
  advised,
  BUILT_IN,
  CONTEXT_CHOICES,
  fits,
  hardware,
  localModels,
  MIN_MEMORY_GB,
  modelUrl,
  recommended,
  SMALL_MAC_MIN_MEMORY_GB,
  SMALL_MAC_UNAVAILABLE,
  UNAVAILABLE,
  type Hardware,
  type LocalModelSpec,
  type ModelList,
} from "./models.ts";

const log = logger("local-model");
/** Unloaded after this long without model calls, when it isn't kept loaded. */
export const UNLOAD_AFTER_MS = 10 * 60_000;
/** A second crash within this long isn't restarted: the turn says so. */
const CRASH_WINDOW_MS = 10 * 60_000;
export const OUT_OF_MEMORY = "The model on this Mac ran out of memory.";
export const NO_ROOM_FOR_CONTEXT = "Needs more memory on this Mac";
export const NO_ROOM = "There isn't enough free disk space for the model. Free some space, then try again.";
export const DISK_FILLED = "The disk ran out of space while downloading the model. Free some space, then try again.";
export const UNREACHABLE = "Couldn't reach the model's download server. It tries again with your next message.";
export const MODEL_STOPPED = "The model on this Mac stopped. It starts again with your next message.";
/** The model or its context length doesn't fit this Mac's memory (settings.json changed by hand, or a new list). */
export const tooBig = (name: string) =>
  `${name} needs more memory than this Mac has for it. Choose a smaller model or context length in Settings → Model.`;
/** Its file's SHA-256 was revoked by the model list: it never runs again. */
export const withdrawn = (name: string) => `${name} was withdrawn and can't run. Choose another model in Settings → Model, then delete it.`;
/** Only a model chosen (in Settings → Model or settings.json) is downloaded: one a list changed under it isn't. */
export const notDownloaded = (name: string) => `${name} isn't downloaded. Choose it in Settings → Model to download it.`;

export interface LocalModelDeps {
  dataDir: string;
  /** Where llama-server's sandbox profile goes; undefined runs it unsandboxed (not macOS, tests). */
  runDir?: string;
  runsOn(): "mac" | "hosted" | "server";
  /** mac-local is the chosen provider. */
  active(): boolean;
  /** The chosen model's id (settings.json model.model); empty: this Mac's pick. */
  modelId(): string | undefined;
  keepLoaded(): boolean;
  /** settings.json localModel.context: tokens per conversation. */
  context(): number;
  /** Something ServerInfo shows changed (progress at most about once a second). */
  changed(): void;
  /** The smallMacLocalModels alpha is on: 16 and 24 GB Macs can pick it too. Read at every check. */
  smallMacs?(): boolean;
  /** The bundled llama-server, if this build has one. */
  binary?: string;
  hardware?: Hardware;
  first(session: string | undefined): boolean;
  activity(session: string | undefined, waiting: boolean): void;
  now?(): number;
  /** This Mac's update channel (dev, beta or prod): its model manifest is read. None: the built-in list only. */
  channel?: string;
  /** The manifest's signing key (tests); the ones compiled in otherwise. */
  manifestKey?: string;
  appVersion?: string;
  fetch?: typeof fetch;
}

type State = LocalModelInfo["state"];

export class LocalModel {
  readonly gate: LocalGate;
  private readonly hw: Hardware;
  private readonly dir: string;
  private state: State = "idle";
  private error?: string;
  private progress?: NonNullable<LocalModelInfo["download"]> & { startedAt: number; startedFrom: number };
  private loaded?: { spec: LocalModelSpec; context: number; llama: Loaded; target: GateTarget };
  /** The model and context being got ready, and how to stop it (another one chosen, or none). */
  private pending?: { key: string; abort: AbortController; promise: Promise<GateTarget> };
  private lastCrash = 0;
  /** A shorter context length waits for the long chats' summaries (localModel.setContext); or why it didn't apply. */
  contextChange: { summarizing?: boolean; error?: string } = {};

  setContextChange(c: { summarizing?: boolean; error?: string }) {
    this.contextChange = c;
    this.d.changed();
  }
  private lastUsed = 0;
  private stopping = new WeakSet<Loaded>();
  private stopped = new WeakSet<GateTarget>();
  private timer: ReturnType<typeof setInterval>;
  private readonly catalog: LocalModelCatalog;

  constructor(private readonly d: LocalModelDeps) {
    this.hw = d.hardware ?? hardware();
    this.dir = join(d.dataDir, "models");
    this.catalog = new LocalModelCatalog({
      dir: this.dir,
      builtIn: BUILT_IN,
      appVersion: d.appVersion ?? VERSION,
      channel: d.channel,
      // Only a Mac that can run the model (or has it chosen) reads the list: elsewhere the built-in one is all there
      // is to show.
      url: () => (d.active() || this.canRun() ? manifestUrl(d.channel) : undefined),
      ...(d.manifestKey ? { publicKeys: [d.manifestKey] } : {}),
      downloaded: (m) => existsSync(this.file(m)) || existsSync(`${this.file(m)}.part`),
      inUse: () => (d.active() ? this.chosenId() : undefined),
      // A Mac on its pick with no model named: the pick it had is the one it keeps (a new one is offered).
      beforeUpdate: () => this.pin(),
      changed: () => {
        // A newer list revoked the loaded model's file: it stops now.
        if (this.loaded && this.revoked(this.loaded.spec)) this.unload();
        d.changed();
      },
      ...(d.fetch ? { fetch: d.fetch } : {}),
    });
    // The first launch with the manifest: a Mac on its pick took it as KrewBot's (the apps never asked otherwise).
    if (!this.catalog.existed && d.active() && d.modelId() && d.modelId() === this.pick()?.id) this.catalog.setDefault(d.modelId());
    this.pin();
    this.noteSettings();

    this.gate = new LocalGate({
      ready: () => this.ready(),
      current: () => this.loaded?.target,
      crashed: (t) => this.crashed(t),
      first: d.first,
      activity: d.activity,
      slotsDir: join(this.dir, "slots"),
      used: () => {
        this.lastUsed = this.now();
        if (this.loaded && this.state === "loading") this.set("ready");
      },
    });
    // One a killed run left behind holds the memory a new one needs.
    stopLeftover(join(this.dir, "llama-server.pid"), join(this.dir, "slots"));
    this.timer = setInterval(() => this.idleCheck(), 60_000);
    this.timer.unref?.();
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  /** An Apple Silicon Mac with the memory to run a model (the runtime aside). */
  private canRun(): boolean {
    const min = (this.d.smallMacs?.() ?? false) ? SMALL_MAC_MIN_MEMORY_GB : MIN_MEMORY_GB;
    return this.d.runsOn() === "mac" && this.hw.appleSilicon && this.hw.memoryGB >= min;
  }

  /** Why this server can't run a model itself, or undefined when it can. */
  unavailable(): string | undefined {
    const small = this.d.smallMacs?.() ?? false;
    if (!this.canRun()) return small ? SMALL_MAC_UNAVAILABLE : UNAVAILABLE;
    if (!this.d.binary) return "This build of KrewBot doesn't include the local model runtime.";
    return undefined;
  }

  private list(): ModelList {
    return localModels(this.catalog.list());
  }

  private models() {
    return this.list().models;
  }

  /** This Mac's pick from the list in use (never a revoked file). */
  private pick() {
    const list = this.list();
    return recommended({ ...list, models: list.models.filter((m) => !list.revoked?.includes(m.sha256)) }, this.hw);
  }

  /** The chosen model's id: settings.json model.model, or with none named the pick this Mac was given. */
  private chosenId(): string | undefined {
    return this.d.modelId() || this.catalog.default;
  }

  /** Run on this Mac chosen with no model named and no pick saved yet: this Mac's pick now is the one it keeps. */
  private pin() {
    if (this.d.active() && !this.d.modelId() && !this.catalog.default) {
      const pick = this.pick();
      if (pick) this.catalog.setDefault(pick.id);
    }
  }

  /**
   * settings.json chose Run on this Mac (or a model of it) in a way not taken yet: set up by editing the file, or
   * model.model edited by hand. That's the person's choice, as in Settings → Model: the named model's file (or with
   * none named, this Mac's pick now, which it then stays on) may download. A later list never chooses anything.
   */
  private noteSettings() {
    if (!this.d.active()) return;
    const named = this.d.modelId() ?? "";
    if (this.catalog.settingsSeen === named) return;
    if (!named) {
      const pick = this.pick();
      if (pick) this.catalog.setDefault(pick.id);
    }
    const m = this.current();
    if (m && !this.revoked(m)) this.catalog.approve(m.sha256);
    this.catalog.settingsSeen = named;
  }

  /** The model to run: the chosen one, else this Mac's pick. */
  current(): LocalModelSpec | undefined {
    const id = this.chosenId();
    return (id && this.models().find((m) => m.id === id)) || this.pick();
  }

  /**
   * A newer pick for this Mac than the model in use, when that one was KrewBot's earlier pick (never picked by hand,
   * or none named): offered in Settings → Model with Switch, never switched to on its own (it would download unasked).
   */
  private newPick(): LocalModelSpec | undefined {
    const pick = this.pick();
    const id = this.chosenId();
    if (!pick || !id || id !== this.catalog.default || pick.id === id) return undefined;
    return fits(pick, this.hw, this.d.context()) ? pick : undefined;
  }

  /** Reads the channel's model manifest now, then once a day. */
  start() {
    this.catalog.start();
  }

  /** Reads the channel's model manifest now; false: it couldn't (tried again soon). */
  refreshList() {
    return this.catalog.refresh();
  }

  /** settings.setModel saved `id`: KrewBot's pick (none named) or one picked by hand, which is never offered another. */
  chosen(id: string, byHand: boolean) {
    this.catalog.setDefault(byHand ? undefined : id);
  }

  private file(m: LocalModelSpec) {
    return join(this.dir, m.file);
  }

  info(): LocalModelInfo {
    const reason = this.unavailable();
    const pick = this.pick();
    const newPick = reason ? undefined : this.newPick();
    return {
      available: !reason,
      // Only this Mac's reason: the apps grey the option with it. Without the runtime they don't show it.
      ...(reason === UNAVAILABLE || reason === SMALL_MAC_UNAVAILABLE ? { reason } : {}),
      memoryGB: this.hw.memoryGB,
      ...(pick && !reason ? { recommended: pick.id } : {}),
      ...(newPick ? { newRecommended: newPick.id } : {}),
      models: this.models().map((m) => ({
        id: m.id,
        name: m.name,
        sizeBytes: m.sizeBytes,
        minMemoryGB: m.minMemoryGB,
        downloaded: existsSync(this.file(m)),
        fits: fits(m, this.hw, this.d.context()),
        advised: advised(m, this.hw),
        ...(m.note ? { note: m.note } : {}),
      })),
      state: this.state,
      ...(this.progress ? { download: { ...withoutStart(this.progress) } } : {}),
      keepLoaded: this.d.keepLoaded(),
      context: this.d.context(),
      // The choices the model in use leaves room for on this Mac (a model server's are all fine).
      contexts: CONTEXT_CHOICES.map((tokens) => ({ tokens, fits: !pick || fits(this.current() ?? pick, this.hw, tokens) })),
      ...(this.contextChange.summarizing ? { summarizing: true } : {}),
      ...(this.contextChange.error ? { contextError: this.contextChange.error } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  /**
   * Settings → Model picked "Run on this Mac" (or another of its models): checked, and its download and load
   * started without waiting. Returns the model's id (the Mac's pick when none was given).
   */
  choose(id: string | undefined): string {
    const reason = this.unavailable();
    if (reason) throw RpcError.conflict(reason);
    const m = id ? this.models().find((x) => x.id === id) : this.pick();
    if (!m) throw RpcError.invalidParams(id ? `There's no model named ${id} to run on this Mac` : UNAVAILABLE);
    if (!fits(m, this.hw, this.d.context()))
      throw RpcError.conflict(`${m.name} is too big for this Mac's memory: it would freeze the Mac.`);
    if (this.revoked(m)) throw RpcError.conflict(withdrawn(m.name));
    // Chosen by the person: the one download that may start (none starts on its own).
    this.catalog.approve(m.sha256);
    return m.id;
  }

  /** A context length for the model in use on this Mac: refused when it doesn't leave room in memory. */
  checkContext(tokens: number) {
    const m = this.current();
    if (m && !fits(m, this.hw, tokens)) throw RpcError.conflict(NO_ROOM_FOR_CONTEXT);
  }

  /** The chosen model changed, or it was chosen: start getting it ready (its download, then its load). */
  prepare() {
    this.noteSettings();
    if (!this.d.active() || this.unavailable()) return;
    void this.ready().catch(() => {});
  }

  /**
   * The smallMacLocalModels alpha was switched. Off on a Mac it no longer allows: the model stops, as on a Mac that
   * never could run one (calls then fail with unavailable()'s reason). On while it's the chosen model: it gets ready.
   */
  availabilityChanged() {
    if (this.unavailable()) this.leave();
    else {
      this.prepare();
      // Not read while this Mac couldn't run a model.
      void this.catalog.refresh();
    }
    this.d.changed();
  }

  /** llama-server for the current model, once downloaded, checked and loaded. Shared by every waiting call. */
  ready(): Promise<GateTarget> {
    const m = this.current();
    if (this.loaded && this.loaded.spec.id === m?.id && this.loaded.context === this.d.context())
      return Promise.resolve(this.loaded.target);
    // Another model or context than the one being got ready: that one's download or load stops first.
    const key = `${m?.id}@${this.d.context()}`;
    if (this.pending?.key !== key || this.pending.abort.signal.aborted) {
      const before = this.pending;
      before?.abort.abort();
      const abort = new AbortController();
      const next = {
        key,
        abort,
        promise: (before?.promise.catch(() => {}) ?? Promise.resolve())
          .then(() => this.getReady(abort.signal))
          .finally(() => {
            if (this.pending === next) this.pending = undefined;
          }),
      };
      this.pending = next;
    }
    const p = this.pending;
    // Calls waiting for the one stopped wait for the one chosen instead.
    return p.promise.catch((err: unknown) => {
      if (p.abort.signal.aborted && this.d.active()) return this.ready();
      throw err;
    });
  }

  /** Not the chosen provider any more: its download or load stops, it unloads, and its error goes. */
  leave() {
    this.pending?.abort.abort();
    this.unload();
    // Its error isn't the model in use's: Settings would show it under your model server.
    this.error = undefined;
    if (this.state === "error") this.set("idle");
  }

  private async getReady(signal: AbortSignal): Promise<GateTarget> {
    signal.throwIfAborted();
    const reason = this.unavailable();
    if (reason) throw new Error(reason);
    if (!this.d.active()) throw new Error("Run on this Mac isn't the chosen model.");
    const m = this.current();
    if (!m) throw new Error(UNAVAILABLE);
    const context = this.d.context();
    this.noteSettings();
    // Before anything is downloaded or stopped: what can't run here never starts.
    if (this.revoked(m) || !fits(m, this.hw, context) || (!existsSync(this.file(m)) && !this.mayDownload(m))) {
      this.error = this.revoked(m) ? withdrawn(m.name) : !fits(m, this.hw, context) ? tooBig(m.name) : notDownloaded(m.name);
      log.warn("the model can't get ready", { model: m.id, error: this.error });
      this.set("error");
      throw new Error(this.error);
    }
    const old = this.loaded;
    if (old && (old.spec.id !== m.id || old.context !== context)) {
      // Another model or context: a reply being written on the old one ends first (new calls wait), then
      // llama-server starts again, without the old one's slot caches.
      this.gate.hold(true);
      try {
        while (this.loaded === old && this.gate.running) {
          signal.throwIfAborted();
          await Bun.sleep(100);
        }
      } finally {
        this.gate.hold(false);
      }
      signal.throwIfAborted();
      this.unload();
      this.gate.forget();
    }
    this.error = undefined;
    let downloading = false;
    try {
      mkdirSync(this.dir, { recursive: true });
      downloading = !existsSync(this.file(m));
      if (downloading) await this.download(m, signal);
      downloading = false;
      this.set("loading");
      // Checked before every load: a changed file never runs.
      const sum = await sha256File(this.file(m));
      signal.throwIfAborted();
      if (sum !== m.sha256) {
        rmSync(this.file(m), { force: true });
        this.catalog.unapprove(m.sha256);
        throw new WordsError("The model file was damaged, so it was deleted. Choose the model again to download it.");
      }
      const llama = await startLlama({
        binary: this.d.binary!,
        model: m,
        context,
        file: this.file(m),
        slotsDir: join(this.dir, "slots"),
        runDir: this.d.runDir,
        pidFile: join(this.dir, "llama-server.pid"),
      });
      if (signal.aborted) {
        llama.stop();
        signal.throwIfAborted();
      }
      const target = { url: llama.url, key: llama.key, slots: m.slots };
      this.loaded = { spec: m, context, llama, target };
      this.lastUsed = this.now();
      void llama.exited.then(() => {
        if (this.stopping.has(llama) || this.loaded?.llama !== llama) return;
        // Crashed: the next call loads it again (once silently: crashed()).
        this.loaded = undefined;
        this.set("idle");
      });
      // A call waited for the load: it first reads KrewBot's whole prompt (minutes on a base chip), so the chat's
      // card says the model is loading until that call is done.
      this.set(this.gate.busy ? "loading" : "ready");
      return target;
    } catch (err) {
      if (signal.aborted) {
        this.set("idle");
        throw err;
      }
      // Our words, never a raw error (that one goes to the log).
      log.warn("the model couldn't get ready", { error: String(err) });
      this.error =
        err instanceof LowDiskError
          ? NO_ROOM
          : err instanceof WordsError
            ? err.message
            : (err as { code?: unknown }).code === "ENOSPC"
              ? DISK_FILLED
              : downloading
                ? UNREACHABLE
                : MODEL_STOPPED;
      this.set("error");
      throw new Error(this.error, { cause: err });
    }
  }

  /** Its SHA-256 is on the list's revoked list: it never loads, even kept. */
  private revoked(m: LocalModelSpec) {
    return this.list().revoked?.includes(m.sha256) ?? false;
  }

  /** Chosen by the person in Settings → Model, or its download already under way (a part file). */
  private mayDownload(m: LocalModelSpec) {
    return this.catalog.approved(m.sha256) || existsSync(`${this.file(m)}.part`);
  }

  private async download(m: LocalModelSpec, signal: AbortSignal) {
    const startedAt = this.now();
    this.progress = { modelId: m.id, received: 0, total: m.sizeBytes, startedAt, startedFrom: 0 };
    this.set("downloading");
    // On any network: the card's size and time say what it takes. Without room it ends in NO_ROOM, tried again
    // with the next message.
    try {
      await download(modelUrl(m), this.file(m), {
        sha256: m.sha256,
        size: m.sizeBytes,
        signal,
        onProgress: (received, total) => {
          const p = this.progress!;
          if (!p.received && received) p.startedFrom = received; // resumed: the speed counts from here
          const rate = (received - p.startedFrom) / Math.max(1, (this.now() - p.startedAt) / 1000);
          this.progress = { ...p, received, total, ...(rate > 0 && total ? { etaSeconds: Math.round((total - received) / rate) } : {}) };
          this.d.changed();
        },
      });
    } finally {
      this.progress = undefined;
    }
  }

  private async crashed(target: GateTarget): Promise<void> {
    // One we stopped (another model or context, idle): not a crash; the call goes to the one ready now.
    if (this.stopped.has(target)) return;
    if (this.loaded?.target === target) this.unload();
    const now = this.now();
    if (now - this.lastCrash < CRASH_WINDOW_MS) throw new Error(OUT_OF_MEMORY);
    this.lastCrash = now;
    log.warn("llama-server stopped during a call; starting it again");
    await this.ready();
  }

  /** Stops llama-server (provider switched, idle, another model). */
  unload() {
    const l = this.loaded;
    if (!l) return;
    this.loaded = undefined;
    this.stopping.add(l.llama);
    this.stopped.add(l.target);
    l.llama.stop();
    this.set("idle");
  }

  /** Settings → Model's Delete: not the model in use. One still downloading stops first. */
  async delete(id: string) {
    const m = this.models().find((x) => x.id === id);
    if (!m) throw RpcError.invalidParams(`There's no model named ${id}`);
    if (this.d.active() && this.current()?.id === id) throw RpcError.conflict(`${m.name} is the model in use: choose another one first.`);
    const p = this.pending;
    if (p?.key.startsWith(`${id}@`)) {
      p.abort.abort();
      await p.promise.catch(() => {});
    }
    rmSync(this.file(m), { force: true });
    rmSync(`${this.file(m)}.part`, { force: true });
    this.catalog.unapprove(m.sha256);
    this.d.changed();
  }

  private idleCheck() {
    if (!this.loaded) return;
    if (!this.d.active()) return this.unload();
    const idleMs = this.now() - this.lastUsed;
    if (!this.d.keepLoaded() && !this.gate.busy && idleMs >= UNLOAD_AFTER_MS) {
      log.info("unloading the model after 10 minutes unused");
      return this.unload();
    }
    if (!this.d.keepLoaded())
      log.debug("the model stays loaded", { busy: this.gate.busy, ...this.gate.state(), idleSeconds: Math.round(idleMs / 1000) });
  }

  private set(state: State) {
    if (this.state === state) return;
    this.state = state;
    this.d.changed();
  }

  stop() {
    clearInterval(this.timer);
    this.catalog.stop();
    this.leave();
  }
}

/** Your model server's models, from its OpenAI-compatible /v1/models; none when it doesn't answer. */
export async function serverModels(
  url: string,
  key: string | undefined,
  fetchFn: typeof fetch = fetch,
): Promise<Array<{ id: string; name: string; free: boolean }>> {
  try {
    const res = await fetchFn(`${url.replace(/\/+$/, "")}/v1/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
    // llama-server names a model by its file's path: shown by the file's name, sent by the whole id.
    const name = (id: string) =>
      /^(\/|~|\.{1,2}\/)|\.gguf$/i.test(id)
        ? id
            .split(/[\\/]/)
            .at(-1)!
            .replace(/\.gguf$/i, "")
        : id;
    return (body.data ?? []).flatMap((m) => (typeof m.id === "string" ? [{ id: m.id, name: name(m.id), free: true }] : []));
  } catch {
    return [];
  }
}

/**
 * Whether `url` may be a model server: http only to this machine or a private network (loopback, RFC 1918,
 * 100.64/10, fc00::/7, .local, a one-label name like a Docker service's `ollama`), https anywhere.
 */
export function modelServerUrlProblem(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "That isn't a web address (e.g. http://ollama:11434).";
  }
  if (u.username || u.password) return "Put the key in the key field, not in the address.";
  if (u.protocol === "https:") return undefined;
  if (u.protocol !== "http:") return "The address starts with http:// or https://.";
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const v4 = host
    .match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
    ?.slice(1)
    .map(Number);
  const privateV4 =
    !!v4 &&
    (v4[0] === 127 ||
      v4[0] === 10 ||
      (v4[0] === 172 && v4[1]! >= 16 && v4[1]! <= 31) ||
      (v4[0] === 192 && v4[1] === 168) ||
      (v4[0] === 100 && v4[1]! >= 64 && v4[1]! <= 127));
  const privateV6 = host === "::1" || /^f[cd][0-9a-f]{2}:/.test(host);
  const name = !v4 && !host.includes(":") && (host === "localhost" || host.endsWith(".local") || !host.includes("."));
  return privateV4 || privateV6 || name ? undefined : "Use https:// for a model server outside this machine or your home network.";
}

function withoutStart<T extends { startedAt: number; startedFrom: number }>(p: T): Omit<T, "startedAt" | "startedFrom"> {
  const { startedAt: _a, startedFrom: _b, ...rest } = p;
  return rest;
}
