// A check-in's Feed post about an event must tell something the calendar doesn't (feed-design.md §1): since the last
// check-in the event moved, was cancelled or is somebody's invitation, or it gets in the way of something else. Checked
// here, from what the calendar says: the instructions alone didn't stop posts like "Design market today 10:30".
import type { CheckedSource } from "../feed/sources.ts";
import type { AppEvent, AppLink } from "../feed/app-links.ts";
import type { ChangedEvent, CalendarEvent } from "../mail/types.ts";
import type { TrackingItem } from "../protocol/models.ts";
import { withOffset } from "../schedules/recurrence.ts";

/** Less than this between two events and one affects the other. */
const CLOSE_MS = 3600_000;

export interface CalendarNewsDeps {
  /** A source as the server finds it, or why there's none. */
  look(ref: string, turnId: string): Promise<CheckedSource | string>;
  /** An app's item from a read this run made. */
  appLink(turnId: string, url: string): AppLink | undefined;
  openItems(): TrackingItem[];
  /** The item a check-in's short name ("T2") means. */
  meant(id: string, turnId: string): string;
  timeZone(): string;
}

/** What the accounts said is new, for one check-in. */
export interface CheckInChanges {
  events: ChangedEvent[];
  /** The mail threads with something new; undefined: that couldn't be told. */
  threads: ReadonlySet<string> | undefined;
  /** For apps, which are asked by time. */
  since: number;
}

interface Span {
  start: number;
  end: number;
  allDay: boolean;
}

export class CalendarNews {
  private readonly runs = new Map<string, CheckInChanges & { refused: number }>();

  constructor(private readonly d: CalendarNewsDeps) {}

  /** A check-in starts; the returned function ends it and says how many posts were refused. */
  begin(turnId: string, changes: CheckInChanges): () => number {
    this.runs.set(turnId, { ...changes, refused: 0 });
    return () => {
      const refused = this.runs.get(turnId)?.refused ?? 0;
      this.runs.delete(turnId);
      return refused;
    };
  }

  /** Why a check-in may not post this; undefined when it may, and for everything that isn't a check-in's event. */
  async refusal(turnId: string, source: CheckedSource, affects: string | undefined): Promise<string | undefined> {
    const run = this.runs.get(turnId);
    const event = run && this.event(turnId, source);
    if (!event) return undefined;
    if (this.changed(run, source, event)) return undefined;
    const why = affects ? await this.unrelated(run, turnId, source, event, affects) : undefined;
    if (affects && !why) return undefined;
    run.refused++;
    return (
      why ??
      "The calendar shows this already: not posted. An event is for the Feed when it moved, was cancelled or is an invitation since the last check-in, or when it affects something else: then name that in `affects`."
    );
  }

  /** The event a source is about, from an account or an app. */
  private event(turnId: string, source: CheckedSource): Span | undefined {
    if (source.event) return span(source.event);
    return source.sourceType === "app" && source.sourceUrl ? this.d.appLink(turnId, source.sourceUrl)?.event : undefined;
  }

  private changed(run: CheckInChanges, source: CheckedSource, event: Span): boolean {
    if (source.event) {
      const e = run.events.find((x) => x.id === source.event!.id);
      return !!e && (e.change === "moved" || e.change === "cancelled" || (e.change === "new" && !!e.organizer && !e.organizerIsSelf));
    }
    const e = event as AppEvent;
    if (e.updated === undefined || e.updated < run.since) return false;
    return e.created !== undefined && e.created < run.since ? true : !!e.invited;
  }

  /** Why what the post says the event affects doesn't hold; undefined when it does. */
  private async unrelated(
    run: CheckInChanges,
    turnId: string,
    source: CheckedSource,
    event: Span,
    affects: string,
  ): Promise<string | undefined> {
    const tz = this.d.timeZone();
    if (!/^(?:gmail|cal|app|web):/.test(affects)) {
      const id = this.d.meant(affects.replace(/^\[|\]$/g, "").trim(), turnId);
      const item = this.d.openItems().find((i) => i.id === id);
      if (!item) return `Not posted: \`affects\` names no open To-do item, event or mail ("${affects.slice(0, 60)}").`;
      return item.dueDate && item.dueDate === withOffset(event.start, tz).slice(0, 10)
        ? undefined
        : "Not posted: that To-do item isn't due on the event's day.";
    }
    const other = await this.d.look(affects, turnId);
    if (typeof other === "string") return `Not posted: \`affects\`: ${other}`;
    if (other.sourceRef === source.sourceRef) return "Not posted: `affects` must name something else than the event itself.";
    const second = this.event(turnId, other);
    if (second)
      return near(event, second)
        ? undefined
        : "Not posted: those two events are more than an hour apart, or last all day, so neither gets in the way of the other.";
    const fresh =
      other.sourceType === "gmail"
        ? !run.threads || run.threads.has(other.key ?? other.sourceRef)
        : other.sourceType === "app" && (this.d.appLink(turnId, other.sourceUrl!)?.at ?? 0) >= run.since;
    return fresh ? undefined : "Not posted: that mail or item isn't new since the last check-in.";
  }
}

const near = (a: Span, b: Span) => !a.allDay && !b.allDay && a.start < b.end + CLOSE_MS && b.start < a.end + CLOSE_MS;

const span = (e: CalendarEvent): Span => ({ start: Date.parse(e.start), end: Date.parse(e.end), allDay: e.allDay });
