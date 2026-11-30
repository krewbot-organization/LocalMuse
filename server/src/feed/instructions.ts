import type { FeedInstructions } from "../protocol/models.ts";
import { FEED_INSTRUCTIONS, SETUP_COMMIT, type Wiki } from "../memory/wiki.ts";

const USER_EDIT = "Edit Feed instructions";
const UNDO = "Undo the agent's change to the Feed instructions";
/** Commits that aren't the agent's: everything else that touched feed.md came from a chat or a check-in. */
const NOT_AGENT = new Set([SETUP_COMMIT, "Create memory", USER_EDIT, UNDO]);

/**
 * The Feed instructions card (feed-design.md §6 and the approved changes): feed.md in the memory wiki.
 * The agent maintains it; the card shows the agent's latest change in one line, with Undo, and the user
 * can edit it too.
 */
export class FeedInstructionsPage {
  constructor(private readonly wiki: Wiki) {}

  text(): string {
    return this.wiki.read(FEED_INSTRUCTIONS);
  }

  async get(): Promise<FeedInstructions> {
    const latest = await this.latestAgentChange();
    if (!latest) return { text: this.text() };
    const { added, removed } = await this.wiki.pageChange(latest.hash, FEED_INSTRUCTIONS);
    const summary =
      added.length && removed.length
        ? `Changed to “${added[0]}”`
        : added.length
          ? `Added “${added[0]}”`
          : removed.length
            ? `Removed “${removed[0]}”`
            : "Edited";
    const more = Math.max(added.length, removed.length) > 1 ? " and more" : "";
    return { text: this.text(), lastAgentChange: { at: latest.at, summary: oneLine(summary + more, 140) } };
  }

  async set(text: string): Promise<FeedInstructions> {
    await this.wiki.write(FEED_INSTRUCTIONS, text.endsWith("\n") ? text : `${text}\n`, USER_EDIT);
    return this.get();
  }

  /** Puts back the page as it was before the agent's latest change. Nothing to undo → unchanged. */
  async undo(): Promise<FeedInstructions> {
    const latest = await this.latestAgentChange();
    if (latest) await this.wiki.write(FEED_INSTRUCTIONS, await this.wiki.pageBefore(latest.hash, FEED_INSTRUCTIONS), UNDO);
    return this.get();
  }

  /** The newest commit to feed.md, if the agent made it (a later user edit or undo means there's nothing to show). */
  private async latestAgentChange() {
    const [latest] = await this.wiki.pageHistory(FEED_INSTRUCTIONS, 1);
    return latest && !NOT_AGENT.has(latest.subject) ? latest : undefined;
  }
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}
