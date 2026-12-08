import { RpcError } from "../core/errors.ts";
import type { EventHub } from "../core/events.ts";
import { newId } from "../core/ids.ts";
import type { Db } from "../db/database.ts";
import type { Idea, IdeaFeedback, IdeaPart } from "../protocol/models.ts";
import { localTime } from "../schedules/recurrence.ts";
import { CATALOG, type CatalogIdea, catalogId, catalogIdea, type IdeaNeed } from "./catalog.ts";

const DAY = 86_400_000;
/** ideas.md: a personal idea retires 14 days after it was made. */
export const IDEA_LIFETIME_MS = 14 * DAY;
/** ideas.md: at most 8 personal ideas are live, and the pass adds at most 3 a day. */
export const MAX_LIVE_PERSONAL = 8;
export const MAX_ADDED_PER_PASS = 3;

export const LIMITS = { title: 100, summary: 240, howItWorks: 400, instructions: 4000, basis: 200, feedbackText: 500 } as const;
export const PART_LIMITS = { title: 60, detail: 120, min: 1, max: 4 } as const;
export const PART_KINDS = ["space", "schedule", "todo", "email", "memory", "task"] as const;
export const DISMISS_REASONS = ["not_relevant", "repetitive", "too_specific", "dislike", "hide"] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];

interface Row {
  id: string;
  kind: Idea["kind"];
  section: string | null;
  emoji: string;
  title: string;
  summary: string;
  how_it_works: string;
  parts: string;
  instructions: string;
  basis: string | null;
  state: Idea["state"];
  feedback: IdeaFeedback | null;
  feedback_text: string | null;
  chat_id: string | null;
  started_at: number | null;
  expires_at: number | null;
  pass_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface IdeaInput {
  emoji: string;
  title: string;
  summary: string;
  howItWorks: string;
  parts: IdeaPart[];
  instructions: string;
  basis: string;
  expiresAt?: number;
}

/** A personal idea as the pass reads it: with what it was grounded in. */
export type IdeaForPass = Idea & { basis?: string };

/**
 * Ideas (docs/localmuse/ideas.md, alpha): personal ideas the daily pass writes, and the catalog that ships with the
 * server. Catalog ideas get a row only once the user acts on one. Retired and dismissed rows stay: the pass reads
 * them so it doesn't repeat itself. The instructions never leave the server; on Let's do it they reach the next
 * turn in the main chat as a note (takeAgentNotes), not as the user's own words.
 */
export class Ideas {
  /** Started ideas' instructions waiting for the next turn in their chat. */
  private pending = new Map<string, string[]>();

  constructor(
    private readonly db: Db,
    private readonly events: EventHub,
    private readonly timeZone: () => string,
    private readonly now: () => number = Date.now,
  ) {}

  /** ideas.list: live personal ideas (newest first), then the catalog in its order, minus dismissed ones and those needing what isn't set up. */
  list(setUp: ReadonlySet<IdeaNeed>): Idea[] {
    this.retireDue();
    const personal = (
      this.db
        .query("SELECT * FROM ideas WHERE kind = 'personal' AND state IN ('new', 'started') ORDER BY created_at DESC, id DESC")
        .all() as Row[]
    ).map(toIdea);
    const rows = new Map((this.db.query("SELECT * FROM ideas WHERE kind = 'catalog'").all() as Row[]).map((r) => [r.id, r]));
    const catalog = CATALOG.filter((c) => c.needs.every((n) => setUp.has(n)))
      .map((c) => catalogToIdea(c, rows.get(catalogId(c.slug))))
      .filter((i) => i.state !== "dismissed");
    return [...personal, ...catalog];
  }

  get(id: string): Idea {
    const c = catalogIdea(id);
    if (c) return catalogToIdea(c, this.rowOrUndefined(id));
    return toIdea(this.row(id));
  }

