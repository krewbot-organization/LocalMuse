// News that may clash with one of the person's plans in the next 48 hours, as one message instead of only a To-do
// entry (design §11, "plans next to the news"). The check-in notes which To-do it wrote about which plan (CheckIn
// noteClashes); this turns each into a question the server sends in its own words (proactive/questions.ts): the plan's
// name and time as its owner wrote them, the To-do's words, and the question the check-in put in its status. Nothing
// here changes the plan or the To-do: a yes is the go to prepare the step, which still asks before it's done.
import type { CalendarEvent } from "../mail/types.ts";
import type { TrackingItem } from "../protocol/models.ts";
import type { Question } from "../proactive/questions.ts";
import { localToInstant } from "../schedules/recurrence.ts";
import type { Plan } from "./plan-links.ts";

/** Only a plan this close is worth a message; a later one stays a To-do entry. */
export const CLASH_AHEAD_MS = 48 * 3_600_000;
/** Kept at most: the newest. */
const KEPT = 20;
const MAX_TEXT = 300;
const DAY_MS = 24 * 3_600_000;

/** What the check-in noted: the To-do it wrote and the plan it's about, as they were then. */
export interface Clash {
  todo: string;
  title: string;
  status: string;
  /** The To-do's source (the mail or event the news came in): no look brings it up again. */
  source?: string;
  plan: { kind: "todo" | "event"; key: string; title: string; at: number; ref?: { account: string; event: string } };
  /** When the plan is over (a To-do: the end of its day). */
  until: number;
}

export interface ClashDeps {
  noted(): Clash[];
  item(id: string): TrackingItem | undefined;
  /** An event as the calendar has it now; undefined: gone, or it can't be read. */
  event(account: string, id: string, at: number): Promise<CalendarEvent | undefined>;
  now(): number;
  timeZone(): string;
}

/** The To-dos a pass wrote about plans soon, from the plans it was shown: a new one from that news, or a plan's own it changed. */
export function clashesOf(
  pass: { start: Map<string, TrackingItem>; now: number; timeZone: string },
  items: TrackingItem[],
  bySource: Map<string, Plan[]>,
  own: Set<string>,
): Clash[] {
  const out: Clash[] = [];
  for (const item of items) {
    if (item.kind || item.urgent || item.state !== "open") continue;
    const before = pass.start.get(item.id);
    const plans = before
      ? // A plan's own To-do whose status this pass changed: the plan is itself.
        own.has(item.id) && before.status !== item.status
        ? [...bySource.values()].flat().filter((p) => p.key === `todo:${item.id}`)
        : []
      : item.sourceRef
        ? (bySource.get(item.sourceRef) ?? [])
        : [];
    const plan = plans.map((p) => soon(p, pass)).find((p) => p !== undefined);
    if (plan)
      out.push({
        todo: item.id,
        title: item.title,
        status: item.status,
        ...(item.sourceRef ? { source: item.sourceRef } : {}),
        plan: plan.plan,
        until: plan.until,
      });
  }
  return out;
}

/** A certain plan (not "maybe") with a time in the next 48 hours: a To-do's day or an event. */
function soon(p: Plan, pass: { now: number; timeZone: string }): { plan: Clash["plan"]; until: number } | undefined {
  if (p.weak || p.at === undefined || (p.kind !== "todo" && p.kind !== "event")) return undefined;
  const until = p.kind === "todo" ? p.at + DAY_MS : p.at;
  if (until <= pass.now || p.at > pass.now + CLASH_AHEAD_MS) return undefined;
  return { plan: { kind: p.kind, key: p.key, title: p.title, at: p.at, ...(p.ref ? { ref: p.ref } : {}) }, until };
}

/** The list kept: these added, one per To-do (the newest), none over. */
export function keepClashes(kept: Clash[], added: Clash[], now: number): Clash[] {
  const ids = new Set(added.map((c) => c.todo));
  return [...kept.filter((c) => !ids.has(c.todo)), ...added].filter((c) => c.until > now).slice(-KEPT);
}

