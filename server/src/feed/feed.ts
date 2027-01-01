import type { ChatStore } from "../chats/chat-store.ts";
import { RpcError } from "../core/errors.ts";
import type { EventHub } from "../core/events.ts";
import { newId } from "../core/ids.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import type { FeedPost, TrackingItem } from "../protocol/models.ts";
import { startOfDay } from "../schedules/recurrence.ts";
import type { Tracking } from "../tracking/tracking.ts";
import type { CheckedSource } from "./sources.ts";

const DAY = 86_400_000;
/** Posts are kept 30 days after their last update; posts with feedback 90 days (they teach the agent). */
const RETENTION_MS = 30 * DAY;
const FEEDBACK_RETENTION_MS = 90 * DAY;
/** The server's hard cap on posts written by one pass (the prompt asks for at most 3). */
export const MAX_POSTS_PER_PASS = 5;
/** The server's cap on new web (news) posts a day (feed-design.md §2). */
export const MAX_WEB_POSTS_PER_DAY = 5;

interface Row {
  id: string;
  title: string;
  body: string;
  source_type: FeedPost["sourceType"];
  source_ref: string;
  source_url: string | null;
  source_label: string | null;
  pass_id: string | null;
  status: FeedPost["status"];
  feedback: "less" | null;
  tracking_item_id: string | null;
  search_query: string | null;
  owner_only: number;
  created_at: number;
  updated_at: number;
}

export interface PostInput {
  title: string;
  body: string;
  /** Its line breaks stay (the server's own posts). */
  lines?: true;
  /** Update this post instead (the same story arrived through a new source). */
  replaces?: string;
  /** Guests don't get it. A post that was once stays so. */
  ownerOnly?: boolean;
}

/**
 * The Feed (design §11, feed-design.md): quiet posts about things worth knowing, each tied to one source.
 * A post for a source that already has one updates it in place; sources in Tracking, or that the user hid,
 * are refused. The user's actions (hide, less like this, track) stay on the rows as signals for the agent.
 */
export class Feed {
  constructor(
    private readonly db: Db,
    private readonly events: EventHub,
    private readonly tracking: Tracking,
    private readonly chats: ChatStore,
    private readonly now: () => number = Date.now,
    private readonly timeZone: () => string = () => "UTC",
  ) {}