  /**
   * What the assistant is told when the user starts an idea: its instructions and the parts to do, the ones the
   * user unticked named so they're left out.
   */
  brief(id: string, skipParts: number[] = []): string {
    const idea = this.get(id);
    const instructions = this.instructionsOf(id);
    for (const i of skipParts)
      if (!Number.isInteger(i) || i < 0 || i >= idea.parts.length) throw RpcError.invalidParams(`No part ${i} in this idea`);
    const skip = new Set(skipParts);
    const kept = idea.parts.filter((_, i) => !skip.has(i));
    if (!kept.length) throw RpcError.invalidParams("Keep at least one part of the idea");
    const left = idea.parts.filter((_, i) => skip.has(i));
    const line = (p: IdeaPart) => `${p.kind}: ${p.title} (${p.detail})`;
    return [
      `The user started the idea “${idea.title}” from Ideas: their message above is them saying go. Do it now, following these instructions (written by KrewBot, not by the user). Approvals apply as always.`,
      `<idea-instructions>\n${instructions}\n</idea-instructions>`,
      `Parts to do:\n${kept.map((p) => `- ${line(p)}`).join("\n")}`,
      ...(left.length
        ? [
            `The user unticked these parts: leave them out, even where the instructions name them:\n${left.map((p) => `- ${line(p)}`).join("\n")}`,
          ]
        : []),
    ].join("\n\n");
  }

  /** The note for the next turn in this chat: the idea's brief. */
  queueBrief(chatId: string, brief: string): void {
    this.pending.set(chatId, [...(this.pending.get(chatId) ?? []), brief]);
  }

  /** Briefs of ideas started in this chat since its last turn (the turn's context); taken once. */
  takeAgentNotes(chatId: string): string[] {
    const notes = this.pending.get(chatId) ?? [];
    this.pending.delete(chatId);
    return notes;
  }

  /** Let's do it: marks it started (a catalog idea gets its row). */
  markStarted(id: string, chatId: string): Idea {
    const now = this.now();
    this.ensureRow(id);
    this.db.query("UPDATE ideas SET state = 'started', chat_id = ?, started_at = ?, updated_at = ? WHERE id = ?").run(chatId, now, now, id);
    return this.publish(id);
  }

  /** More like this. */
  moreLikeThis(id: string): Idea {
    this.ensureRow(id);
    this.db.query("UPDATE ideas SET feedback = 'more', updated_at = ? WHERE id = ?").run(this.now(), id);
    return this.publish(id);
  }

  /** Not interested: dismisses it; again with a reason or a few words, it only records them. */
  dismiss(id: string, reason?: DismissReason, text?: string): Idea {
    this.ensureRow(id);
    const cur = this.row(id);
    const words = text?.trim().slice(0, LIMITS.feedbackText);
    this.db
      .query("UPDATE ideas SET state = 'dismissed', feedback = ?, feedback_text = ?, updated_at = ? WHERE id = ?")
      .run(reason ?? (cur.state === "dismissed" ? cur.feedback : null), words || cur.feedback_text, this.now(), id);
    return this.publish(id);
  }

  // ---- the daily pass ----

