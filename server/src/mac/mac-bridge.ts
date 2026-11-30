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

interface Provider {
  connectionId: string;
  tools: Set<string>;
  send: (e: EventEnvelope) => void;
  /** The Mac app running this server (not a Mac paired to it): only it may vouch for the server (DeviceCheck). */
  isHost: boolean;
}

interface Pending {
  connectionId: string;
  resolve: (r: ToolResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * The Mac tools' bridge (design §13, decisions of 2026-11-07). The Mac app registers the tools it can run
 * over its own socket; each call goes to it as a `mac.call` event and comes back as `mac.result`. The
 * server owns the tools' definitions and permission rules; the Mac only runs them. With no Mac connected
 * (a container whose Mac is away), calls say so.
 */
export class MacBridge {
  private provider: Provider | undefined;
  private pending = new Map<string, Pending>();
  private registeredListeners = new Set<() => void>();
  /** Connections whose Mac said its screen is locked (D137): kept apart, as the lock can come before the register. */
  private lockedConnections = new Set<string>();
  private lockListeners = new Set<(locked: boolean) => void>();

  constructor(private readonly timeoutMs = MAC_CALL_TIMEOUT_MS) {}

  /** The latest Mac to register wins; a re-register from the same connection replaces its list. */
  register(connectionId: string, tools: string[], send: (e: EventEnvelope) => void, isHost = false): void {
    if (this.provider && this.provider.connectionId !== connectionId)
      this.failPending(this.provider.connectionId, "Your Mac reconnected; try again.");
    const before = this.locked;
    this.provider = { connectionId, tools: new Set(tools), send, isHost };
    log.info("mac tools registered", { tools: tools.length });
    if (this.locked !== before) for (const l of this.lockListeners) l(this.locked);
    for (const l of this.registeredListeners) l();
  }

  /** A Mac registered its tools (MacArrival waits for this before a scheduled run). */
  onRegistered(listener: () => void): () => void {
    this.registeredListeners.add(listener);
    return () => this.registeredListeners.delete(listener);
  }

  /**
   * The Mac app's screen lock (D137: com.apple.screenIsLocked / Unlocked). Listeners hear the Mac that runs the tools
   * lock or unlock: on the iPhone, cards that need someone at the Mac say "Unlock your Mac to continue".
   */
  setLocked(connectionId: string, locked: boolean): void {
    const before = this.locked;
    if (locked) this.lockedConnections.add(connectionId);
    else this.lockedConnections.delete(connectionId);
    if (this.locked !== before) for (const l of this.lockListeners) l(this.locked);
  }

  /** The Mac that runs the tools has its screen locked: someone has to unlock it for what only it can do. */
  get locked(): boolean {
    return !!this.provider && this.lockedConnections.has(this.provider.connectionId);
  }

  onLockChanged(listener: (locked: boolean) => void): () => void {
    this.lockListeners.add(listener);
    return () => this.lockListeners.delete(listener);
  }

  unregister(connectionId: string): void {
    const before = this.locked;
    this.lockedConnections.delete(connectionId);
    if (this.provider?.connectionId !== connectionId) return;
    this.provider = undefined;
    this.failPending(connectionId, "Your Mac disconnected before answering.");
    if (before) for (const l of this.lockListeners) l(false);
  }

  get connected(): boolean {
    return !!this.provider;
  }

  has(tool: string): boolean {
    return !!this.provider?.tools.has(tool);
  }

  /** The Mac app running this server can run `tool` now. */
  hostHas(tool: string): boolean {
    return !!this.provider?.isHost && this.provider.tools.has(tool);
  }

  /** `changes`: the tool does something (a message, an event); a timeout must not invite a blind retry. */
  async call(tool: string, args: Record<string, unknown>, changes = false, timeoutMs = this.timeoutMs): Promise<ToolResult> {
    const p = this.provider;
    if (!p) return { text: "Your Mac is offline: Mac tools work only while KrewBot is open on your Mac.", isError: true };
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
        });
      }, timeoutMs);
      this.pending.set(callId, { connectionId: p.connectionId, resolve, timer });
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

  private failPending(connectionId: string, text: string) {
    for (const [id, p] of this.pending) {
      if (p.connectionId !== connectionId) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.resolve({ text, isError: true });
    }
  }
}
