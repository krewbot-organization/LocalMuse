import type { MemoryPageInfo, MemoryPageName } from "../protocol/models.ts";
import { SETUP_COMMIT, type Wiki } from "./wiki.ts";

/**
 * One of the two pages the user sees (SOUL.md, MEMORY.md; decided 2026-11-30): the agent maintains it, the
 * user reads and edits it on a card that shows the agent's latest change in one line, with Undo.
 */
export class MemoryPage {
  private readonly userEdit: string;
  private readonly undoMessage: string;
  /** Commits that aren't the agent's: everything else that touched the page came from a chat or a job. */
  private readonly notAgent: Set<string>;

  constructor(
    private readonly wiki: Wiki,
    readonly name: string,
    readonly page: MemoryPageName,
  ) {
    this.userEdit = `Edit ${name}`;
    this.undoMessage = `Undo the assistant's change to ${name}`;
    this.notAgent = new Set([SETUP_COMMIT, "Create memory", this.userEdit, this.undoMessage]);
  }

  text(): string {
    return this.wiki.read(this.name);
  }

  async get(): Promise<MemoryPageInfo> {
    const [newest] = await this.wiki.pageHistory(this.name, 1);
    const info: MemoryPageInfo = { page: this.page, text: this.text(), ...(newest ? { changedAt: newest.at } : {}) };
    const latest = newest && !this.notAgent.has(newest.subject) ? newest : undefined;
    if (!latest) return info;
    return { ...info, lastAgentChange: { at: latest.at, summary: await this.summary(latest.hash) } };
  }

  /** One line on what a commit changed in the page, or undefined when it didn't touch it. */
  async changeIn(hash: string): Promise<string | undefined> {
    const { added, removed } = await this.wiki.pageChange(hash, this.name);
    return added.length || removed.length ? this.summary(hash) : undefined;
  }

  private async summary(hash: string): Promise<string> {
    const { added, removed } = await this.wiki.pageChange(hash, this.name);
    const summary =
      added.length && removed.length
        ? `Changed to “${added[0]}”`
        : added.length
          ? `Added “${added[0]}”`
          : removed.length
            ? `Removed “${removed[0]}”`
            : "Edited";
    const more = Math.max(added.length, removed.length) > 1 ? " and more" : "";
    return oneLine(summary + more, 140);
  }

  async set(text: string): Promise<MemoryPageInfo> {
    await this.wiki.write(this.name, text.endsWith("\n") ? text : `${text}\n`, this.userEdit);
    return this.get();
  }

  /** Puts back the page as it was before the agent's latest change. Nothing to undo → unchanged. */
  async undo(): Promise<MemoryPageInfo> {
    const latest = await this.latestAgentChange();
    if (latest) await this.wiki.write(this.name, await this.wiki.pageBefore(latest.hash, this.name), this.undoMessage);
    return this.get();
  }

  /** The newest commit to the page, if the agent made it (a later user edit or undo means there's nothing to show). */
  private async latestAgentChange() {
    const [latest] = await this.wiki.pageHistory(this.name, 1);
    return latest && !this.notAgent.has(latest.subject) ? latest : undefined;
  }
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}
