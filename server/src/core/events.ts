import type { Db } from "../db/database.ts";
import { DURABLE_TYPES, type DurableEvent, type EphemeralEvent, type EventEnvelope } from "../protocol/events.ts";

type Listener = (e: EventEnvelope) => void;

/**
 * The event hub. Durable events are appended to the `events` table with a sequence number, so a client
 * that reconnects can catch up with `sync.since`. Ephemeral events only go to live listeners.
 */
export class EventHub {
  private listeners = new Set<Listener>();
  private readonly insert;

  constructor(
    private readonly db: Db,
    private readonly retainEvents = 20_000,
  ) {
    this.insert = db.query("INSERT INTO events (type, data, at) VALUES (?, ?, ?) RETURNING seq");
  }

  publish(event: DurableEvent | EphemeralEvent): void {
    let envelope = event as EventEnvelope;
    if (DURABLE_TYPES.has(event.type)) {
      const { seq } = this.insert.get(event.type, JSON.stringify(event), Date.now()) as { seq: number };
      envelope = { ...event, seq } as EventEnvelope;
      if (seq % 1000 === 0) this.prune(seq);
    }
    for (const l of this.listeners) l(envelope);
  }

  /**
   * Drops a message's streaming updates once it has its final version (decisions of 2026-11-07), so the
   * log keeps one copy of each reply instead of one per step. Live clients already have them; a client
   * catching up gets the final version.
   */
  collapseMessage(messageId: string): void {
    this.db
      .query(
        "DELETE FROM events WHERE type = 'message.upserted' AND json_extract(data, '$.message.id') = ? AND json_extract(data, '$.message.status') = 'streaming'",
      )
      .run(messageId);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  currentSeq(): number {
    return (this.db.query("SELECT COALESCE(MAX(seq), 0) AS s FROM events").get() as { s: number }).s;
  }

  /** Events after `seq`, or `resync: true` when the log no longer reaches back that far. */
  since(seq: number): { events: EventEnvelope[]; resync: boolean; seq: number } {
    const current = this.currentSeq();
    const oldest = (this.db.query("SELECT MIN(seq) AS s FROM events").get() as { s: number | null }).s;
    if (seq > current || (oldest !== null && seq < oldest - 1)) {
      return { events: [], resync: true, seq: current };
    }
    const rows = this.db.query("SELECT seq, data FROM events WHERE seq > ? ORDER BY seq LIMIT 5001").all(seq) as {
      seq: number;
      data: string;
    }[];
    if (rows.length > 5000) return { events: [], resync: true, seq: current };
    return { events: rows.map((r) => ({ ...JSON.parse(r.data), seq: r.seq }) as EventEnvelope), resync: false, seq: current };
  }

  private prune(seq: number) {
    this.db.query("DELETE FROM events WHERE seq <= ?").run(seq - this.retainEvents);
  }
}
