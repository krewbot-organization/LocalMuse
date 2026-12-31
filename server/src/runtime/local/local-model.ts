// "Run on this Mac" (provider mac-local): the model's download, its llama-server, and what Settings → Model shows
// (ServerInfo.localModel). Nothing here ever reaches a cloud model: while the model downloads or loads, model calls
// wait (runtime/local/gate.ts), and turns are answered once it's ready.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { logger } from "../../core/log.ts";
import { RpcError } from "../../core/errors.ts";
import { systemBin } from "../../core/system-bin.ts";
import { VERSION } from "../../core/version.ts";
import type { LocalModelInfo } from "../../protocol/models.ts";
import { downloadModel, fileIdentity, LowDiskError, sha256File, WordsError } from "./download.ts";
import { omlxOverlap } from "./pressure.ts";
import { LocalGate, type GateTarget, type GateDeps } from "./gate.ts";
import { installRuntime, lamqFolder, omlxFolder, runtimeFile, unpackModel, verifiedRuntime, type LamqRuntime } from "./lamq.ts";
import { installOmlx, staged, stagedBytes, CACHE_RESERVE } from "./omlx-install.ts";
import type { OmlxRuntime } from "./omlx.ts";
import { startLlama, stopLeftover, type Loaded } from "./llama-server.ts";
import { LocalModelCatalog, manifestUrl, RETRY_MAX_MS, RETRY_MS, sameFile, type Followed } from "./manifest.ts";
import {
  advised,
  ADVISED_MEMORY_GB,
  CONTEXT_CHOICES,
  LIMITED_MEMORY_NOTE,
  DEFAULT_CONTEXT,
  deepSeekOffload,
  ds4Fields,
  fits,
  hardware,
  localModels,
  MIN_MEMORY_GB,
  minMemoryGB,
  modelFiles,
  modelUrl,
  omlxTarget,
  placed,
  recommended,
  slotsFor,
  totalBytes,
  unavailableReason,
  type Hardware,
  type LocalModelSpec,
  type ModelList,
  type Recommendation,
} from "./models.ts";

const log = logger("local-model");
const engineName = (target: GateTarget) => (target.omlx ? "oMLX" : target.ds4 ? "ds4-server" : target.lamq ? "lamq" : "llama-server");

/** Unloaded after this long without model calls, when it isn't kept loaded. */
export const UNLOAD_AFTER_MS = 10 * 60_000;
/** A second crash within this long isn't restarted: the turn says so. */
const CRASH_WINDOW_MS = 10 * 60_000;
export const OUT_OF_MEMORY = "The model on this Mac ran out of memory.";
/** Recommended, on a Mac that can run one, with no listed model that fits its GPU's share of memory. */
export const NO_PICK = "None of the tested models fits this Mac's memory.";
/** A model chosen before that the list now offers only to a newer KrewBot (its minApp). */
export const needsNewerApp = (name: string) =>
  `${name} needs a newer KrewBot. Update KrewBot, or choose another model in Settings → Model.`;
export const NO_ROOM_FOR_CONTEXT = "Needs more memory on this Mac";
export const NO_ROOM = "There isn't enough free disk space for the model. Free some space, then try again.";
export const DISK_FILLED = "The disk ran out of space while downloading the model. Free some space, then try again.";
export const UNREACHABLE = "Couldn't reach the model's download server. It tries again with your next message.";
export const MODEL_STOPPED = "The model on this Mac stopped. It starts again with your next message.";
/** No list of models read yet (the app has none built in): offline since it was installed, or the list not out yet. */
export const NO_LIST = "KrewBot hasn't got its list of models yet. Check this Mac's internet connection, then try again.";
/** The model or its context length doesn't fit this Mac's memory (settings.json changed by hand, or a new list). */
export const tooBig = (name: string) =>
  `${name} needs more memory than this Mac has for it. Choose a smaller model or context length in Settings → Model.`;
/** Its file's SHA-256 was revoked by the model list: it never runs again. */
export const withdrawn = (name: string) => `${name} was withdrawn and can't run. Choose another model in Settings → Model, then delete it.`;
/** Only a model chosen (in Settings → Model or settings.json) is downloaded: one a list changed under it isn't. */
export const notDownloaded = (name: string) => `${name} isn't downloaded. Choose it in Settings → Model to download it.`;
/** Recommended switches to a newer pick only after this long with nothing running, and at most this often. */
export const QUIET_MS = 10 * 60_000;
export const SWITCH_EVERY_MS = 24 * 60 * 60_000;
/** The pick Recommended ran before stays this long after the next one served a call: a flip back needs no download. */
export const KEEP_PREVIOUS_MS = 7 * 24 * 60 * 60_000;
/** A newer pick whose download failed (a damaged file, a refused one) this many times waits for a newer list. */
export const MAX_FAILURES = 3;
/** Recommended's background download, as Settings → Model's one status line (never an error card). */
export const UPGRADE_NO_ROOM = "Not enough free disk space for the newer model. KrewBot tries again later.";
export const UPGRADE_FAILED = "The newer model didn't download correctly. KrewBot tries again with the next update.";

export interface LocalModelDeps {
  stage?: GateDeps["stage"];
  localTurn?: GateDeps["localTurn"];
  /** The disk the gate saves caches to, free and total bytes (tests): the real one when left out. */
  disk?: () => { free: number; total: number };
  dataDir: string;
  /** Where llama-server's sandbox profile goes; undefined runs it unsandboxed (not macOS, tests). */
  runDir?: string;
  runsOn(): "mac" | "hosted" | "server";
  /** mac-local is the chosen provider. */
  active(): boolean;
  /** The chosen model's id (settings.json model.model); empty: Recommended, KrewBot's pick for this Mac. */
  modelId(): string | undefined;
  /**
   * Writes settings.json's model.model (and fastModel): "" is Recommended. Only for sorting a Mac from before the
   * modes into one; in Recommended the server never names a model there (that would read as a choice by hand).
   */
  setModelId?(id: string): void;
  /**
   * Sets settings.json localModel.context to Recommended's pick's, as Settings → Model does (a shorter one once the
   * long chats are summarized), then runs `then` and gets the model ready. Without it (tests): `then` at once.
   */
  setContext?(tokens: number, then: () => void): void;
  /** A turn (a chat, a worker, a check-in) runs now: Recommended doesn't switch models under it. */
  busy?(): boolean;
  keepLoaded(): boolean;
  /** settings.json localModel.context: tokens per conversation. */
  context(): number;
  /** Something ServerInfo shows changed (progress at most about once a second). */
  changed(): void;
  /** The bundled llama-server, if this build has one. */
  binary?: string;
  /** The bundled ds4-server (for models whose entry names the ds4 engine), if this build has one. */
  ds4Binary?: string;
  /**
   * lamq, for models whose entry names the lamq engine: the runtime this build downloads with such a model (lamq.ts),
   * or a local one's bin/lamq (a build from source). Neither: lamq models are left out of the list.
   */
  lamqRuntime?: LamqRuntime;
  lamqBinary?: string;
  omlxBinary?: string;
  omlxRuntime?: OmlxRuntime;
  hardware?: Hardware;
  first(session: string | undefined): boolean;
  activity(session: string | undefined, waiting: boolean): void;
  now?(): number;
  /** The engine's time zone (tests): a template writes the date from the Mac's own clock and zone. */
  engineTimeZone?(): string;
  /** This Mac's update channel (dev, beta or prod): its model manifest is read. None: none is (tests). */
  channel?: string;
  /** The manifest's signing key (tests); the ones compiled in otherwise. */
  manifestKey?: string;
  /** The list until a manifest is read (tests); the app has none: the list is published separately. */
  builtIn?: ModelList;
  appVersion?: string;
  fetch?: typeof fetch;
  /** settings.json model.stableContext: every chat starts the same, so that start is read ahead at setup and shared. */
  stableStart?(): boolean;
  warmMemory?(): string;
  /**
   * Runs one hidden turn, as a chat's, whose message is `marker` (the gate answers it): the shared start's read.
   * `session`: told the turn's engine session before its first model call.
   */
  readStart?(marker: string, session: (id: string) => void): Promise<unknown>;
  /** Background reads may run now: on power, or the battery above half (onPowerOrHalf when not given). */
  mayWork?(): boolean;
}