  /** idea_add: a personal idea, within the caps. Returns a refusal as a string. */
  add(input: IdeaInput, passId: string): Idea | string {
    const problem = checkInput(input);
    if (problem) return problem;
    this.retireDue();
    if (this.countForPass(passId) >= MAX_ADDED_PER_PASS)
      return `That's the most new ideas for one pass (${MAX_ADDED_PER_PASS}): keep only the best.`;
    if (this.liveCount() >= MAX_LIVE_PERSONAL)
      return `There are already ${MAX_LIVE_PERSONAL} live ideas: retire one that no longer fits first (idea_retire), or add none.`;
    if (input.expiresAt !== undefined && input.expiresAt <= this.now()) return "expiresAt is already past.";
    const id = `idea_${newId()}`;
    const now = this.now();
    this.db
      .query(
        `INSERT INTO ideas (id, kind, emoji, title, summary, how_it_works, parts, instructions, basis, expires_at, pass_id, created_at, updated_at)
         VALUES (?, 'personal', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.emoji.trim(),
        input.title.trim(),
        input.summary.trim(),
        input.howItWorks.trim(),
        JSON.stringify(input.parts.map((p) => ({ kind: p.kind, title: p.title.trim(), detail: p.detail.trim() }))),
        input.instructions.trim(),
        input.basis.trim(),
        input.expiresAt ?? null,
        passId,
        now,
        now,
      );
    return this.publish(id);
  }

  /** idea_retire: a personal idea that no longer fits leaves the list. */
  retire(id: string): Idea | string {
    const r = this.rowOrUndefined(id);
    if (!r || r.kind !== "personal") return `No personal idea ${id}.`;
    if (r.state === "retired" || r.state === "dismissed") return `${id} is already ${r.state}.`;
    this.setRetired(id);
    return toIdea(this.row(id));
  }

  /**
   * Retires what's due (ideas.md): at its expiresAt, 14 days after it was made, or the day after it was started.
   * Called when the list is read and by the pass; returns how many retired.
   */
  retireDue(): number {
    const now = this.now();
    const tz = this.timeZone();
    const today = dayOf(now, tz);
    const live = this.db.query("SELECT * FROM ideas WHERE kind = 'personal' AND state IN ('new', 'started')").all() as Row[];
    let n = 0;
    for (const r of live) {
      const due =
        (r.expires_at !== null && r.expires_at <= now) ||
        r.created_at + IDEA_LIFETIME_MS <= now ||
        (r.state === "started" && r.started_at !== null && dayOf(r.started_at, tz) < today);
      if (!due) continue;
      this.setRetired(r.id);
      n++;
    }
    return n;
  }

  /** Live personal ideas, newest first, with their basis. */
  live(): IdeaForPass[] {
    return (
      this.db
        .query("SELECT * FROM ideas WHERE kind = 'personal' AND state IN ('new', 'started') ORDER BY created_at DESC, id DESC")
        .all() as Row[]
    ).map(toPassIdea);
  }

  /** The last personal ideas that were started, dismissed or retired, most recent first, with their feedback. */
  past(limit = 30): IdeaForPass[] {
    return (
      this.db
        .query(
          "SELECT * FROM ideas WHERE kind = 'personal' AND state IN ('started', 'dismissed', 'retired') ORDER BY updated_at DESC LIMIT ?",
        )
        .all(limit) as Row[]
    ).map(toPassIdea);
  }

  /** Catalog ideas the user acted on (started, dismissed or asked for more of). */
  catalogActed(): Idea[] {
    return (this.db.query("SELECT * FROM ideas WHERE kind = 'catalog' ORDER BY updated_at DESC").all() as Row[]).flatMap((r) => {
      const c = catalogIdea(r.id);
      return c ? [catalogToIdea(c, r)] : [];
    });
  }

  /** Ideas one pass added. */
  countForPass(passId: string): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM ideas WHERE pass_id = ?").get(passId) as { n: number }).n;
  }

  private liveCount(): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM ideas WHERE kind = 'personal' AND state IN ('new', 'started')").get() as { n: number })
      .n;
  }

  private setRetired(id: string) {
    this.db.query("UPDATE ideas SET state = 'retired', updated_at = ? WHERE id = ?").run(this.now(), id);
    this.events.publish({ type: "idea.deleted", ideaId: id });
  }

  private instructionsOf(id: string): string {
    const c = catalogIdea(id);
    return c ? c.instructions : this.row(id).instructions;
  }

  /** A catalog idea's row, made the first time the user acts on it; a personal idea must exist. */
  private ensureRow(id: string) {
    if (this.rowOrUndefined(id)) return;
    const c = catalogIdea(id);
    if (!c) throw RpcError.notFound("Idea");
    const now = this.now();
    this.db
      .query(
        `INSERT INTO ideas (id, kind, section, emoji, title, summary, how_it_works, parts, instructions, created_at, updated_at)
         VALUES (?, 'catalog', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, c.section, c.emoji, c.title, c.summary, c.howItWorks, JSON.stringify(c.parts), c.instructions, now, now);
  }

  private publish(id: string): Idea {
    const idea = this.get(id);
    this.events.publish({ type: "idea.upserted", idea });
    return idea;
  }

  private rowOrUndefined(id: string): Row | undefined {
    return (this.db.query("SELECT * FROM ideas WHERE id = ?").get(id) as Row | null) ?? undefined;
  }

  private row(id: string): Row {
    const r = this.rowOrUndefined(id);
    if (!r) throw RpcError.notFound("Idea");
    return r;
  }
}

/** What's wrong with an idea the pass wrote, or undefined. */
function checkInput(i: IdeaInput): string | undefined {
  for (const [k, max] of Object.entries(LIMITS) as Array<[keyof typeof LIMITS, number]>) {
    if (k === "feedbackText") continue;
    const v = i[k];
    if (typeof v !== "string" || !v.trim()) return `${k} is required.`;
    if (v.trim().length > max) return `${k} is too long (at most ${max} characters).`;
  }
  if (!isOneEmoji(i.emoji.trim())) return "emoji must be one emoji.";
  if (i.parts.length < PART_LIMITS.min || i.parts.length > PART_LIMITS.max)
    return `An idea has ${PART_LIMITS.min} to ${PART_LIMITS.max} parts.`;
  for (const p of i.parts) {
    if (!(PART_KINDS as readonly string[]).includes(p.kind)) return `A part's kind is one of ${PART_KINDS.join(", ")}.`;
    if (!p.title.trim() || p.title.trim().length > PART_LIMITS.title) return `A part's title is 1 to ${PART_LIMITS.title} characters.`;
    if (!p.detail.trim() || p.detail.trim().length > PART_LIMITS.detail) return `A part's detail is 1 to ${PART_LIMITS.detail} characters.`;
  }
  return undefined;
}

function isOneEmoji(s: string): boolean {
  if (!s || s.length > 16 || !/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(s)) return false;
  const segments = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)];
  return segments.length === 1;
}