/** What there is to ask now, the soonest first: each checked again right before it's sent. */
export function clashesToAsk(d: ClashDeps): Question[] {
  return d
    .noted()
    .filter((c) => holds(d, c))
    .sort((a, b) => a.plan.at - b.plan.at)
    .flatMap((c) => {
      const q = question(d, c);
      return q ? [{ ...q, check: () => check(d, c) }] : [];
    });
}

/** The To-do as the check-in left it, still open and not urgent (an urgent one alerts by itself), the plan still soon. */
function holds(d: ClashDeps, c: Clash): boolean {
  const now = d.now();
  if (c.until <= now || c.plan.at > now + CLASH_AHEAD_MS) return false;
  const item = d.item(c.todo);
  if (!item || item.state !== "open" || item.urgent || item.title !== c.title || item.status !== c.status) return false;
  if ((item.snoozedUntil ?? 0) > now) return false;
  if (c.plan.kind === "todo") {
    const plan = c.plan.key === `todo:${item.id}` ? item : d.item(c.plan.key.slice(5));
    if (!plan || plan.state !== "open" || plan.title !== c.plan.title || dayStart(plan.dueDate, d.timeZone()) !== c.plan.at) return false;
  }
  return true;
}

/** Right before it's sent: the To-do and the plan as they are now; an event read again. */
async function check(d: ClashDeps, c: Clash): Promise<Question | undefined> {
  if (!holds(d, c)) return undefined;
  if (c.plan.kind === "event") {
    if (!c.plan.ref) return undefined;
    const e = await d.event(c.plan.ref.account, c.plan.ref.event, c.plan.at);
    if (!e || e.status === "cancelled" || Date.parse(e.start) !== c.plan.at || e.summary !== c.plan.title) return undefined;
  }
  return question(d, c);
}

/** Links and addresses aren't said: they'd be a stranger's, from the mail behind it. */
const OUTSIDE = /https?:|www\.|[^\s@]+@[^\s@]+\.[a-z]|\]\(|<[a-z/]/i;
const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

function question(d: ClashDeps, c: Clash): Question | undefined {
  const title = oneLine(c.plan.title, 80);
  const about = oneLine(c.title, 120).replace(/[.!]+$/, "");
  if (!title || !about || OUTSIDE.test(title) || OUTSIDE.test(about)) return undefined;
  // The question the check-in put in the To-do's status, when it did (a local model only tells): its last one.
  const asked = c.status
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.endsWith("?") && s.length <= 140 && !OUTSIDE.test(s))
    .at(-1);
  const ask = asked ?? "Should I look into it?";
  const text = `“${title}” ${when(c, d.timeZone())}: ${about}. ${ask}`;
  if (text.length > MAX_TEXT) return undefined;
  return {
    sources: [`todo:${c.todo}`],
    ...(c.source ? { also: [c.source] } : {}),
    text,
    prepared: `A yes answers the question about To-do ${c.todo} (“${about}”)${asked ? `: ${asked}` : ": look into it and suggest the next step"}. Prepare that step and show it to the user for approval; don't change the plan or the To-do before they agree to it.`,
    until: c.until,
  };
}

function when(c: Clash, tz: string): string {
  const day = (ms: number, time: boolean) =>
    new Date(ms).toLocaleString("en-US", {
      timeZone: tz,
      weekday: "short",
      month: "short",
      day: "numeric",
      ...(time ? { hour: "numeric", minute: "2-digit" } : {}),
    });
  return c.plan.kind === "todo" ? `(due ${day(c.plan.at, false)})` : `(${day(c.plan.at, true)})`;
}

function dayStart(day: string | undefined, tz: string): number | undefined {
  if (!day) return undefined;
  try {
    return localToInstant(`${day}T00:00`, tz);
  } catch {
    return undefined;
  }
}
