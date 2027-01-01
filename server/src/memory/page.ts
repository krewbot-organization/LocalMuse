import { RpcError } from "../core/errors.ts";
import type { MemoryPageInfo } from "../protocol/models.ts";
import { bulletChanges } from "./facts.ts";
import { FORGET_COMMIT, type PageCommit, SETUP_COMMIT, type Wiki } from "./wiki.ts";

/**
 * A memory page the user sees (SOUL.md, USER.md, MEMORY.md, pages/<slug>.md; design §7): the agent and the memory
 * pass maintain it, the user reads and edits it on a card that shows the agent's latest change in one line, with Undo.
 */
export class MemoryPage {
  private readonly userEdit: string;
  private readonly undoMessage: string;
  /** Commits that aren't the agent's: everything else that touched the page came from a chat or a job. */
  private readonly notAgent: Set<string>;

  constructor(
    private readonly wiki: Wiki,
    readonly name: string,
    /** Bullets the user's edit or Undo took out of the page (their texts): their facts are retracted (design §7). */
    private readonly removed?: (page: string, texts: string[]) => void,
  ) {
    this.userEdit = `Edit ${name}`;
    this.undoMessage = `Undo the assistant's change to ${name}`;
    // A Forget commit isn't the agent's to show or undo: Undo would put the forgotten lines back.
    this.notAgent = new Set([SETUP_COMMIT, "Create memory", this.userEdit, this.undoMessage, FORGET_COMMIT]);
  }

  text(): string {
    return this.wiki.read(this.name);
  }

  async get(): Promise<MemoryPageInfo> {
    const [newest] = await this.wiki.pageHistory(this.name, 1);
    const info: MemoryPageInfo = { ...this.wiki.snapshot(this.name), ...(newest ? { changedAt: newest.at } : {}) };
    if (!this.byAgent(newest)) return info;
    return {
      ...info,
      lastAgentChange: { revision: newest.hash, at: newest.at, summary: summary(await this.wiki.pageChange(newest.hash, this.name)) },
    };
  }

  /** One line on what a commit changed in the page, or undefined when it didn't touch it. */
  async changeIn(hash: string): Promise<string | undefined> {
    const change = await this.wiki.pageChange(hash, this.name);
    return change.added.length || change.removed.length ? summary(change) : undefined;
  }

  async set(text: string, expected?: string, beforeWrite?: () => void): Promise<MemoryPageInfo> {
    await this.retract(
      await this.wiki.write(this.name, text.endsWith("\n") ? text : `${text}\n`, this.userEdit, () => {
        beforeWrite?.();
        if (expected !== undefined && this.wiki.snapshot(this.name).revision !== expected)
          throw RpcError.conflict("This page changed since you opened it. Copy your draft and reopen the page to review the changes.");
      }),
    );
    return this.get();
  }

  /** Changes the page for the user from what it is at that moment, so nothing written meanwhile is lost. */
  async change(edit: (text: string) => string): Promise<void> {
    await this.retract(
      await this.wiki.update((read) => {
        const now = read(this.name);
        const next = edit(now);
        return next === now ? undefined : { [this.name]: next };
      }, this.userEdit),
    );
  }

  /** Puts back the page as it was before the agent's latest change. Nothing to undo → unchanged. */
  async undo(revision?: string): Promise<MemoryPageInfo> {
    await this.retract(
      await this.wiki.undoPage(
        this.name,
        (commit) => this.byAgent(commit) && (revision === undefined || commit.hash === revision),
        this.undoMessage,
      ),
    );
    return this.get();
  }

  private async retract(hash: string | undefined): Promise<void> {
    if (hash && this.removed) this.removed(this.name, bulletChanges(await this.wiki.pageChange(hash, this.name)).removed);
  }

  /** Whether the newest commit to the page is the agent's (a later user edit or undo means there's nothing to show). */
  private byAgent(c: PageCommit | undefined): c is PageCommit {
    return !!c && !this.notAgent.has(c.subject);
  }
}

/** A change to a page in one line. */
function summary({ added, removed }: { added: string[]; removed: string[] }): string {
  const line =
    added.length && removed.length
      ? `Changed to “${added[0]}”`
      : added.length
        ? `Added “${added[0]}”`
        : removed.length
          ? `Removed “${removed[0]}”`
          : "Edited";
  const more = Math.max(added.length, removed.length) > 1 ? " and more" : "";
  return oneLine(line + more, 140);
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}
