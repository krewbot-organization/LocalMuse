import type { ChatStore } from "../chats/chat-store.ts";
import { logger } from "../core/log.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import type { Feed } from "../feed/feed.ts";
import { ideasText, IDEA_TOOLS } from "../mcp/tools/ideas.ts";
import type { NeutralCall } from "../permissions/guard.ts";
import type { FeedPost, Space, TrackingItem } from "../protocol/models.ts";
import { localTime } from "../schedules/recurrence.ts";
import type { HiddenTurn, HiddenTurnResult } from "../turns/turn-runner.ts";
import type { IdeaNeed } from "./catalog.ts";
import { type Ideas, MAX_ADDED_PER_PASS } from "./ideas.ts";

const log = logger("ideas");
/** ideas.md: the pass's step limit. */
export const MAX_STEPS = 10;
const TOOLS: ReadonlySet<string> = new Set(IDEA_TOOLS);
const NEEDS: Record<IdeaNeed, string> = {
  mail: "mail",
  calendar: "a calendar",
  search: "web search",
  browser: "the browser",
  mac: "the Mac (Calendar, Reminders, Notes, Contacts, Messages, files)",
};

export interface IdeasPassDeps {
  db: Db;
  /** The alpha (ideas.md): off, the pass never runs. */
  on(): boolean;
  /** Follows the check-in's on/off switch. */
  enabled(): boolean;
  modelReady(): boolean;
  fastModel(): string | undefined;
  timeZone(): string;
  ideas: Ideas;
  openTodos(): TrackingItem[];
  feed: Pick<Feed, "recent">;
  spaces(): Space[];
  /** USER.md and NOW.md. */
  userMd(): string;
  nowMd(): string;
  /** What's set up: the catalog's needs, and what the pass's ideas may count on. */
  setUp(): ReadonlySet<IdeaNeed>;
  /** Its system prompt: SOUL.md and MEMORY.md. */
  systemPrompt(): string;
  chats: ChatStore;
  runHidden(t: HiddenTurn): Promise<HiddenTurnResult>;
  /** The pass ran: the hosted clock may sleep sooner (Cost 3). */
  afterRun?: () => void;
  now?: () => number;
}

export type IdeasOutcome =
  { ran: false; reason: "off" | "disabled" | "not_due" | "no_model" | "busy" } | { ran: true; ok: boolean; added: number };

/**
 * The daily ideas pass (docs/localmuse/ideas.md, alpha): once a day, right after the morning check-in (like the
 * news pass), a hidden run on the fast model reads what the assistant already knows (in its prompt: nothing is
 * fetched) and proposes at most three personal ideas, retiring ones that no longer fit. It has only the idea
 * tools: no mail, web, files, shell or browser. There is no "run now".
 */
export class IdeasPass {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;
  private readonly now: () => number;

