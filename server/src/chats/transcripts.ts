import type { EventEnvelope } from "../protocol/events.ts";

/**
 * Which worker transcript each connection has open (workers D21). A worker reply's live typing goes only to a
 * connection that has it open. Its messages go to every connection, so the event numbers each one sees have no
 * gaps: the apps take a gap for a lost event and fetch again (decided 2026-11-23). Its chat is published as the
 * worker, so it never shows as a chat.
 */
export class Transcripts {
  private open = new Map<string, string>();
  /** Whether a chat is a worker's, by id (a chat's kind never changes). */
  private kinds = new Map<string, boolean>();

  constructor(private readonly parentOf: (chatId: string) => string | undefined) {}

  /** The connection opened this worker's transcript, or closed it (none). True the first time it's seen. */
  watch(connectionId: string, workerId?: string): boolean {
    const first = !this.open.has(connectionId) && !!workerId;
    if (workerId) this.open.set(connectionId, workerId);
    else this.open.delete(connectionId);
    return first;
  }

  /** Whether this connection gets the event. */
  sends(e: EventEnvelope, connectionId: string | undefined): boolean {
    if (e.type !== "part.delta" || !this.isWorker(e.chatId)) return true;
    return !!connectionId && this.open.get(connectionId) === e.chatId;
  }

  private isWorker(chatId: string): boolean {
    let known = this.kinds.get(chatId);
    if (known === undefined) {
      try {
        known = !!this.parentOf(chatId);
      } catch {
        return false; // gone: nothing to keep from anyone
      }
      this.kinds.set(chatId, known);
    }
    return known;
  }
}