type State = LocalModelInfo["state"];

export class LocalModel {
  readonly gate: LocalGate;
  private readonly hw: Hardware;
  private readonly dir: string;
  private state: State = "idle";
  private error?: string;
  private progress?: NonNullable<LocalModelInfo["download"]> & { startedAt: number; startedFrom: number };
  private loaded?: { spec: LocalModelSpec; context: number; stable: boolean; llama: Loaded; target: GateTarget };
  private closed = false;
  private clearing?: Promise<void>;
  private exiting: Promise<unknown> = Promise.resolve();
  /** The model and context being got ready, and how to stop it (another one chosen, or none). */
  private pending?: { key: string; abort: AbortController; promise: Promise<GateTarget> };
  private lastCrash = 0;
  /** The shared start is being read at setup: chats wait for it, then start from it. */
  private readingStart = false;
  /** The engine's day the shared start was last read on: a template may write the date into it (Glimmer's does). */
  private startDay?: string;
  /** The day a re-read for a new day was last asked for: once a day. */
  private dayAsked?: string;
  /** The GPU failed twice within CRASH_WINDOW_MS (broken): the next call says it ran out of memory. */
  private outOfMemory = false;
  /** A shorter context length waits for the long chats' summaries (localModel.setContext); or why it didn't apply. */
  contextChange: { summarizing?: boolean; error?: string } = {};

  setContextChange(c: { summarizing?: boolean; error?: string }) {
    this.contextChange = c;
    this.d.changed();
  }
  private lastUsed: number;
  /** Recommended's newer pick downloading in the background: never `pending` or `download` (the chat's card). */
  private bg?: { file: string; abort: AbortController; received: number };
  private readonly upgrades = new Map<string, Promise<void>>();
  private bgRetryAt = 0;
  private bgErrors = 0;
  private upgradeProblem?: string;
  private stopping = new WeakSet<Loaded>();
  private recovering = 0;
  private recoveries = new WeakMap<GateTarget, Promise<void>>();
  private stopped = new WeakSet<GateTarget>();
  private timer: ReturnType<typeof setInterval>;
  private readonly catalog: LocalModelCatalog;