  constructor(private readonly d: IdeasPassDeps) {
    this.now = d.now ?? Date.now;
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), 60_000);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Now when today's morning check-in has run and the pass hasn't (WakeClock); never while it can't run. */
  nextDueAt(): number | undefined {
    if (!this.d.on() || !this.d.enabled() || !this.d.modelReady()) return undefined;
    const today = dayOf(this.now(), this.d.timeZone());
    return kvGet(this.d.db, "checkIn.lastDay") === today && kvGet(this.d.db, "ideas.lastDay") !== today ? this.now() : undefined;
  }

  /** Runs the pass if today's morning check-in has run and the pass hasn't. Called every minute. */
  async tick(): Promise<IdeasOutcome> {
    if (!this.d.on()) return { ran: false, reason: "off" };
    if (!this.d.enabled()) return { ran: false, reason: "disabled" };
    const tz = this.d.timeZone();
    const today = dayOf(this.now(), tz);
    if (kvGet(this.d.db, "checkIn.lastDay") !== today || kvGet(this.d.db, "ideas.lastDay") === today)
      return { ran: false, reason: "not_due" };
    if (!this.d.modelReady()) return { ran: false, reason: "no_model" };
    if (this.running) return { ran: false, reason: "busy" };
    this.running = true;
    try {
      kvSet(this.d.db, "ideas.lastDay", today); // once a day, even if it fails
      this.d.ideas.retireDue();
      const passId = `ideas ${new Date(this.now()).toISOString()}`;
      let steps = 0;
      const result = await this.d.runHidden({
        chatId: this.d.chats.mainChatId(),
        passId,
        prompt: this.prompt(tz),
        model: this.d.fastModel(),
        timeZone: tz,
        systemPrompt: this.d.systemPrompt(),
        krewbotTools: TOOLS,
        refuse: (call) => {
          if (++steps > MAX_STEPS) return "That's the step limit for the ideas pass: finish now.";
          return refuse(call);
        },
      });
      const added = this.d.ideas.countForPass(passId);
      if (!result.ok) log.warn("ideas pass failed", { error: result.error });
      else log.info("ideas pass done", { tools: result.toolCalls.length, added });
      return { ran: true, ok: result.ok, added };
    } finally {
      this.running = false;
      this.d.afterRun?.();
    }
  }

  private prompt(tz: string): string {
    const setUp = [...this.d.setUp()];
    const todos = this.d.openTodos();
    const posts = this.d.feed.recent(20);
    const spaces = this.d.spaces();
    const context = [
      `Current time: ${new Date(this.now()).toLocaleString("en-US", { timeZone: tz, dateStyle: "full", timeStyle: "short" })} (${tz})`,
      section("USER.md", this.d.userMd()),
      section("NOW.md", this.d.nowMd()),
      todos.length
        ? `Open To-do items:\n${todos.map((i) => `- “${i.title}”: ${i.status}${i.dueDate ? ` (due ${i.dueDate})` : ""}`).join("\n")}`
        : "The To-do list is empty.",
      posts.length ? `Recent Feed posts (newest first):\n${posts.map((p) => `- ${postLine(p)}`).join("\n")}` : "The Feed is empty.",
      spaces.length ? `Spaces:\n${spaces.map((s) => `- ${s.name}: “${s.title}”`).join("\n")}` : "No Spaces yet.",
      ideasText(this.d.ideas),
      `Set up: ${setUp.length ? setUp.map((n) => NEEDS[n]).join("; ") : "nothing beyond KrewBot itself"}. Always there: chats, Spaces, schedules and reminders, To-do, memory.${
        setUp.length < Object.keys(NEEDS).length
          ? ` Not set up: ${(Object.keys(NEEDS) as IdeaNeed[])
              .filter((n) => !setUp.includes(n))
              .map((n) => NEEDS[n])
              .join("; ")}.`
          : ""
      }`,
    ];
    return `<context>\n${context.join("\n\n")}\n</context>\n\n${INSTRUCTIONS}`;
  }
}

/** The idea tools only (ideas.md): no mail, web, files, shell or browser. */
function refuse(call: NeutralCall): string | undefined {
  if (call.kind === "krewbot" && TOOLS.has(call.tool)) return undefined;
  if (call.kind === "safe") return undefined;
  return "Not available in the ideas pass: it can only use idea_add, idea_retire and idea_list.";
}

const INSTRUCTIONS = `[KrewBot ideas pass] You are running on your own once a day; the user doesn't see this session. Propose things you could build or do for the user, for their Ideas page, from what you already know about them (above, and MEMORY.md in your system prompt).

- At most ${MAX_ADDED_PER_PASS} new ideas (idea_add), fewer is better; adding none is a normal result when nothing is worth proposing.
- Each idea is grounded in something you read here: a To-do item, a Feed post, a Space, a memory line. Say which in basis. Never invent facts about the user.
- Write the title and summary in the user's own language (the one their memory, To-do and Feed are written in) and in the first person: “I can…”, “Give me X, I'll…”. Concrete and specific to them, not generic.
- Only what you can really do with what's set up (listed above), with your own tools: Spaces, schedules and reminders, To-do, memory, drafts (never sending without the user), and the browser, web search or Mac only when they're set up. Nothing that pays or sends on its own.
- Don't repeat a live idea, a past one or a catalog idea the user already started. Respect "not interested" and its reasons (too specific, repetitive, not relevant…): don't propose that kind again. Lean toward what the user asked more of.
- Retire live ideas that no longer fit (idea_retire): done another way, past, or no longer relevant. Give an idea about a date an expiresOn.

Finish with one line saying what you added or retired, or "Nothing new."`;

function section(name: string, text: string): string {
  const t = text.trim();
  return t ? `${name}:\n${t}` : `${name} is empty.`;
}

function postLine(p: FeedPost): string {
  const state =
    p.status === "tracked" ? " (moved to To-do)" : p.status === "hidden" ? (p.feedback ? " (hidden: less like this)" : " (hidden)") : "";
  return `“${p.title}”: ${p.body}${state}`;
}

function dayOf(ms: number, tz: string): string {
  const t = localTime(ms, tz);
  return `${t.year}-${String(t.month).padStart(2, "0")}-${String(t.day).padStart(2, "0")}`;
}
