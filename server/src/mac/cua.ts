import { landmarks } from "./cua-landmarks.ts";
import { waitText, type Wait } from "./cua-reasons.ts";
import { SIGN_IN_HOLD_MS, maskSecrets, refusal } from "./cua-secrets.ts";
import { DESKTOP_LOGIN } from "../browser/login-card.ts";
import { randomToken } from "../core/ids.ts";
import { kvGet, kvSet, type Db } from "../db/database.ts";
import { withOffset } from "../schedules/recurrence.ts";
import type { ExternalTool, ExternalToolSource, McpCallContext, ToolResult } from "../mcp/endpoint.ts";
import { fitResult } from "../mcp/fit-result.ts";
import type { ParamsOf, ResultOf } from "../protocol/methods.ts";
import type { MacBridge } from "./mac-bridge.ts";

type Target = { id: string; name: string };
type Job = { task: string; chat: string; label: string; device?: string; waiting?: string; verify?: boolean; created: number };
type State = ResultOf<"cua.control">;
/** The window a desktop login card is for (by its browserId), kept across restarts until it's used or an hour old. */
type LoginTarget = {
  device: string;
  task: string;
  chat: string;
  label: string;
  pid: number;
  window: number;
  site: string;
  created: number;
};
const LOGINS = "desktop.logins.v1";
const LOGIN_TTL_MS = 60 * 60_000;
/** Browsers whose login card fills from code on the Mac (the tab's address read over the browser's own connection). */
const CARD_BROWSERS = new Set(["chrome", "edge", "brave"]);
/** A provider's own sign-in page: its password is never taken by a card (the person signs in there themselves). */
const PROVIDER_PASSWORD = /(?:^|\.)accounts\.google\.com$/;
/** The login tool: the model names only the window; the site comes from the browser. */
const LOGIN_TOOL: ExternalTool = {
  name: "cua_login",
  title: "Cua Driver: login",
  description:
    "When a browser window on the Mac (Chrome, Edge or Brave) shows a password field and the owner's task needs a sign-in there: a login card asks the owner, who picks a saved login or types one; code on the Mac fills it into that window and submits it. You never see it. Give the window's pid and window_id. For a username-first page, type the username and continue first. You'll be told in this chat when it's done.",
  inputSchema: {
    type: "object",
    properties: { pid: { type: "integer" }, window_id: { type: "integer" } },
    required: ["pid", "window_id"],
  },
  group: "Cua Driver",
  searchOnly: true,
  readOnly: false,
};
const failure = (text: string) => ({ text, isError: true });
const key = "desktop.queue.v1";
const check =
  "Inspect the window again. Verify what already happened and whether the task is still timely. Ask the owner if uncertain. Never repeat an unconfirmed action.";
/**
 * How long a task waiting on a connected Mac (its queue, a focus answer, an unlock, driver setup) keeps a hosted
 * machine awake. The Mac can't wake a suspended machine to resume the task; past this, the next wake picks it up.
 */