  constructor(private readonly d: LocalModelDeps) {
    this.lastUsed = this.now();
    this.hw = d.hardware ?? hardware();
    this.dir = join(d.dataDir, "models");
    this.catalog = new LocalModelCatalog({
      dir: this.dir,
      builtIn: d.builtIn ?? { models: [], tiers: [] },
      appVersion: d.appVersion ?? VERSION,
      channel: d.channel,
      // Only a Mac that could run a model (or has it chosen) reads the list: elsewhere there's none to show. The
      // hardware floor decides, not the cached list's smallest tier: a newer list may have a tier for this Mac.
      url: () => (d.active() || this.couldRun() ? manifestUrl(d.channel) : undefined),
      ...(d.manifestKey ? { publicKeys: [d.manifestKey] } : {}),
      downloaded: (m) => this.anyHere(m),
      inUse: () => (d.active() ? this.chosenId() : undefined),
      changed: () => {
        // A newer list revoked the loaded model's file: it stops now.
        if (this.loaded && this.revoked(this.loaded.spec)) this.unload();
        this.listChanged();
        d.changed();
      },
      ...(d.fetch ? { fetch: d.fetch } : {}),
    });
    this.sort();
    this.noteSettings(!this.catalog.lost);

    this.gate = new LocalGate({
      omlxOverlap: omlxOverlap(this.hw.memoryGB),
      omlxSerialBytes: this.hw.memoryGB === 32 ? 32 * 1024 : undefined,
      ready: () => this.ready(),
      current: () => this.loaded?.target,
      crashed: (t) => this.crashed(t),
      broken: (t) => this.broken(t),
      first: d.first,
      activity: d.activity,
      stage: d.stage,
      localTurn: d.localTurn,
      slotsDir: join(this.dir, "slots"),
      sharedDir: join(this.dir, "start"),
      stable: () => d.stableStart?.() ?? false,
      warmMemory: d.warmMemory,
      mayRead: () => (d.mayWork ?? onPowerOrHalf)(),
      ...(d.disk ? { disk: d.disk } : {}),
      used: () => {
        this.lastUsed = this.now();
        if (this.loaded && this.state === "loading") this.set("ready");
        this.served();
      },
    });
    // One a killed run left behind holds the memory a new one needs.
    stopLeftover(join(this.dir, "llama-server.pid"), this.dir);
    this.timer = setInterval(() => this.idleCheck(), 60_000);
    this.timer.unref?.();
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  /** ServerInfo changed; not while starting up (no gate yet), when the server's info can't be read yet. */
  private notify() {
    if (this.gate) this.d.changed();
  }

  /** Apple silicon with at least MIN_MEMORY_GB: some list could have a tier for this Mac. */
  private couldRun(): boolean {
    return this.d.runsOn() === "mac" && this.hw.appleSilicon && this.hw.memoryGB >= MIN_MEMORY_GB;
  }

  /** Why this Mac can't run a model (not Apple Silicon, or less memory than the list's smallest tier), or undefined. */
  private macReason(): string | undefined {
    const min = minMemoryGB(this.list());
    const appleSilicon = this.d.runsOn() === "mac" && this.hw.appleSilicon;
    return appleSilicon && this.hw.memoryGB >= min ? undefined : unavailableReason(appleSilicon, min);
  }

  /** Why this server can't run a model itself, or undefined when it can. */
  unavailable(): string | undefined {
    const mac = this.macReason();
    if (mac) return mac;
    if (!this.d.binary && !this.models().some((m) => m.engine === "omlx"))
      return "This build of KrewBot doesn't include the local model runtime.";
    return undefined;
  }

  /** Why there's no model to run: no list read yet, or none in it for this Mac. */
  private noPick() {
    // The model chosen is offered only to a newer KrewBot now: said plainly, not as a memory problem.
    const id = this.chosenId();
    if (id && this.catalog.needsNewerApp(id)) return needsNewerApp(this.catalog.list().models.find((m) => m.id === id)?.name ?? id);
    return this.models().length ? NO_PICK : NO_LIST;
  }

  /**
   * The list in use, each model placed for this Mac's memory (models.ts placed). Without lamq a lamq model is left
   * out, as an older app leaves it out, so Recommended falls back to the next pick.
   */
  private list(): ModelList {
    const list = localModels(this.catalog.list());
    const lamq = !!(this.d.lamqBinary || this.d.lamqRuntime);
    const omlx = omlxTarget(this.hw) !== undefined && !!(this.d.omlxBinary || this.d.omlxRuntime);
    return {
      ...list,
      // Skip an unavailable engine's picks so the next compatible recommendation
      // can keep its own context. Unknown model IDs still fall back to tiers.
      recommended: omlx
        ? list.recommended
        : list.recommended?.filter((e) => !list.models.some((m) => m.id === e.model && m.engine === "omlx")),
      models: list.models
        .filter((m) => {
          if (m.engine === "omlx") return omlx && this.catalog.authorizes(m);
          if (m.engine === "lamq") return lamq;
          if (omlx && !this.d.binary) return m.engine === "ds4" && !!this.d.ds4Binary;
          return true;
        })
        .map((m) => placed(m, this.hw)),
    };
  }

  private models() {
    return this.list().models;
  }

  /** This Mac's pick from the list in use (never a revoked file): a model and its context length. */
  private pick(): Recommendation | undefined {
    const list = this.list();
    return recommended({ ...list, models: list.models.filter((m) => !list.revoked?.includes(m.sha256)) }, this.hw);
  }

  /** The chosen model's id: settings.json model.model, or with none named (Recommended) the pick it runs. */
  private chosenId(): string | undefined {
    return this.d.modelId() || this.catalog.default;
  }

  /** Recommended, with its consent: KrewBot picks, downloads and deletes this Mac's model. */
  private isAuto(): boolean {
    return this.d.active() && !this.d.modelId() && this.catalog.auto.consentAt !== undefined;
  }

  /**
   * A Mac from before Recommended and Advanced, at its first launch with them: one that never chose by hand (on its
   * pick, at the default context) is Recommended, which takes a newer pick waiting for it (quietly, by
   * Recommended's rules); one that did is Advanced, with its model named and its values kept.
   */
  private sort() {
    if (this.catalog.auto.mode || this.catalog.lost || !this.d.active()) return;
    const named = this.d.modelId();
    const onPick = !named || named === this.catalog.default || (!this.catalog.existed && named === this.pick()?.model.id);
    const m = this.current();
    if (!m) return;
    // Files chosen before: kept for good, unless it's the pick Recommended now runs.
    for (const sha of this.catalog.approvedFiles) if (!onPick || sha !== m.sha256) this.catalog.setOrigin(sha, "chosen");
    if (onPick && this.d.context() === DEFAULT_CONTEXT) {
      this.d.setModelId?.("");
      this.catalog.settingsSeen = "";
      this.catalog.setAuto({ mode: "recommended", consentAt: this.now() });
      this.follow({ model: m, context: this.d.context() });
      const p = this.pick();
      if (p && !samePick(p, this.catalog.auto.following)) this.setNext(p);
      log.info("Run on this Mac: Recommended (never chosen by hand)", { model: m.id });
    } else {
      // A model named (settings.json changed since it was last taken, too) is taken as before, by noteSettings.
      if (!named) {
        this.d.setModelId?.(m.id);
        this.catalog.settingsSeen = m.id;
      }
      this.catalog.setAuto({ mode: "advanced" });
      this.catalog.setDefault(undefined);
      this.catalog.setOrigin(m.sha256, "chosen");
      log.info("Run on this Mac: Advanced (chosen by hand)", { model: m.id });
    }
  }

  /**
   * settings.json chose Run on this Mac (or a model of it) in a way not taken yet: in Settings → Model, by editing the
   * file, or model.model edited by hand. No model named is Recommended, applied now; a model named is Advanced.
   */
  private noteSettings(now = true) {
    if (!this.d.active()) return;
    const named = this.d.modelId() ?? "";
    if (this.catalog.settingsSeen === named) return;
    this.catalog.settingsSeen = named;
    if (named) this.advanced();
    else this.recommend(now);
  }

  /** Advanced: the person names the model and sets each value; Recommended's background work stops, its files stay. */
  private advanced() {
    this.dropNext();
    this.catalog.setAuto({ mode: "advanced", consentAt: undefined, following: undefined, retired: undefined });
    this.catalog.setDefault(undefined);
    const m = this.current();
    if (m && !this.revoked(m)) {
      this.catalog.approve(m.sha256);
      this.catalog.setOrigin(m.sha256, "chosen");
    }
  }

  /**
   * Recommended: choosing it consents to KrewBot downloading and deleting the models it picks. Its pick applies now
   * (`now`), or, when it isn't known what this Mac ran (catalog.json unreadable), a pick already here is kept.
   */
  private recommend(now: boolean) {
    this.catalog.setAuto({ mode: "recommended", consentAt: this.now() });
    const p = this.pick();
    if (!p) return;
    if (now) return this.follow(p);
    if (this.catalog.auto.following) return;
    const here = this.here(p.model)
      ? undefined
      : this.models()
          .filter((m) => this.here(m) && !this.revoked(m) && fits(m, this.hw, this.d.context()))
          .sort((a, b) => totalBytes(a) - totalBytes(b))
          .at(-1);
    this.follow(here ? { model: here, context: this.d.context() } : p);
  }

  /**
   * Recommended runs `p` from now: its file may download, and its context length is set first. The pick it ran
   * before is retired: kept a week once `p` served a call, or deleted soon when it was revoked.
   */
  private follow(p: Recommendation) {
    const f: Followed = { id: p.model.id, file: p.model.file, sha256: p.model.sha256, context: p.context };
    const apply = () => {
      const { next, following: old, retired = [] } = this.catalog.auto;
      // Its background download, if any, carries on in the foreground from its part file.
      if (next && sameFile(next, f)) this.dropNext(true);
      const rest = retired.filter((r) => !sameFile(r, f) && !(old && sameFile(r, old)));
      if (old && !sameFile(old, f))
        rest.push({ file: old.file, sha256: old.sha256, ...(this.list().revoked?.includes(old.sha256) ? { until: 0 } : {}) });
      this.catalog.setAuto({ following: f, retired: rest.length ? rest : undefined });
      this.catalog.setDefault(f.id);
      this.catalog.approve(f.sha256);
      this.catalog.setOrigin(f.sha256, "auto");
      this.notify();
    };
    if (p.context === this.d.context() || !this.d.setContext) {
      apply();
      this.load();
    } else this.d.setContext(p.context, apply);
  }

  /**
   * Reconcile Recommended after a newer signed list or a change to the Mac's OS. A revoked pick is
   * left now, the new one downloading in the foreground; another newer pick downloads quietly, switched to later.
   */
  private listChanged() {
    if (!this.isAuto()) return;
    const f = this.catalog.auto.following;
    const p = this.pick();
    // Revoked: it stopped already; the new pick downloads now, with the chat's card.
    if (f && this.list().revoked?.includes(f.sha256)) return p && this.follow(p);
    if (!p || samePick(p, f)) return this.dropNext();
    // No pick followed yet (Recommended chosen before any list was read), or nothing of it on this Mac yet: the new
    // pick is followed now, with its context length; only a pick already here waits for a quiet switch.
    if (
      !f ||
      (!existsSync(join(this.dir, "omlx", f.file)) && !existsSync(join(this.dir, f.file)) && !existsSync(join(this.dir, `${f.file}.part`)))
    )
      return this.follow(p);
    if (!samePick(p, this.catalog.auto.next)) this.setNext(p);
    this.tick();
  }

  /** A newer pick to download in the background (any earlier one stops, its part file deleted). */
  private setNext(p: Recommendation) {
    this.dropNext();
    this.catalog.setOrigin(p.model.sha256, "auto");
    this.catalog.setAuto({ next: { id: p.model.id, file: p.model.file, sha256: p.model.sha256, context: p.context } });
    this.bgRetryAt = 0;
    this.bgErrors = 0;
  }

  /** No newer pick any more (Advanced, or the list went back): its download stops and its part file goes. */
  private dropNext(keepPart = false) {
    const next = this.catalog.auto.next;
    this.bg?.abort.abort();
    this.bg = undefined;
    this.upgradeProblem = undefined;
    if (!next) return;
    const f = this.catalog.auto.following;
    if (!keepPart && (!f || !sameFile(f, next))) {
      const m = this.models().find((x) => sameFile(x, next));
      for (const file of m ? modelFiles(m).map((x) => x.file) : [next.file]) rmSync(join(this.dir, `${file}.part`), { force: true });
    }
    this.catalog.setAuto({ next: undefined });
    this.notify();
  }

  /**
   * Recommended's background work, once a minute: retired picks past their week deleted, the pick's context set, and
   * a newer pick downloaded (only while Run on this Mac is in use), then switched to after QUIET_MS with nothing
   * running, at most once a day.
   */
  private tick() {
    if (!this.isAuto() || this.unavailable()) return;
    const now = this.now();
    const { following, next, retired = [], switchedAt = 0 } = this.catalog.auto;
    const expired = retired.filter((r) => r.until !== undefined && r.until <= now);
    if (expired.length) {
      this.catalog.setAuto({ retired: retired.filter((r) => !expired.includes(r)) });
      for (const r of expired) this.remove(r);
    }
    // settings.json's context edited by hand while Recommended: Recommended sets it.
    if (following && following.context !== this.d.context() && !this.contextChange.summarizing && !this.contextChange.error)
      this.d.setContext?.(following.context, () => {});
    if (!next) return;
    const m = this.models().find((x) => sameFile(x, next));
    if (!m) return this.dropNext();
    if ((staged(m) ? !existsSync(omlxFolder(this.dir, m)) || this.needsDownload(m) : !this.here(m)) || this.bg) {
      if (!this.bg && now >= this.bgRetryAt && (next.failures ?? 0) < MAX_FAILURES) {
        const job = this.downloadNext(m);
        this.upgrades.set(m.file, job);
        void job.finally(() => {
          if (this.upgrades.get(m.file) === job) this.upgrades.delete(m.file);
        });
      }
      return;
    }
    const quiet = !this.gate.busy && !this.d.busy?.() && !this.pending && !this.contextChange.summarizing;
    if (!quiet || now - this.lastUsed < QUIET_MS || now - switchedAt < SWITCH_EVERY_MS) return;
    this.catalog.setAuto({ switchedAt: now });
    log.info("Recommended: switching to the newer pick", { model: m.id, context: next.context });
    this.follow({ model: m, context: next.context });
  }

  /** The newer pick's file, downloaded apart from the model in use; failures are retried quietly, a few times. */
  private async downloadNext(m: LocalModelSpec) {
    const abort = new AbortController();
    const bg = { file: m.file, abort, received: 0 };
    this.bg = bg;
    this.upgradeProblem = undefined;
    this.notify();
    try {
      mkdirSync(this.dir, { recursive: true });
      const onProgress = (received: number) => {
        bg.received = received;
        this.notify();
      };
      if (staged(m)) await this.prepareOmlx(m, abort.signal, onProgress);
      else
        await downloadModel(this.downloads(m), this.dir, {
          url: (file) => this.url(m, file),
          reserve: this.unpacked(m),
          signal: abort.signal,
          onProgress,
        });
      abort.signal.throwIfAborted();
      this.catalog.approve(m.sha256);
      log.info("Recommended: the newer pick is downloaded", { model: m.id });
    } catch (err) {
      if (abort.signal.aborted) return;
      log.info("Recommended: the newer pick's download stopped; tried again later", { model: m.id, error: String(err) });
      if (err instanceof LowDiskError || (err as { code?: unknown }).code === "ENOSPC") {
        this.upgradeProblem = UPGRADE_NO_ROOM;
        this.bgRetryAt = this.now() + RETRY_MAX_MS;
      } else if (err instanceof WordsError) {
        // Damaged, too big or refused: a few tries, then it waits for a newer list.
        const next = this.catalog.auto.next;
        const failures = (next?.failures ?? 0) + 1;
        if (next) this.catalog.setAuto({ next: { ...next, failures } });
        if (failures >= MAX_FAILURES) this.upgradeProblem = UPGRADE_FAILED;
        this.bgRetryAt = this.now() + RETRY_MS;
      } else this.bgRetryAt = this.now() + Math.min(RETRY_MS * 2 ** this.bgErrors++, RETRY_MAX_MS);
    } finally {
      if (this.bg === bg) this.bg = undefined;
      this.notify();
    }
    this.tick();
  }

  /**
   * A call ended on the model loaded: once it's the pick Recommended switched to, the pick before it is kept a week
   * (a flip back needs no download) and older ones are deleted.
   */
  private served() {
    const { following, retired } = this.catalog.auto;
    if (!this.loaded || !following || !sameFile(this.loaded.spec, following) || !retired?.some((r) => r.until === undefined)) return;
    const until = this.now() + KEEP_PREVIOUS_MS;
    this.catalog.setAuto({ retired: retired.filter((r) => r.until === undefined).map((r) => ({ ...r, until })) });
    for (const r of retired) if (r.until !== undefined) this.remove(r);
  }

  /**
   * Deletes a file Recommended downloaded and no longer runs: never one chosen by hand, its pick, its next pick or
   * the model loaded.
   */
  private remove(r: { file: string; sha256: string }) {
    const { origins, following, next } = this.catalog.auto;
    if (origins?.[r.sha256] !== "auto") return;
    if ([following, next, this.loaded?.spec].some((x) => x && sameFile(x, r))) return;
    const m = this.models().find((x) => sameFile(x, r));
    this.deleteFiles(m ? modelFiles(m).map((x) => x.file) : [r.file]);
    this.catalog.unapprove(r.sha256);
    log.info("Recommended: deleted a model it no longer runs", { file: r.file });
    this.notify();
  }

  /** The model to run: the chosen one, else this Mac's pick. */
  current(): LocalModelSpec | undefined {
    const id = this.chosenId();
    if (!id) return this.pick()?.model;
    const match = this.models().find((m) => m.id === id);
    // An Advanced selection that lost its signed authorization cannot silently switch engines.
    if (!match && this.d.modelId() && this.catalog.list().models.some((m) => m.id === id && m.engine === "omlx")) return undefined;
    return match ?? this.pick()?.model;
  }

  /** Reads the channel's model manifest now, then once a day. */
  start() {
    // The Mac may have been upgraded since we saved the signed catalog.
    // Re-evaluate only versioned picks, preserving the normal quiet switch.
    if (this.isAuto() && this.catalog.auto.following && this.catalog.list().recommended?.some((e) => e.minMacOS)) this.listChanged();
    this.catalog.start();
  }

  /** Reads the channel's model manifest now; false: it couldn't (tried again soon). */
  refreshList() {
    return this.catalog.refresh();
  }

  /**
   * Settings → Model is about to save Run on this Mac: what settings.json then says is taken as the person's choice
   * (prepare), even unchanged: Recommended (no model named) applied now, or the model named (Advanced).
   */
  choosing() {
    this.catalog.settingsSeen = undefined;
  }

  /** A verified tree is published by rename. Also recognize complete legacy downloads for offline conversion. */
  private here(m: LocalModelSpec) {
    if (!staged(m)) return existsSync(this.file(m));
    return existsSync(omlxFolder(this.dir, m)) || modelFiles(m).every((f) => existsSync(join(this.dir, f.file)));
  }

  private needsDownload(m: LocalModelSpec) {
    if (!staged(m)) return this.downloads(m).some((f) => !existsSync(join(this.dir, f.file)));
    const rt = this.omlxArchive();
    return !this.here(m) || (!!rt && !existsSync(join(this.dir, rt.file)));
  }

  private omlxArchive() {
    return !this.d.omlxBinary && this.d.omlxRuntime ? runtimeFile(this.d.omlxRuntime) : undefined;
  }

  private prepareOmlx(m: LocalModelSpec, signal: AbortSignal, onProgress: (received: number, total: number) => void) {
    return installOmlx(this.dir, m, { signal, onProgress, url: (file) => this.url(m, file), runtime: this.omlxArchive() });
  }

  private file(m: LocalModelSpec) {
    return join(this.dir, m.file);
  }

  /** An MLX runtime downloads with the model unless the build supplies a local binary. */
  private downloads(m: LocalModelSpec) {
    const rt =
      m.engine === "omlx" ? !this.d.omlxBinary && this.d.omlxRuntime : m.engine === "lamq" && !this.d.lamqBinary && this.d.lamqRuntime;
    return [...modelFiles(m), ...(rt ? [runtimeFile(rt)] : [])];
  }

  /** Where a model's file (or the MLX runtime) comes from. */
  private url(m: LocalModelSpec, file: string) {
    const runtime = m.engine === "omlx" ? this.d.omlxRuntime : this.d.lamqRuntime;
    const rt = runtime && runtimeFile(runtime);
    return rt && file === rt.file ? rt.url : modelUrl(m, process.env, file);
  }

  /** The disk a lamq model takes on top of its download: its folder, unpacked from its tars before it loads (once). */
  private unpacked(m: LocalModelSpec) {
    if (m.engine === "omlx") return totalBytes(m) + CACHE_RESERVE;
    return m.engine === "lamq" && !existsSync(lamqFolder(this.dir, m)) ? totalBytes(m) : 0;
  }

  /**
   * A model's files and their part files; an MLX model's (its first file a tar) also its unpacked folder, and the
   * runtime once the last model using it is gone.
   */
  private deleteFiles(files: string[]) {
    for (const file of files) {
      rmSync(join(this.dir, file), { force: true });
      rmSync(join(this.dir, `${file}.part`), { force: true });
    }
    if (!files[0]?.endsWith(".tar")) return;
    rmSync(join(this.dir, "omlx", files[0]), { recursive: true, force: true });
    const folder = lamqFolder(this.dir, { file: files[0] });
    for (const d of [folder, `${folder}.part`]) rmSync(d, { recursive: true, force: true });
    for (const runtime of [this.d.lamqRuntime, this.d.omlxRuntime]) {
      if (!runtime) continue;
      const engine = runtime.engine ?? "lamq";
      if (this.models().some((x) => x.engine === engine && this.anyHere(x))) continue;
      const rt = runtimeFile(runtime);
      for (const f of [rt.file, `${rt.file}.part`]) rmSync(join(this.dir, f), { force: true });
      rmSync(join(this.dir, engine + "-runtime"), { recursive: true, force: true });
    }
  }

  /** Any of the model's files, or a download of one, is on this Mac. */
  private anyHere(m: LocalModelSpec) {
    if (staged(m) && existsSync(join(this.dir, "omlx", m.file))) return true;
    return modelFiles(m).some((f) => existsSync(join(this.dir, f.file)) || existsSync(join(this.dir, `${f.file}.part`)));
  }

  /** The bytes of the model on this Mac, whole files and part files. */
  private bytesHere(m: LocalModelSpec) {
    let n = staged(m) ? stagedBytes(this.dir, m) : 0;
    for (const f of modelFiles(m)) {
      const path = join(this.dir, f.file);
      n += existsSync(path) ? f.sizeBytes : existsSync(`${path}.part`) ? statSync(`${path}.part`).size : 0;
    }
    return n;
  }

  info(): LocalModelInfo {
    const reason = this.unavailable();
    const pick = this.pick()?.model;
    const auto = !reason && this.isAuto();
    // In Recommended, the pick it runs (a newer one is `upgrade`'s); older apps tick it in their list.
    const shown = auto ? this.current() : pick;
    return {
      available: !reason,
      // Only this Mac's reason: the apps grey the option with it. Without the runtime they don't show it.
      ...(reason && reason === this.macReason() ? { reason } : {}),
      memoryGB: this.hw.memoryGB,
      ...(shown && !reason ? { recommended: shown.id } : {}),
      ...(this.d.active() && !reason ? { mode: this.d.modelId() ? ("advanced" as const) : ("recommended" as const) } : {}),
      ...(auto ? this.upgrade() : {}),
      models: this.models().map((m) => ({
        id: m.id,
        name: m.name,
        sizeBytes: totalBytes(m),
        minMemoryGB: m.minMemoryGB,
        downloaded: staged(m) ? existsSync(omlxFolder(this.dir, m)) : this.here(m),
        fits: fits(m, this.hw, this.d.context()),
        fitsShortest: fits(m, this.hw, CONTEXT_CHOICES[0]),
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
      // A Mac that can run a model but has little memory for one: said once, calmly, where the person picks it.
      ...(!reason && this.hw.memoryGB < ADVISED_MEMORY_GB ? { memoryNote: LIMITED_MEMORY_NOTE } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  /**
   * Settings → Model picked "Run on this Mac" (or another of its models): checked before it's saved. Returns what
   * settings.json's model.model gets: the id, or "" for Recommended (none given).
   */
  choose(id: string | undefined): string {
    const reason = this.unavailable();
    if (reason) throw RpcError.conflict(reason);
    const pick = id ? undefined : this.pick();
    const m = id ? this.models().find((x) => x.id === id) : pick?.model;
    if (!m) throw RpcError.invalidParams(id ? `There's no model named ${id} to run on this Mac` : this.noPick());
    if (!fits(m, this.hw, pick?.context ?? this.d.context()))
      throw RpcError.conflict(`${m.name} is too big for this Mac's memory: it would freeze the Mac.`);
    if (this.revoked(m)) throw RpcError.conflict(withdrawn(m.name));
    // Chosen by the person: the one download that may start (Advanced: only those ever start).
    this.catalog.approve(m.sha256);
    return id ? m.id : "";
  }

  /** Recommended's newer pick, for Settings → Model's one status line. */
  private upgrade(): Pick<LocalModelInfo, "upgrade"> {
    const next = this.catalog.auto.next;
    const m = next && this.models().find((x) => sameFile(x, next));
    if (!m) return {};
    const received = this.here(m) ? totalBytes(m) : (this.bg?.received ?? this.bytesHere(m));
    return {
      upgrade: {
        modelId: m.id,
        received,
        total: totalBytes(m),
        ...(this.bg ? { downloading: true } : {}),
        ...(this.upgradeProblem ? { problem: this.upgradeProblem } : {}),
      },
    };
  }

  /** The context length a choice (choose) runs at: Recommended's pick's, or for a model named the one set now. */
  contextFor(id: string | undefined): number {
    return (id ? undefined : this.pick()?.context) ?? this.d.context();
  }

  /** A context length for the model in use on this Mac: refused when it doesn't leave room in memory. */
  checkContext(tokens: number) {
    const m = this.current();
    if (m && !fits(m, this.hw, tokens)) throw RpcError.conflict(NO_ROOM_FOR_CONTEXT);
  }

  /** The chosen model changed, or it was chosen: start getting it ready (its download, then its load). */
  prepare() {
    this.noteSettings();
    this.load();
  }

  /** Join the normal load on startup or after clearing the shared cache. Never initiate a download here. */
  preload() {
    if (this.closed || this.pending || this.loaded || this.clearing || this.outOfMemory || !this.d.active() || !this.d.keepLoaded()) return;
    const m = this.current();
    if (m?.engine !== "omlx" || this.revoked(m) || !fits(m, this.hw, this.d.context())) return;
    if (this.needsDownload(m) || !(this.d.mayWork ?? onPowerOrHalf)()) return;
    this.load();
    return true;
  }

  /** A download the last quit cut off goes on (one never begun, or stopped by choosing something else, doesn't start). */
  resumeDownload() {
    const m = this.current();
    if (!m || !this.d.active() || this.revoked(m) || !this.needsDownload(m)) return;
    if (this.downloads(m).some((f) => existsSync(join(this.dir, `${f.file}.part`)))) this.load();
  }

  /** The model in use has yet to be downloaded. */
  get toDownload(): boolean {
    const m = this.current();
    return !!m && this.d.active() && this.needsDownload(m);
  }

  private load() {
    // Not while starting up (no gate yet): the first call gets it ready.
    if (!this.gate || !this.d.active() || this.unavailable()) return;
    void this.ready().catch(() => {});
  }

  /** llama-server for the current model, once downloaded, checked and loaded. Shared by every waiting call. */
  ready(): Promise<GateTarget> {
    if (this.closed) return Promise.reject(new Error("KrewBot is stopping."));
    if (this.clearing) return this.clearing.then(() => this.ready());
    // Its GPU failed twice in a row: this call says so (the one after tries again).
    if (this.outOfMemory) {
      this.outOfMemory = false;
      return Promise.reject(new Error(OUT_OF_MEMORY));
    }
    const m = this.current();
    // The stable context turned on or off: the model loads again with its arguments (and its shared start).
    const stable = this.d.stableStart?.() ?? false;
    if (
      this.loaded &&
      this.loaded.spec.id === m?.id &&
      this.loaded.target.slots === slotsFor(m, this.hw, this.d.context()) &&
      !this.revoked(this.loaded.spec) &&
      this.loaded.context === this.d.context() &&
      this.loaded.stable === stable &&
      !this.readingStart
    )
      return Promise.resolve(this.loaded.target);
    // Another model or context than the one being got ready: that one's download or load stops first.
    const key = `${m?.id}@${m && slotsFor(m, this.hw, this.d.context())}@${this.d.context()}@${stable}`;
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

  /** Not the chosen provider any more: its download or load stops (Recommended's too: resumed later), it unloads, and its error goes. */
  leave() {
    this.pending?.abort.abort();
    this.bg?.abort.abort();
    this.bg = undefined;
    this.unload();
    // Its error isn't the model in use's: Settings would show it under your model server.
    this.error = undefined;
    if (this.state === "error") this.set("idle");
  }

  private async verifyFile(f: { file: string; sha256: string }, signal: AbortSignal, model?: LocalModelSpec) {
    const path = join(this.dir, f.file);
    const sum = await sha256File(path, signal);
    signal.throwIfAborted();
    if (sum === f.sha256) return;
    rmSync(path, { force: true });
    // A damaged runtime alone downloads again on the next try.
    if (model) {
      rmSync(this.file(model), { force: true });
      this.catalog.unapprove(model.sha256);
    }
    throw new WordsError("The model file was damaged, so it was deleted. Choose the model again to download it.");
  }

  private async getReady(signal: AbortSignal): Promise<GateTarget> {
    signal.throwIfAborted();
    const reason = this.unavailable();
    if (reason) throw new Error(reason);
    if (!this.d.active()) throw new Error("Run on this Mac isn't the chosen model.");
    const m = this.current();
    if (!m) throw new Error(this.noPick());
    const context = this.d.context();
    this.noteSettings();
    // Before anything is downloaded or stopped: what can't run here never starts.
    if (this.revoked(m) || !fits(m, this.hw, context) || (!this.here(m) && !this.mayDownload(m))) {
      this.error = this.catalog.needsNewerApp(m.id)
        ? needsNewerApp(m.name)
        : this.revoked(m)
          ? withdrawn(m.name)
          : !fits(m, this.hw, context)
            ? tooBig(m.name)
            : notDownloaded(m.name);
      log.warn("the model can't get ready", { model: m.id, error: this.error });
      this.set("error");
      throw new Error(this.error);
    }
    const old = this.loaded;
    if (
      old &&
      (old.spec.id !== m.id ||
        old.target.slots !== slotsFor(m, this.hw, context) ||
        this.revoked(old.spec) ||
        old.context !== context ||
        old.stable !== (this.d.stableStart?.() ?? false))
    ) {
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
      await this.exiting;
      this.gate.forget();
    }
    this.error = undefined;
    let downloading = false;
    try {
      // Before the download: a build without the model's engine never fetches it.
      signal.throwIfAborted();
      await this.exiting;
      signal.throwIfAborted();
      const omlx = m.engine === "omlx";
      const lamq = m.engine === "lamq";
      const engine = omlx
        ? (this.d.omlxBinary ?? this.d.omlxRuntime)
        : m.engine === "ds4"
          ? this.d.ds4Binary
          : lamq
            ? (this.d.lamqBinary ?? this.d.lamqRuntime)
            : this.d.binary;
      if (!engine) throw new WordsError("This build of KrewBot doesn't include the local model runtime.");
      mkdirSync(this.dir, { recursive: true });
      downloading = this.needsDownload(m);
      const downloaded = downloading ? await this.download(m, signal) : undefined;
      downloading = false;
      this.set("loading");
      // Hash the installed tree while preparing the independent runtime. Even on
      // cancellation the next load must wait for any active extraction to finish.
      const runtime = async () => {
        if (typeof engine === "string") return engine;
        const existing = await verifiedRuntime(this.dir, engine, signal);
        if (existing) return existing;
        const f = runtimeFile(engine);
        await this.verifyFile(f, signal);
        return installRuntime(this.dir, engine, signal);
      };
      const [tree, prepared] = await Promise.allSettled([
        staged(m) ? (downloaded?.folder ?? this.prepareOmlx(m, signal, () => {})) : undefined,
        runtime(),
      ]);
      signal.throwIfAborted();
      if (tree.status === "rejected") throw tree.reason;
      if (prepared.status === "rejected") throw prepared.reason;
      const binary = prepared.value;
      // Other formats still require verified local source files before loading.
      if (!tree.value) {
        for (const f of modelFiles(m)) {
          // A just-completed download verified each part before renaming it.
          if (omlx && downloaded?.checked.has(f.file) && downloaded.checked.get(f.file) === fileIdentity(join(this.dir, f.file))) continue;
          await this.verifyFile(f, signal, m);
        }
      }
      const stable = this.d.stableStart?.() ?? false;
      const shared = stable && this.d.readStart && m.engine !== "ds4" && !lamq;
      // The list allows a template on llama-server models only (manifest.ts).
      const template = m.chatTemplate ? this.templateFile(m.chatTemplate) : undefined;
      const file = tree.value ?? (omlx || lamq ? await unpackModel(this.dir, m, signal) : this.file(m));
      signal.throwIfAborted();
      if (this.revoked(m)) throw new WordsError(withdrawn(m.name));
      const slots = slotsFor(m, this.hw, context);
      const launch = slots === m.slots ? m : { ...m, slots };
      const llama = await startLlama({
        signal,
        binary,
        model: launch,
        context,
        file,
        slotsDir: join(this.dir, "slots"),
        runDir: this.d.runDir,
        pidFile: join(this.dir, "llama-server.pid"),
        ...(template ? { chatTemplateFile: template } : {}),
        ...(stable ? { stable } : {}),
        memoryGB: this.hw.memoryGB,
      });
      if (signal.aborted || this.revoked(m)) {
        llama.stop();
        await llama.exited;
        if (this.revoked(m)) throw new WordsError(withdrawn(m.name));
        signal.throwIfAborted();
      }
      const target = {
        url: llama.url,
        key: llama.key,
        slots,
        ...(m.engine === "ds4" ? { ds4: ds4Fields(m) } : {}),
        ...(shared ? { start: startName(launch, context, template) } : {}),
        // llama-server's saved caches belong to this model and its settings (and the engine's build: the gate asks it).
        ...(!omlx && !lamq && m.engine !== "ds4" ? { cache: startName(launch, context, template) } : {}),
        ...(omlx ? { omlx: { id: basename(file), publicId: m.id, context } } : {}),
        ...(lamq ? { lamq: true as const } : {}),
        ...(m.vision ? { vision: true } : {}),
        // Only an entry that turns thinking on: a model left to its engine's default may not reason at all, and its replies
        // would be held to the end.
        ...(m.settings?.reasoning === "on" ? { thinks: true as const } : {}),
      };
      this.loaded = { spec: m, context, stable, llama, target };
      this.lastUsed = this.now();
      // A new load reads its own start (below): its day is set when that read succeeds.
      this.startDay = undefined;
      this.dayAsked = this.today();
      void llama.exited.then(() => {
        if (this.stopping.has(llama) || this.loaded?.llama !== llama) return;
        // Active requests own their retry. An idle kept engine can recover before
        // the next message, once within the same crash window. Never restart intentional stops.
        this.loaded = undefined;
        this.set("idle");
        const now = this.now();
        if (omlx && !this.gate.busy && now - this.lastCrash >= CRASH_WINDOW_MS && this.preload()) this.lastCrash = now;
      });
      if (target.start && !omlx) {
        // The first time for this model and its settings, chats wait (the model shows as loading) and then start from
        // it; a start that changed since (an update, another template) is read again in the background. A failed read
        // doesn't stop chats: they read the start themselves, and it's tried again at the next load.
        if (existsSync(join(this.dir, "start", `${target.start}.bin`))) void this.readStart(true);
        else {
          this.readingStart = true;
          try {
            await this.readStart(false);
          } finally {
            this.readingStart = false;
          }
          signal.throwIfAborted();
        }
      }
      if (
        omlx &&
        !deepSeekOffload(m) &&
        !this.recovering &&
        this.d.readStart &&
        this.d.keepLoaded() &&
        !this.gate.busy &&
        (this.d.mayWork ?? onPowerOrHalf)()
      ) {
        // Prime instructions, tools and the current memory snapshot when enabled. A person arriving now can interrupt the read.
        this.readingStart = true;
        try {
          await this.readStart(true);
        } finally {
          this.readingStart = false;
        }
        signal.throwIfAborted();
      }
      if (this.loaded?.target !== target) throw new Error(MODEL_STOPPED);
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

  /**
   * The engine's date now (YYYY-MM-DD): a template that writes the date reads it from the Mac's clock and time zone
   * (llama-server's strftime_now), not from the person's settings. (A zone changed while the app runs is seen after
   * its restart: the process keeps the zone it started with.)
   */
  private today(): string {
    const tz = this.d.engineTimeZone?.();
    const format = new Intl.DateTimeFormat("en-CA", { ...(tz ? { timeZone: tz } : {}), year: "numeric", month: "2-digit", day: "2-digit" });
    return format.format(this.now());
  }

  /** The shared start's read (the gate answers the hidden turn's call). */
  private async readStart(background: boolean) {
    const day = this.today();
    const ok = await this.gate.readStart((marker, session) => this.d.readStart!(marker, session), background);
    if (ok) {
      this.startDay = day;
      // Begun before midnight: the new day's start is still to read (this read cleared the mark).
      if (day !== this.today()) this.dayAsked = undefined;
    }
    if (!ok && !background) log.info("the shared start wasn't read ahead; chats read it themselves");
  }

  /** The list's chat template, in the models folder (named by its hash, so a new one is a new file and start). */
  private templateFile(text: string) {
    const file = join(this.dir, `template-${sha16(text)}.jinja`);
    if (!existsSync(file)) writeFileSync(file, text);
    return file;
  }

  /** Its SHA-256 is on the list's revoked list: it never loads, even kept. */
  private revoked(m: LocalModelSpec) {
    const revoked = this.catalog.list().revoked;
    return (m.engine === "omlx" && !this.catalog.authorizes(m)) || modelFiles(m).some((f) => revoked?.includes(f.sha256));
  }

  /** Chosen by the person in Settings → Model, or its download already under way (a part file). */
  private mayDownload(m: LocalModelSpec) {
    return this.catalog.approved(m.sha256) || modelFiles(m).some((f) => existsSync(join(this.dir, `${f.file}.part`)));
  }

  private async download(m: LocalModelSpec, signal: AbortSignal) {
    const startedAt = this.now();
    const files = this.downloads(m);
    const downloaded = new Map<string, string>();
    this.progress = { modelId: m.id, received: 0, total: files.reduce((n, f) => n + f.sizeBytes, 0), startedAt, startedFrom: 0 };
    this.set("downloading");
    // On any network: the card's size and time say what it takes. Without room it ends in NO_ROOM, tried again
    // with the next message.
    try {
      const onProgress = (received: number, total: number) => {
        const p = this.progress!;
        if (!p.received && received) p.startedFrom = received; // resumed: the speed counts from here
        const rate = (received - p.startedFrom) / Math.max(1, (this.now() - p.startedAt) / 1000);
        this.progress = { ...p, received, total, ...(rate > 0 && total ? { etaSeconds: Math.round((total - received) / rate) } : {}) };
        this.d.changed();
      };
      if (staged(m)) return { folder: await this.prepareOmlx(m, signal, onProgress), checked: downloaded };
      await downloadModel(files, this.dir, {
        url: (file) => this.url(m, file),
        reserve: this.unpacked(m),
        verified: (f) => {
          if (m.engine === "omlx") downloaded.set(f.file, fileIdentity(join(this.dir, f.file)));
        },
        signal,
        onProgress,
      });
      return { checked: downloaded, folder: undefined };
    } finally {
      this.progress = undefined;
    }
  }

  /** llama-server's GPU failed ("Compute error"): it's stopped and the next call loads it again; a second failure
   *  within CRASH_WINDOW_MS is a crash too, so the next call says the model ran out of memory instead. */
  private broken(target: GateTarget) {
    if (this.loaded?.target !== target) return;
    this.unload();
    const now = this.now();
    this.outOfMemory = now - this.lastCrash < CRASH_WINDOW_MS;
    this.lastCrash = now;
    log.warn("The local engine failed and will restart on the next call", { engine: engineName(target), again: this.outOfMemory });
  }

  private crashed(target: GateTarget): Promise<void> {
    // All slots observing one exit share its result, including a refused restart.
    const existing = this.recoveries.get(target);
    if (existing) return existing;
    const recovery = this.recover(target);
    this.recoveries.set(target, recovery);
    return recovery;
  }

  private async recover(target: GateTarget): Promise<void> {
    // One we stopped (another model or context, idle): not a crash; the call goes to the one ready now.
    if (this.stopped.has(target)) return;
    // Two slots may observe the same exit after the child has already been reaped.
    this.stopped.add(target);
    if (this.loaded?.target === target) this.unload();
    const now = this.now();
    if (now - this.lastCrash < CRASH_WINDOW_MS) throw new Error(OUT_OF_MEMORY);
    this.lastCrash = now;
    log.warn("Restarting the local engine after a failed call", { engine: engineName(target) });
    // The failed callers release their slots before joining this load. Their own
    // prompts will warm the cache, so skip the hidden startup turn even if the gate looks idle.
    this.recovering++;
    try {
      await this.ready();
    } finally {
      this.recovering--;
    }
  }

  /** Stops llama-server (provider switched, idle, another model). */
  unload() {
    const l = this.loaded;
    if (!l) return;
    this.loaded = undefined;
    this.stopping.add(l.llama);
    this.stopped.add(l.target);
    this.exiting = l.llama.exited;
    l.llama.stop();
    this.set("idle");
  }

  /** A shared prefix can't be attributed to just one chat. Let other streams drain before stopping the writer. */
  async dropChat(session: string | undefined) {
    if (session) this.gate.drop(session);
    const dir = join(this.dir, "slots", "omlx");
    if (this.clearing) return this.clearing;
    if (!this.loaded?.target.omlx && !existsSync(dir)) return;
    const pending = this.pending;
    this.clearing = (async () => {
      await pending?.promise.catch(() => {});
      this.gate.hold(true);
      try {
        if (this.loaded?.target.omlx) {
          while (this.gate.running) await Bun.sleep(50);
          this.unload();
        }
        await this.exiting;
        rmSync(dir, { recursive: true, force: true });
      } finally {
        this.clearing = undefined;
        this.gate.hold(false);
      }
    })();
    await this.clearing;
    this.preload();
  }

  /** Don't let the engine recreate files after a provider change. */
  forgetCaches() {
    const pending = this.pending;
    const wait = this.exiting;
    this.exiting = Promise.all([wait, pending?.promise.catch(() => {})]).then(() => this.gate.forget());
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
    if (this.catalog.auto.next?.file === m.file) this.dropNext(true);
    await this.upgrades.get(m.file);
    this.deleteFiles(modelFiles(m).map((f) => f.file));
    this.catalog.unapprove(m.sha256);
    this.d.changed();
  }

  private idleCheck() {
    this.tick();
    if (!this.loaded) return;
    if (!this.d.active()) return this.unload();
    // A new day (or another time zone) since the start was read: a template that writes the date changed it, and every
    // new chat would read it in full. Once a day, read again in the background; unchanged (no date in it): nothing more.
    const today = this.today();
    // Not oMLX: its warm-up is a whole generation with the memory, done at load only where it pays (see above).
    if (this.loaded.target.start && !this.loaded.target.omlx && this.startDay !== today && this.dayAsked !== today) {
      this.dayAsked = today;
      this.gate.stale = true;
    }
    // A re-read that gave way to a chat (or waited for power): again once nothing runs.
    if (this.gate.stale && this.loaded.target.start && !this.gate.busy && !this.d.busy?.() && (this.d.mayWork ?? onPowerOrHalf)())
      void this.readStart(true);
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

  async stop() {
    this.closed = true;
    clearInterval(this.timer);
    this.catalog.stop();
    this.leave();
    await Promise.allSettled(this.upgrades.values());
    await this.pending?.promise.catch(() => {});
    await this.exiting;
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

const sha16 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/**
 * The shared start's name: the model and every llama-server setting that changes its cache (context, slots, sampling
 * and reasoning, draft, chat template). The KV cache type and checkpoint count are llama-server's defaults, so they
 * come with its build, which is in the saved start's key (gate.ts) with the start's bytes.
 */
const startName = (m: LocalModelSpec, context: number, template?: string) =>
  sha16(JSON.stringify([m.sha256, context, m.slots, m.settings ?? null, m.reasoning ?? null, m.draft?.sha256 ?? null, template ?? null]));

/** On power, or the battery above half (pmset); not a Mac: always. */
export function onPowerOrHalf(): boolean {
  if (process.platform !== "darwin") return true;
  return powerOk(Bun.spawnSync([systemBin("pmset"), "-g", "batt"], { stdout: "pipe", stderr: "ignore" }).stdout.toString());
}

/** pmset -g batt's output: drawing from AC power, or the battery above 50% (no battery: a desktop Mac). */
export const powerOk = (pmset: string) => pmset.includes("'AC Power'") || Number(pmset.match(/(\d+)%/)?.[1] ?? 100) > 50;

/** The same file and context length. */
const samePick = (p: Recommendation, f: Followed | undefined) => !!f && sameFile(p.model, f) && p.context === f.context;

function withoutStart<T extends { startedAt: number; startedFrom: number }>(p: T): Omit<T, "startedAt" | "startedFrom"> {
  const { startedAt: _a, startedFrom: _b, ...rest } = p;
  return rest;
}