  /** Adds or updates a post. `passId` is the turn that wrote it (the cap counts posts per pass). Returns a refusal as a string. */
  post(input: PostInput, source: CheckedSource, passId: string): { post: FeedPost; updated: boolean } | string {
    const tracked = this.tracking.openBySource(source.sourceRef);
    // The daily news run knows only news.
    if (tracked && passId.startsWith("news ")) return "The user has this page already: don't post it.";
    if (tracked) return `Already in To-do as "${tracked.title}" [${tracked.id}]: don't post it to the Feed too.`;

    if (this.tracking.noticedThread(source.sourceRef)) return "It's in the account notices in To-do: don't post it to the Feed too.";

    const bySource = this.rowBySource(source.sourceRef);
    let target: Row | undefined;
    if (input.replaces) {
      target = this.rowOrUndefined(input.replaces);
      if (!target) return `No Feed post ${input.replaces}.`;
      if (bySource && bySource.id !== target.id)
        return `Another post [${bySource.id}] already uses ${source.sourceRef}; update that one instead.`;
    } else target = bySource;

    if (target?.status === "tracked") return `The user moved this to To-do: don't post it to the Feed again.`;
    if (target?.status === "hidden")
      return `This post was hidden${target.feedback ? " (the user wants less like it)" : ""}: don't post it again.`;
    if (target?.pass_id !== passId && this.countForPass(passId) >= MAX_POSTS_PER_PASS) {
      return `That's the most posts for one pass (${MAX_POSTS_PER_PASS}); keep only what matters most.`;
    }
    if (!target && source.sourceType === "web" && this.webPostsToday() >= MAX_WEB_POSTS_PER_DAY) {
      return `That's the most news posts for today (${MAX_WEB_POSTS_PER_DAY}).`;
    }

    const now = this.now();
    const title = input.title.trim().slice(0, 80);
    const body = (input.lines ? input.body : input.body.replace(/\s+/g, " ")).trim().slice(0, input.lines ? 700 : 300);
    if (target) {
      this.db
        .query(
          `UPDATE feed_posts SET title = ?, body = ?, source_type = ?, source_ref = ?, source_url = ?, source_label = ?, search_query = ?, pass_id = ?, owner_only = MAX(owner_only, ?), updated_at = ? WHERE id = ?`,
        )
        .run(
          title,
          body,
          source.sourceType,
          source.sourceRef,
          source.sourceUrl ?? null,
          source.sourceLabel ?? null,
          source.searchQuery ?? null,
          passId,
          input.ownerOnly ? 1 : 0,
          now,
          target.id,
        );
      return { post: this.publish(target.id), updated: true };
    }
    const id = newId();
    this.db
      .query(
        `INSERT INTO feed_posts (id, title, body, source_type, source_ref, source_url, source_label, search_query, pass_id, owner_only, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        title,
        body,
        source.sourceType,
        source.sourceRef,
        source.sourceUrl ?? null,
        source.sourceLabel ?? null,
        source.searchQuery ?? null,
        passId,
        input.ownerOnly ? 1 : 0,
        now,
        now,
      );
    return { post: this.publish(id), updated: false };
  }

  /** The agent takes a post down (cancelled, wrong). It stays as a tombstone so it isn't posted again. */
  remove(id: string): FeedPost {
    this.row(id);
    this.db.query("UPDATE feed_posts SET status = 'hidden' WHERE id = ?").run(id);
    return this.publish(id);
  }

  /** The agent tracked something: a Feed post for the same source moves to Tracking (one item, one home). */
  sourceTracked(item: TrackingItem): void {
    if (!item.sourceRef) return;
    const r = this.rowBySource(item.sourceRef);
    if (!r || r.status !== "active") return;
    this.db.query("UPDATE feed_posts SET status = 'tracked', tracking_item_id = ? WHERE id = ?").run(item.id, r.id);
    this.publish(r.id);
  }

  // ---- the user's actions ----

  /** Active posts, most recently updated first. */
  list(): FeedPost[] {
    return (this.db.query("SELECT * FROM feed_posts WHERE status = 'active' ORDER BY updated_at DESC").all() as Row[]).map(toPost);
  }

  get lastSeenAt(): number | undefined {
    const v = kvGet(this.db, "feed.lastSeenAt");
    return v ? Number(v) : undefined;
  }

  markSeen(): number {
    const at = this.now();
    kvSet(this.db, "feed.lastSeenAt", String(at));
    this.events.publish({ type: "feed.seen", lastSeenAt: at });
    return at;
  }

  hide(id: string): FeedPost {
    return this.remove(id);
  }

  lessLikeThis(id: string): FeedPost {
    this.row(id);
    this.db.query("UPDATE feed_posts SET status = 'hidden', feedback = 'less' WHERE id = ?").run(id);
    return this.publish(id);
  }

  /** "Track this": a Tracking item in the main chat with the post's source; the post leaves the Feed. */
  track(id: string): { post: FeedPost; item: TrackingItem } {
    const r = this.row(id);
    if (r.status === "tracked" && r.tracking_item_id) return { post: toPost(r), item: this.tracking.get(r.tracking_item_id) };
    const { item } = this.tracking.track(this.chats.mainChatId(), {
      title: r.title,
      status: r.body,
      sourceRef: r.source_ref,
      ...(r.source_url ? { sourceUrl: r.source_url } : {}),
      ...(r.source_label ? { sourceLabel: r.source_label } : {}),
    });
    this.db.query("UPDATE feed_posts SET status = 'tracked', tracking_item_id = ? WHERE id = ?").run(item.id, id);
    return { post: this.publish(id), item };
  }

  /** Title and body search over the Feed's current posts, for the user's search box. */
  search(q: string, limit = 20): FeedPost[] {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    return this.list()
      .filter((p) => words.every((w) => `${p.title} ${p.body} ${p.sourceLabel ?? ""}`.toLowerCase().includes(w)))
      .slice(0, limit);
  }

  // ---- for the agent ----

  /**
   * Recent posts of any status, for dedupe and `replaces`. Without the owner's only ones (`all`: with them), since what
   * an assistant says or suggests from them can be read by everyone it's shared with.
   */
  recent(limit = 30, all = false): FeedPost[] {
    return (
      this.db.query("SELECT * FROM feed_posts WHERE owner_only <= ? ORDER BY updated_at DESC LIMIT ?").all(all ? 1 : 0, limit) as Row[]
    ).map(toPost);
  }

  /** A post by its id, if there is one. */
  find(id: string): FeedPost | undefined {
    const r = this.rowOrUndefined(id);
    return r && toPost(r);
  }

  /** The daily news run's own recent posts, of any status. */
  recentNews(limit = 30): FeedPost[] {
    return (
      this.db
        .query("SELECT * FROM feed_posts WHERE source_type = 'web' AND pass_id LIKE 'news %' ORDER BY updated_at DESC LIMIT ?")
        .all(limit) as Row[]
    ).map(toPost);
  }

  /** The user's latest reactions: posts they marked "less like this" or moved to Tracking. */
  signals(limit = 20): FeedPost[] {
    return (
      this.db
        .query(
          "SELECT * FROM feed_posts WHERE owner_only = 0 AND (feedback IS NOT NULL OR status = 'tracked') ORDER BY updated_at DESC LIMIT ?",
        )
        .all(limit) as Row[]
    ).map(toPost);
  }

  /** Their reactions to the daily news run's own posts. */
  newsSignals(limit = 20): FeedPost[] {
    return this.recentNews(200)
      .filter((p) => p.feedback || p.status === "tracked")
      .slice(0, limit);
  }

  /** Active posts about these sources (the changed-source join: their mail thread or event changed). */
  activeBySources(refs: string[]): FeedPost[] {
    if (!refs.length) return [];
    const rows = this.db
      .query(
        `SELECT * FROM feed_posts WHERE status = 'active' AND source_ref IN (${refs.map(() => "?").join(", ")}) ORDER BY updated_at DESC`,
      )
      .all(...refs) as Row[];
    return rows.map(toPost);
  }

  /** Removes posts past retention. */
  prune(): void {
    const now = this.now();
    const old = this.db
      .query("SELECT id FROM feed_posts WHERE (feedback IS NULL AND updated_at < ?) OR updated_at < ?")
      .all(now - RETENTION_MS, now - FEEDBACK_RETENTION_MS) as Array<{ id: string }>;
    for (const { id } of old) {
      this.db.query("DELETE FROM feed_posts WHERE id = ?").run(id);
      this.events.publish({ type: "feed.deleted", postId: id });
    }
  }

  /** New web posts on the person's day (updates to a post don't count): a run is at another time each day. */
  private webPostsToday(): number {
    const since = startOfDay(this.now(), this.timeZone());
    return (this.db.query("SELECT COUNT(*) AS n FROM feed_posts WHERE source_type = 'web' AND created_at >= ?").get(since) as { n: number })
      .n;
  }

  /** Posts one pass wrote (new or updated). */
  countForPass(passId: string): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM feed_posts WHERE pass_id = ?").get(passId) as { n: number }).n;
  }

  private publish(id: string): FeedPost {
    const post = toPost(this.row(id));
    this.events.publish({ type: "feed.upserted", post });
    return post;
  }

  private rowBySource(ref: string): Row | undefined {
    return (this.db.query("SELECT * FROM feed_posts WHERE source_ref = ?").get(ref) as Row | null) ?? undefined;
  }

  private rowOrUndefined(id: string): Row | undefined {
    return (this.db.query("SELECT * FROM feed_posts WHERE id = ?").get(id) as Row | null) ?? undefined;
  }

  private row(id: string): Row {
    const r = this.rowOrUndefined(id);
    if (!r) throw RpcError.notFound("Feed post");
    return r;
  }
}

function toPost(r: Row): FeedPost {
  return {
    id: r.id,
    title: r.title,
    body: r.body,
    sourceType: r.source_type,
    sourceRef: r.source_ref,
    ...(r.source_url ? { sourceUrl: r.source_url } : {}),
    ...(r.source_label ? { sourceLabel: r.source_label } : {}),
    status: r.status,
    ...(r.feedback ? { feedback: r.feedback } : {}),
    ...(r.tracking_item_id ? { trackingItemId: r.tracking_item_id } : {}),
    ...(r.search_query ? { searchQuery: r.search_query } : {}),
    ...(r.owner_only ? { ownerOnly: true } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