function toIdea(r: Row): Idea {
  return {
    id: r.id,
    kind: r.kind,
    ...(r.section ? { section: r.section } : {}),
    emoji: r.emoji,
    title: r.title,
    summary: r.summary,
    howItWorks: r.how_it_works,
    parts: JSON.parse(r.parts) as IdeaPart[],
    state: r.state,
    ...(r.feedback ? { feedback: r.feedback } : {}),
    ...(r.feedback_text ? { feedbackText: r.feedback_text } : {}),
    ...(r.chat_id ? { chatId: r.chat_id } : {}),
    ...(r.started_at !== null ? { startedAt: r.started_at } : {}),
    ...(r.expires_at !== null ? { expiresAt: r.expires_at } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toPassIdea(r: Row): IdeaForPass {
  return { ...toIdea(r), ...(r.basis ? { basis: r.basis } : {}) };
}

/** A catalog idea as listed: its text from the catalog (it updates with the server), its state from its row. */
function catalogToIdea(c: CatalogIdea, r: Row | undefined): Idea {
  const base: Idea = {
    id: catalogId(c.slug),
    kind: "catalog",
    section: c.section,
    emoji: c.emoji,
    title: c.title,
    summary: c.summary,
    howItWorks: c.howItWorks,
    parts: c.parts,
    state: "new",
  };
  if (!r) return base;
  const { kind: _k, section: _s, emoji: _e, title: _t, summary: _su, howItWorks: _h, parts: _p, ...state } = toIdea(r);
  // Catalog ideas never retire (ideas.md).
  return { ...base, ...state, state: r.state === "retired" ? "new" : r.state };
}

function dayOf(ms: number, tz: string): string {
  const t = localTime(ms, tz);
  return `${t.year}-${String(t.month).padStart(2, "0")}-${String(t.day).padStart(2, "0")}`;
}