export const WAIT_HOLD_MS = 30 * 60_000;
/** A Cua error that says no input went out. Anything else might have acted, so the next action waits for a look. */
const nothingSent =
  /\bno (?:key|keys|click|input|event)s? (?:was|were) (?:dispatched|sent)\b|\bis ambiguous\b|\bnot found\b|^[\w ]{0,40}\brefused \(/i;
/** A timed-out request may still land: a Finder rename that waited on macOS's Automation prompt went through after Allow. */
const mayLand = /time[ds]?[ _]?out|did not answer/i;
/**
 * A window's close, minimize and zoom buttons sit in its top-left corner, in window-capture pixels (Finder close ~46, minimize ~81, y ~46).
 * Only a window-sized capture has them: a menu, popover or small panel has none.
 */
const titleButtons = { x: 100, y: 60, minWidth: 400, minHeight: 200 };
const observations = new Set(["get_window_state", "get_desktop_state", "get_accessibility_tree", "verify_state"]);

// Hide driver-managed arguments from discovery and from previously cached catalogs.
// A missing property that is still required makes a closed object impossible to satisfy.
function publicSchema(schema: { properties?: Record<string, unknown>; required?: string[] }) {
  for (const field of ["session", "screenshot_out_file"]) {
    if (schema.properties) delete schema.properties[field];
    if (schema.required) schema.required = schema.required.filter((name) => name !== field);
  }
  if (!schema.required?.length) delete schema.required;
}

/** Only routing metadata survives a wait. Never persist or replay the model's arguments or screen. */
export class CuaDriver implements ExternalToolSource {
  private tools: ExternalTool[] = [];
  private targets = new Map<string, Target>();
  private jobs = new Map<string, Job>();
  private live = new Map<string, AbortSignal>();
  private changed?: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private enabled = false;
  private asleep = false;
  private refreshing = new Map<string, symbol>();
  private polling = false;
  private generation = 0;
  private setup = new Map<string, string>();
  /** This turn's captures: id → its size when it is a single window's (whose top-left corner holds the title-bar buttons). */
  private captures = new WeakMap<AbortSignal, Map<string, { width: number; height: number } | undefined>>();
  private invalidCapture = new WeakSet<AbortSignal>();
  private blocked = new WeakSet<AbortSignal>();
  /**
   * Windows where a sign-in is on screen ("pid:window", "*" when unknown), until when: page code, filtered reads and
   * checks on what the window holds are refused in that app, in every chat and worker, across turns and restarts.
   * A complete read of that same window with no sign-in left ends it; 30 minutes is the most it lasts.
   */
  private signInHolds(change?: (all: Record<string, number>) => void): Record<string, number> {
    const all = JSON.parse(kvGet(this.db, "desktop.signin.v2") || "{}") as Record<string, number>;
    const now = this.env.now?.() ?? Date.now();
    for (const [k, until] of Object.entries(all)) if (until <= now) delete all[k];
    change?.(all);
    kvSet(this.db, "desktop.signin.v2", JSON.stringify(all));
    return all;
  }

  /** Whether a call touches an app with a sign-in held: any pid it names, or any app at all when it names none. */
  private held(input: Record<string, unknown>): boolean {
    const keys = Object.keys(this.signInHolds());
    if (!keys.length) return false;
    const json = JSON.stringify(input);
    const pids = [...json.matchAll(/"pid"\s*:\s*(\d+)/g)].map((m) => m[1]!);
    if (!pids.length || /"(?:app|bundle_id|app_name)"\s*:/.test(json)) return true;
    return keys.some((k) => k.startsWith("*") || pids.includes(k.split(":")[0]!));
  }
  private release?: () => void;
  private waitingSince = 0;
  constructor(
    private mac: MacBridge,
    private db: Db,
    private env: {
      images?: {
        record(chat: string, signal: AbortSignal, result: ToolResult): void;
        end(chat: string, signal: AbortSignal): void;
      };
      owner: (chat: string) => boolean;
      signal: (chat: string) => AbortSignal | undefined;
      resume: (chat: string, text: string, done: () => void) => void;
      untrusted: (chat: string) => void;
      label: (chat: string) => string;
      /** The user's time zone. */
      timeZone: () => string;
      known: (id: string) => boolean;
      /** The wake clock's hold: a hosted machine stays awake until the release. */
      hold?: (reason: string) => () => void;
      now?: () => number;
      /** Shows a login card for a Mac window in the chat. */
      loginCard?: (chat: string, browserId: string, site: string) => void;
    },
  ) {
    mac.onRegistered((id) => this.sync(id));
    mac.onDesktopInterrupted((id) => {
      if (!this.enabled) return;
      for (const j of this.jobs.values())
        if (j.device === id) {
          j.waiting = "reconnect";
          j.verify = true;
        }
      this.save();
    });
  }
  list() {
    return this.tools;
  }
  onChange(fn: () => void) {
    this.changed = fn;
  }
  start() {
    if (this.enabled) return;
    this.enabled = true;
    const raw = kvGet(this.db, key);
    if (raw) {
      const saved = JSON.parse(raw) as { targets: Target[]; jobs: Job[]; tools: ExternalTool[] };
      for (const m of saved.targets) if (this.env.known(m.id)) this.targets.set(m.id, m);
      if (this.targets.size) {
        this.tools = saved.tools;
        for (const t of this.tools) publicSchema(t.inputSchema);
      }
      for (const j of saved.jobs)
        if (!j.device || this.targets.has(j.device))
          this.jobs.set(j.chat, { ...j, waiting: j.device ? "reconnect" : "choose", verify: true });
    }
    this.changed?.();
    this.sync();
    this.watch();
  }
  private save() {
    if (!this.enabled) return;
    kvSet(this.db, key, JSON.stringify({ targets: [...this.targets.values()], jobs: [...this.jobs.values()], tools: this.tools }));
    this.watch();
  }
  private watch() {
    if (this.jobs.size && !this.timer) this.timer = setInterval(() => void this.poll(), 2500);
    if (!this.jobs.size) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.holdAwake();
  }
  /** A turn holds the machine itself; between turns, a job waiting on an online Mac does, up to WAIT_HOLD_MS. */
  private holdAwake() {
    const waiting =
      this.enabled && !this.asleep && [...this.jobs.values()].some((j) => j.device && !this.live.has(j.chat) && this.online(j.device));
    const now = this.env.now?.() ?? Date.now();
    if (!waiting) this.waitingSince = 0;
    else this.waitingSince ||= now;
    if (waiting && now - this.waitingSince < WAIT_HOLD_MS) this.release ??= this.env.hold?.("desktop task waiting for its Mac");
    else {
      this.release?.();
      this.release = undefined;
    }
  }
  private send(id: string, op: string, args: Record<string, unknown> = {}, timeout = 15000) {
    return this.mac.call("mac_cua", { op, ...args }, op === "run", timeout, "", id);
  }
  private online(id: string) {
    return this.mac.desktops().findLast((m) => m.id === id && m.allowed);
  }
  private sync(registered?: string) {
    if (!this.enabled) return;
    const current = new Map(this.mac.desktops().map((m) => [m.id, m]));
    for (const id of this.targets.keys())
      if (current.get(id)?.allowed === false || !this.env.known(id)) {
        this.targets.delete(id);
        this.setup.delete(id);
        this.refreshing.delete(id);
        for (const j of this.jobs.values()) if (j.device === id) this.remove(j, true);
      }
    for (const m of current.values())
      if (m.allowed) {
        this.targets.set(m.id, { id: m.id, name: m.name });
        if (!registered || registered === m.id) void this.discover(m.id, this.generation);
      }
    if (!this.targets.size) {
      for (const j of this.jobs.values()) this.remove(j, true);
      this.tools = [];
      this.changed?.();
    }
    this.save();
  }
  private async discover(id: string, generation: number) {
    const request = Symbol();
    this.refreshing.set(id, request);
    try {
      const r = await this.send(id, "list", {}, 120000);
      if (this.generation !== generation || this.refreshing.get(id) !== request || !this.online(id)) return;
      if (r.isError) {
        this.setup.set(id, "Driver setup failed. Retry in Alpha features on the Mac.");
        return;
      }
      this.setup.delete(id);
      const tools: ExternalTool[] = [];
      for (const t of JSON.parse(r.text)) {
        if (!/^[a-z][a-z0-9_]{0,59}$/.test(t.name) || t.inputSchema?.type !== "object") continue;
        // Scripts read every field's value from the driver's records, past the mask (cua-secrets.ts): not offered.
        if (t.name === "run_script") continue;
        // Each desktop task already owns its driver. A second session label splits
        // snapshots and input into different Cua runtimes, invalidating capture IDs.
        publicSchema(t.inputSchema);
        tools.push({
          name: "cua_" + t.name,
          title: "Cua Driver: " + t.name,
          description: String(t.description ?? t.name),
          inputSchema: t.inputSchema,
          group: "Cua Driver",
          searchOnly: true,
          readOnly: t.annotations?.readOnlyHint === true,
        });
      }
      // A Mac app that fills login cards itself.
      if (tools.length && this.mac.deviceHas("mac_cua_login", "", id) && tools.some((t) => t.name === "cua_get_browser_state"))
        tools.push(LOGIN_TOOL);
      if (tools.length) {
        this.tools = tools;
        this.save();
        this.changed?.();
      }
    } catch {
      if (this.refreshing.get(id) === request) this.setup.set(id, "Invalid Cua Driver tool list. Retry setup on the Mac.");
    } finally {
      if (this.refreshing.get(id) === request) this.refreshing.delete(id);
    }
  }
  private remove(j: Job, cancel = false) {
    if (this.jobs.get(j.chat) !== j) return;
    const signal = this.live.get(j.chat);
    if (cancel && signal) this.blocked.add(signal);
    this.jobs.delete(j.chat);
    this.live.delete(j.chat);
    if (j.device) void this.send(j.device, cancel ? "cancel" : "end", { task: j.task });
    this.save();
  }
  /** System sleep aborts model turns. Keep their Mac choice but never replay the interrupted input. */
  sleep() {
    this.asleep = true;
    if (!this.enabled) return;
    for (const job of this.jobs.values()) {
      if (!job.device) continue;
      job.waiting = "reconnect";
      job.verify = true;
      void this.send(job.device, "cancel", { task: job.task });
    }
    this.save();
  }
  wake() {
    this.asleep = false;
    this.holdAwake();
  }
  pending(chat: string) {
    return this.jobs.has(chat);
  }
  end(chat: string, signal: AbortSignal) {
    this.env.images?.end(chat, signal);
    if (this.live.get(chat) !== signal) return;
    this.live.delete(chat);
    this.holdAwake();
    const j = this.jobs.get(chat);
    if (j && !this.asleep && (!j.waiting || signal.aborted)) this.remove(j, signal.aborted);
  }
  async stop(disable = false) {
    if (!this.enabled) return;
    const targets = [...this.targets.keys()];
    this.enabled = false;
    this.generation++;
    clearInterval(this.timer);
    this.timer = undefined;
    for (const sig of this.live.values()) this.blocked.add(sig);
    this.jobs.clear();
    this.live.clear();
    this.targets.clear();
    this.setup.clear();
    this.tools = [];
    this.refreshing.clear();
    this.holdAwake();
    this.changed?.();
    if (disable) kvSet(this.db, key, "");
    await Promise.all(targets.map((id) => this.send(id, "revoke", {}, 2500)));
  }
  private async claim(j: Job) {
    if (!j.device) return "choose";
    const m = this.online(j.device);
    if (!m || m.locked || this.refreshing.has(j.device) || this.setup.has(j.device)) return "reconnect";
    const r = await this.send(j.device, "claim", { task: j.task, label: j.label });
    return r.isError ? "reconnect" : r.text;
  }
  /** Why this job waits, from what the server knows and, for a queued one, the Mac's own status. */
  private async why(j: Job, state: string): Promise<Wait> {
    if (!j.device || state === "choose") return { why: "choose" };
    const mac = this.targets.get(j.device)?.name || "the Mac";
    if (state === "focus") return { why: "focus", mac };
    const m = this.online(j.device);
    if (!m) return { why: "offline", mac };
    if (m.locked) return { why: "locked", mac };
    if (this.setup.has(j.device)) return { why: "setup", mac, failed: true };
    if (this.refreshing.has(j.device)) return { why: "setup", mac };
    if (state !== "queued" && state !== "reconnect") return { why: "offline", mac };
    let s: { task?: unknown; paused?: unknown; focus?: unknown; queue?: unknown } | undefined;
    try {
      const r = await this.send(j.device, "status", {}, 4000);
      if (!r.isError) s = JSON.parse(r.text);
    } catch {
      /* a Mac going away */
    }
    if (!s) return state === "queued" ? { why: "behind", mac } : { why: "offline", mac };
    if (s.paused) return { why: "paused", mac };
    // The Mac names the task ahead only when it is this server's own; another assistant's stays anonymous.
    const ahead = typeof s.task === "string" && s.task ? [...this.jobs.values()].find((x) => x.task === s.task) : undefined;
    // First in line, or a queue the Mac shows empty (a lock it hasn't reported yet, a task that just ended): no other task to name.
    if (ahead === j || (Array.isArray(s.queue) && !s.queue.length))
      return s.focus && ahead === j ? { why: "focus", mac } : { why: "soon", mac };
    // Only the Mac's own focus flag: the card shows the Allow button only while it is set.
    if (ahead) return { why: "behind", mac, ahead: ahead.label, click: !!s.focus };
    return { why: "behind", mac, mine: s.task === "" ? false : undefined };
  }
  private async poll() {
    if (!this.enabled || this.asleep || this.polling) return;
    this.polling = true;
    try {
      await Promise.all(
        [...this.jobs.values()].map(async (j) => {
          if (!this.env.owner(j.chat)) {
            this.remove(j, true);
            return;
          }
          if (!j.device) return;
          const state = await this.claim(j);
          if (this.asleep || this.jobs.get(j.chat) !== j) return;
          if (state === "cancelled") {
            this.remove(j, true);
            return;
          }
          if (state !== "ready") {
            if (state !== j.waiting) {
              j.waiting = state;
              j.verify = true;
              this.save();
            }
            return;
          }
          if (j.waiting && !this.live.has(j.chat)) {
            j.waiting = undefined;
            j.verify = true;
            this.save();
            try {
              this.env.resume(
                j.chat,
                "The selected Mac is available again for the pending desktop task requested at " +
                  withOffset(j.created, this.env.timeZone()) +
                  ". " +
                  check,
                () => {
                  if (!j.waiting && !this.live.has(j.chat)) this.remove(j);
                },
              );
            } catch {
              this.remove(j, true);
            }
          }
        }),
      );
    } finally {
      this.polling = false;
      this.holdAwake();
    }
  }
  async call(ctx: McpCallContext, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const chat = ctx.chatId;
    const signal = ctx.desktopSignal ?? this.env.signal(chat);
    if (
      !this.enabled ||
      this.asleep ||
      ctx.only ||
      !signal ||
      signal.aborted ||
      this.blocked.has(signal) ||
      !this.env.owner(chat) ||
      !this.tools.some((t) => t.name === name)
    )
      return failure("Desktop access is unavailable for this task.");
    let j = this.jobs.get(chat);
    if (this.live.has(chat) && this.live.get(chat) !== signal) return failure("Another desktop request is running in this chat.");
    if (!j) {
      const target = this.targets.size === 1 ? [...this.targets.keys()][0] : undefined;
      j = { chat, task: randomToken(12), device: target, label: this.env.label(chat), created: Date.now() };
      this.jobs.set(chat, j);
      this.save();
    }
    if (!this.live.has(chat)) {
      this.live.set(chat, signal);
      const job = j;
      signal.addEventListener(
        "abort",
        () => {
          if (!this.asleep && this.live.get(chat) === signal) this.remove(job, true);
        },
        { once: true },
      );
    }
    const state = await this.claim(j);
    if (signal.aborted || this.jobs.get(chat) !== j) return failure("Desktop task stopped.");
    if (state === "cancelled") {
      this.remove(j, true);
      return failure("Desktop task stopped.");
    }
    if (!j.device || state !== "ready") {
      j.waiting = state;
      j.verify = true;
      this.save();
      return { text: waitText(await this.why(j, state)) };
    }
    const tool = name.slice(4);
    // Reads (list_windows, list_apps, …) never act, so a paused or unconfirmed turn can still look around.
    const reads = observations.has(tool) || this.tools.some((t) => t.name === name && t.readOnly);
    if (this.invalidCapture.has(signal) && !reads) return failure("Capture rejected. Desktop input is paused for this turn. Do not retry.");
    if (j.verify && !reads) return failure("Not sent: the previous action is unconfirmed. Take one desktop action per call. " + check);
    j.waiting = undefined;
    // A turn ends its private driver. Never send or silently rebind a previous turn's click.
    // Close, minimize and zoom look alike: a point there is never sent. Cmd+W closes a window; click others by element_token.
    const shot = typeof args.capture_id === "string" ? this.captures.get(signal)?.get(args.capture_id) : undefined;
    if (
      tool === "click" &&
      shot &&
      shot.width >= titleButtons.minWidth &&
      shot.height >= titleButtons.minHeight &&
      typeof args.x === "number" &&
      typeof args.y === "number" &&
      args.x < titleButtons.x &&
      args.y < titleButtons.y
    ) {
      return failure(
        "No click sent: that point is the window's close/minimize/zoom corner. Close a window with cua_hotkey cmd+w (or its app's File menu); click any other control there by element_token.",
      );
    }
    if (tool === "click" && typeof args.capture_id === "string" && !this.captures.get(signal)?.delete(args.capture_id)) {
      j.verify = true;
      return failure(
        "No click sent. This capture is not current. Inspect the target now with cua_get_window_state or cua_get_desktop_state before choosing a point. Use only its new capture_id.",
      );
    }
    const device = j.device;
    this.env.untrusted(chat);
    // Also cover cached schemas, run_tool and callers that invent a label.
    const input = { ...args };
    delete input.session;
    // Even cached tool descriptions and run_tool must not direct a capture to disk.
    delete input.screenshot_out_file;
    const refused = refusal(tool, input, this.held(input));
    if (refused) return failure(refused);
    if (tool === "login") return this.login(j, input);
    const sent = await this.send(device, "run", { task: j.task, tool, input }, 120000);
    // Field values never reach the model (a browser or password manager may have filled a password), errors included.
    const masked = maskSecrets(sent.text);
    const at = `${typeof input.pid === "number" ? input.pid : "*"}:${typeof input.window_id === "number" ? input.window_id : "*"}`;
    // Only a complete read of the window: with its tree, not capped, not filtered.
    const complete =
      tool === "get_window_state" &&
      !sent.isError &&
      !input.query &&
      input.include_accessibility_tree !== false &&
      input.max_elements === undefined &&
      input.max_depth === undefined &&
      /\n\s*- /.test(sent.text);
    if (masked.signIn || complete)
      this.signInHolds((all) => {
        if (masked.signIn) all[at] = (this.env.now?.() ?? Date.now()) + SIGN_IN_HOLD_MS;
        // The sign-in is over in that window.
        else delete all[at];
      });
    const r = { ...sent, text: masked.text };
    if (this.jobs.get(chat) !== j || signal.aborted) return failure("Desktop task stopped.");
    if (r.isError) {
      // Cua says when it sent nothing (an ambiguous menu path, a refused input): nothing to confirm, unless it timed out.
      // A batch may have acted in an earlier step, whatever its last error says.
      if (tool === "run_steps" || !nothingSent.test(r.text) || mayLand.test(r.text)) j.verify = true;
      if (!this.online(device) || this.online(device)?.locked || r.text === "reconnect" || r.text === "focus") {
        j.verify = true;
        j.waiting = r.text === "focus" ? "focus" : "reconnect";
        this.save();
        return { text: waitText(await this.why(j, r.text === "focus" ? "focus" : "reconnect")) + " " + check };
      }
      if (tool === "click" && /capture binding failed/i.test(r.text)) {
        this.invalidCapture.add(signal);
        return failure("NO CLICK SENT. Report that the click failed. Desktop input paused for this turn. Do not retry. " + r.text);
      }
      return failure(r.text + " " + check);
    }
    if (j.waiting === "reconnect") return failure(check);
    if (observations.has(tool)) j.verify = false;
    this.env.images?.record(chat, signal, r);
    if ((tool === "get_window_state" || tool === "get_desktop_state") && r.images?.length === 1) {
      const frame = /^Screenshot pixels: (\d+)x(\d+), origin top left\. capture_id=([\w-]+)/.exec(r.text);
      if (frame?.[3]) {
        const ids = this.captures.get(signal) ?? new Map<string, { width: number; height: number } | undefined>();
        ids.set(frame[3], tool === "get_window_state" ? { width: Number(frame[1]), height: Number(frame[2]) } : undefined);
        this.captures.set(signal, ids);
      }
      if (tool === "get_window_state" && frame && Number.isInteger(input.pid) && Number.isInteger(input.window_id)) {
        const [, width, height, id] = frame;
        const image = r.images[0]!;
        const regions = image.mimeType === "image/png" ? landmarks(image.data, Number(width), Number(height)) : [];
        const hint = [
          ...(regions.length ? ["Colored regions in screenshot pixels (use directly, do not scale):", ...regions] : []),
          `If asked to click a visual target, match it to the image first. Use run_tool with {"name":"cua_click","input":{"pid":${input.pid},"window_id":${input.window_id},"x":X,"y":Y,"capture_id":"${id}"}} replacing X and Y with its pixel center. Verify with a new image.`,
        ].join("\n");
        return { ...r, text: fitResult(r.text.replace(frame[0], frame[0] + "\n" + hint), name, undefined) };
      }
    }
    if (tool === "click" && /effect not verified/i.test(r.text)) {
      j.verify = true;
      return { ...r, text: fitResult(r.text, name, undefined) + " " + check };
    }
    return { ...r, text: fitResult(r.text, name, undefined) };
  }
  /** Login targets still current (an hour at most); `change` edits and saves them. */
  private logins(change?: (all: Record<string, LoginTarget>) => void): Record<string, LoginTarget> {
    const all = JSON.parse(kvGet(this.db, LOGINS) || "{}") as Record<string, LoginTarget>;
    const now = this.env.now?.() ?? Date.now();
    for (const [k, t] of Object.entries(all)) if (t.created + LOGIN_TTL_MS <= now) delete all[k];
    change?.(all);
    kvSet(this.db, LOGINS, JSON.stringify(all));
    return all;
  }

  /** cua_login: the Mac reads the window's browser, its tab's real address and whether a password field shows; a card asks the owner. */
  private async login(j: Job, input: Record<string, unknown>): Promise<ToolResult> {
    const { pid, window_id } = input;
    if (typeof pid !== "number" || typeof window_id !== "number") return failure("Give the browser window's pid and window_id.");
    const r = await this.send(j.device!, "login_target", { task: j.task, pid, window_id }, 30000);
    if (r.isError) return failure(maskSecrets(r.text).text);
    let t: { browser?: unknown; url?: unknown; password?: unknown };
    try {
      t = JSON.parse(r.text);
    } catch {
      return failure("The Mac couldn't read that window.");
    }
    if (t.browser === "safari")
      return failure(
        "Safari fills saved passwords only after the owner's fingerprint: stop and tell them it needs them, or use Chrome, Edge or Brave.",
      );
    if (typeof t.browser !== "string" || !CARD_BROWSERS.has(t.browser))
      return failure("Login cards work in Chrome, Edge and Brave windows only: stop and tell the owner what's needed.");
    let site = "";
    try {
      const u = new URL(String(t.url));
      if (u.protocol === "https:" || u.protocol === "http:") site = u.hostname.replace(/^www\./, "");
    } catch {
      /* not an address */
    }
    if (!site) return failure("That tab isn't on a web page.");
    if (PROVIDER_PASSWORD.test(site))
      return failure("A provider's own password is never filled by KrewBot: stop and tell the owner to sign in there themselves.");
    if (t.password !== true)
      return failure(
        "No password field shows in that window: open the sign-in page first (on a username-first page, type the username and continue).",
      );
    const browserId = DESKTOP_LOGIN + randomToken(12);
    const now = this.env.now?.() ?? Date.now();
    this.logins((all) => {
      all[browserId] = { device: j.device!, task: j.task, chat: j.chat, label: j.label, pid, window: window_id, site, created: now };
    });
    this.signInHolds((all) => {
      all[`${pid}:${window_id}`] = now + SIGN_IN_HOLD_MS;
    });
    this.env.loginCard?.(j.chat, browserId, site);
    return { text: `A login card for ${site} is showing in the chat. Stop here; you'll be told when the owner has logged in.` };
  }

  /**
   * The owner took a desktop login card: code on the Mac fills it into the card's own window, only while its active
   * tab is on the card's site and a password field shows (checked there, right before filling). Undefined: done.
   */
  async fillLogin(browserId: string, site: string, username: string | undefined, password: string): Promise<string | undefined> {
    const t = this.logins()[browserId];
    if (!this.enabled || !t || t.site !== site)
      return "This login card is no longer current, so nothing was filled in. Ask the assistant again.";
    if (!this.online(t.device)) return "Your Mac isn't connected, so nothing was filled in.";
    // The card's own task, for this one step: the tap on the card is the owner's go.
    const state = await this.claim({ chat: t.chat, task: t.task, device: t.device, label: t.label, created: t.created });
    if (state !== "ready" && state !== "focus")
      return state === "queued"
        ? "Your Mac is busy with another task. Try again in a moment."
        : "Your Mac isn't ready (locked or paused), so nothing was filled in.";
    const r = await this.send(
      t.device,
      "fill_login",
      { task: t.task, pid: t.pid, window_id: t.window, site, username: username ?? "", password },
      60000,
    );
    if (this.jobs.get(t.chat)?.task !== t.task) void this.send(t.device, "end", { task: t.task });
    if (r.isError) return maskSecrets(r.text).text;
    this.logins((all) => {
      delete all[browserId];
    });
    return undefined;
  }

  async control({ action, deviceId, task }: ParamsOf<"cua.control">): Promise<State> {
    const out: State = { macs: [], choices: [] };
    if (!this.enabled) return out;
    const generation = this.generation;
    if (deviceId && this.targets.has(deviceId)) {
      if (action === "choose") {
        const j = [...this.jobs.values()].find((x) => x.task === task && !x.device);
        if (j) {
          j.device = deviceId;
          this.save();
          void this.poll();
        }
      } else if (["stop", "resume", "preview", "focus"].includes(action)) {
        const res = await this.send(deviceId, action, { task });
        if (res.isError) throw new Error(res.text);
        if (action === "preview" && res.image) out.preview = res.image.data;
        if (action === "stop") for (const j of this.jobs.values()) if (j.device === deviceId && j.task === res.text) this.remove(j, true);
        if (action === "resume" || action === "focus") void this.poll();
      }
    }
    for (const j of this.jobs.values()) if (!j.device) out.choices.push({ task: j.task, label: j.label });
    out.macs = await Promise.all(
      [...this.targets.values()].map(async (m) => {
        const online = this.online(m.id);
        const jobs = [...this.jobs.values()].filter((j) => j.device === m.id);
        const state: State["macs"][number] = {
          ...m,
          online: !!online,
          paused: false,
          focus: false,
          app: "",
          step: "",
          queue: jobs.map((j) => j.label),
        };
        if (!online || online.locked) {
          if (jobs.length) state.step = online ? "Waiting for unlock" : "Waiting for Mac";
          return state;
        }
        const r = await this.send(m.id, "status", {}, 4000);
        if (!r.isError)
          try {
            const s = JSON.parse(r.text);
            state.paused = !!s.paused;
            state.focus = !!s.focus;
            if (typeof s.task === "string" && s.task.length) state.task = s.task;
            state.app = String(s.app ?? "");
            state.step = String(s.step ?? "");
            if (Array.isArray(s.queue)) state.queue = s.queue.map(String);
          } catch {
            /* a Mac going away */
          }
        if (!state.step) state.step = this.setup.get(m.id) ?? (this.refreshing.has(m.id) ? "Setting up Cua Driver…" : "");
        return state;
      }),
    );
    if (action === "preview" && !out.macs.some((m) => m.id === deviceId && m.task === task && task)) delete out.preview;
    return generation === this.generation ? out : { macs: [], choices: [] };
  }
}
