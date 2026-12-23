import { randomToken } from "../core/ids.ts";
import { logger } from "../core/log.ts";
import type { EventEnvelope } from "../protocol/events.ts";
import type { ToolResult } from "../mcp/endpoint.ts";

const log = logger("mac");
export const MAC_CALL_TIMEOUT_MS = 30_000;
/**
 * Not an agent tool: a fresh DeviceCheck token (base64) from the published Mac app running this server, which
 * vouches for the server's assistant at the relay (design §4, "Assistant attestation"). Only that app lists it.
 */
export const DEVICECHECK_TOOL = "mac_devicecheck_token";
/**
 * Not an agent tool: the names (people, places, organisations) the Mac app's NaturalLanguage tagger and the user's
 * Contacts find in some texts, for redacting an upload before it leaves (design §21, "Redaction"). Answers a JSON
 * array of strings. Only the app running this server lists it.
 */
export const NAMES_TOOL = "mac_find_names";
/**
 * Whose Mac (security #15, UX item 15): the Apple account a device is on, as `Account.macAccount` names it. The
 * owner's devices (and every device of an assistant on no account) share OWNER; a guest's are its own account.
 */
export const OWNER = "";
/** Not an agent tool: a call of an MCP server the person added on that Mac (connectors of kind "mac"). */
export const MAC_MCP_TOOL = "mac_mcp";

interface Provider {
  deviceId: string;
  connectionId: string;
  /** Whose Mac (OWNER, or a guest's account). */
  account: string;
  tools: Set<string>;
  send: (e: EventEnvelope) => void;
  /** The Mac app running this server (not a Mac paired to it): only it may vouch for the server (DeviceCheck). */
  isHost: boolean;
  /** The Mac's name, said with each tool result. */
  name: string;
}

interface Pending {
  pinned: boolean;
  connectionId: string;
  resolve: (r: ToolResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * The Mac tools' bridge (design §13, decisions of 2026-11-07). The Mac app registers the tools it can run
 * over its own socket; each call goes to it as a `mac.call` event and comes back as `mac.result`. The
 * server owns the tools' definitions and permission rules; the Mac only runs them. One Mac per Apple account runs
 * them (security #15): a call runs only on the Mac of the account asking, never another person's. The account's
 * other connected Macs stay known: when the one in use leaves (it sleeps), the latest of them takes over. With no Mac
 * connected for that account (a container whose Mac is away), calls say so. A Mac that registers no tools is
 * there but hasn't let this assistant use it (security #27).
 */
export class MacBridge {
  /** Every connected Mac, the latest to register last. */
  private macs: Provider[] = [];
  private pending = new Map<string, Pending>();
  private interrupted = new Set<(deviceId: string) => void>();
  private registeredListeners = new Set<(deviceId: string) => void>();
  /** Connections whose Mac said its screen is locked: kept apart, as the lock can come before the register. */
  private lockedConnections = new Set<string>();
  private lockListeners = new Set<(locked: boolean) => void>();

  constructor(private readonly timeoutMs = MAC_CALL_TIMEOUT_MS) {}

  /**
   * The account's latest Mac to register wins; a re-register from the same connection replaces its list. A Mac
   * that registers no tools (not allowed here) never displaces one of the same account that runs them.
   */
  register(
    connectionId: string,
    tools: string[],
    send: (e: EventEnvelope) => void,
    isHost = false,
    account = OWNER,
    name = "your Mac",
    deviceId = connectionId,
  ): void {
    const current = this.provider(account);
    if (current && current.connectionId !== connectionId && (tools.length || !current.tools.size))
      this.failPending(current.connectionId, "Your Mac reconnected; try again.", true);
    const before = this.locked;
    this.macs = this.macs.filter((p) => p.connectionId !== connectionId);
    this.macs.push({ deviceId, connectionId, account, tools: new Set(tools), send, isHost, name });
    log.info("mac tools registered", { tools: tools.length });
    if (this.locked !== before) for (const l of this.lockListeners) l(this.locked);
    for (const l of this.registeredListeners) l(deviceId);
  }

  /** A Mac registered its tools (MacArrival waits for this before a scheduled run). */
  onRegistered(listener: (deviceId: string) => void): () => void {
    this.registeredListeners.add(listener);
    return () => this.registeredListeners.delete(listener);
  }

  /**
   * The Mac app's screen lock (com.apple.screenIsLocked / Unlocked). Listeners hear the Mac that runs the tools
   * lock or unlock: on the iPhone, cards that need someone at the Mac say "Unlock your Mac to continue".
   */
  setLocked(connectionId: string, locked: boolean): void {
    const before = this.locked;
    if (locked) {
      this.lockedConnections.add(connectionId);
      this.interruptDesktop(connectionId);
    } else this.lockedConnections.delete(connectionId);
    if (this.locked !== before) for (const l of this.lockListeners) l(this.locked);
  }

  onDesktopInterrupted(listener: (deviceId: string) => void) {
    this.interrupted.add(listener);
  }
  private interruptDesktop(connectionId: string) {
    const p = this.macs.find((m) => m.connectionId === connectionId);
    if (p?.account === OWNER && p.tools.has("mac_cua")) for (const listener of this.interrupted) listener(p.deviceId);
  }

  /** The owner's Mac that runs the tools has its screen locked: someone has to unlock it for what only it can do. */
  get locked(): boolean {
    const p = this.provider(OWNER);
    return !!p && this.lockedConnections.has(p.connectionId);
  }

  onLockChanged(listener: (locked: boolean) => void): () => void {
    this.lockListeners.add(listener);
    return () => this.lockListeners.delete(listener);
  }

  unregister(connectionId: string): void {
    const before = this.locked;
    this.lockedConnections.delete(connectionId);
    if (!this.macs.some((p) => p.connectionId === connectionId)) return;
    this.interruptDesktop(connectionId);
    // The account's other Mac, if one is connected, takes over.
    this.macs = this.macs.filter((p) => p.connectionId !== connectionId);
    this.failPending(connectionId, "Your Mac disconnected before answering.");
    if (this.locked !== before) for (const l of this.lockListeners) l(this.locked);
  }

  /** The account's Mac in use: the latest connected that runs the tools, else the latest connected. */
  private provider(account = OWNER): Provider | undefined {
    const mine = this.macs.filter((p) => p.account === account);
    return mine.findLast((p) => p.tools.size) ?? mine.at(-1);
  }

  desktops() {
    return this.macs
      .filter((p) => p.account === OWNER)
      .map((p) => ({ id: p.deviceId, name: p.name, allowed: p.tools.has("mac_cua"), locked: this.lockedConnections.has(p.connectionId) }));
  }

  /** Some Mac is connected (anyone's). */
  get connected(): boolean {
    return this.macs.length > 0;
  }

  /** The account's Mac is connected (allowed here or not). */
  connectedFor(account = OWNER): boolean {
    return !!this.provider(account);
  }

  /** The account's Mac is connected but hasn't let this assistant use it (it registered no tools). */
  notAllowed(account = OWNER): boolean {
    return this.provider(account)?.tools.size === 0;
  }

  /** The account's Mac's name (said with each tool result). */
  nameOf(account = OWNER): string | undefined {
    return this.provider(account)?.name;
  }

  has(tool: string, account = OWNER): boolean {
    return !!this.provider(account)?.tools.has(tool);
  }

  /** One Mac of the account's: undefined while it isn't connected, else whether it runs `tool`. */
  deviceHas(tool: string, account: string, deviceId: string): boolean | undefined {
    return this.macs.findLast((m) => m.deviceId === deviceId && m.account === account)?.tools.has(tool);
  }

  /** The Mac app running this server can run `tool` now. */
  hostHas(tool: string): boolean {
    const p = this.provider(OWNER);
    return !!p?.isHost && p.tools.has(tool);
  }

  /**
   * Runs `tool` on the Mac of `account` (the person asking), never on another account's. `changes`: the tool does
   * something (a message, an event); a timeout must not invite a blind retry.
   */
  async call(
    tool: string,
    args: Record<string, unknown>,
    changes = false,
    timeoutMs = this.timeoutMs,
    account = OWNER,
    deviceId?: string,
  ): Promise<ToolResult> {
    const p = deviceId === undefined ? this.provider(account) : this.macs.findLast((m) => m.deviceId === deviceId && m.account === account);
    if (!p) return { text: "Your Mac isn't connected: Mac tools work only while KrewBot is open on your own Mac.", isError: true };
    if (!p.tools.has(tool)) return { text: `Your Mac can't run ${tool} right now.`, isError: true };
    const callId = randomToken(12);
    return new Promise<ToolResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(callId);
        const waited = `Your Mac didn't answer within ${Math.max(1, Math.round(timeoutMs / 1000))}s; it may be waiting for the user to allow access in a macOS prompt.`;
        resolve({
          text: changes
            ? `${waited} It may still go through once they do, so don't call it again: tell the user, and check later whether it happened before retrying.`
            : `${waited} Try again in a moment.`,
          isError: true,
          ...(changes ? {} : { wait: "moment" as const }),
        });
      }, timeoutMs);
      this.pending.set(callId, { pinned: deviceId !== undefined, connectionId: p.connectionId, resolve, timer });
      p.send({ type: "mac.call", callId, tool, args });
    });
  }

  /** The Mac's answer. Only the connection the call went to can answer it. */
  result(connectionId: string, callId: string, r: ToolResult): boolean {
    const pending = this.pending.get(callId);
    if (!pending || pending.connectionId !== connectionId) return false;
    this.pending.delete(callId);
    clearTimeout(pending.timer);
    pending.resolve(r);
    return true;
  }

  private failPending(connectionId: string, text: string, preservePinned = false) {
    for (const [id, p] of this.pending) {
      if (p.connectionId !== connectionId || (preservePinned && p.pinned)) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.resolve({ text, isError: true });
    }
  }
}
