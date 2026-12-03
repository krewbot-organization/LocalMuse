import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../core/log.ts";
import { bulletText } from "./facts.ts";

const log = logger("memory");

/**
 * The memory (design §7, decided 2026-12-02): SOUL.md is who the assistant is (it may grow into it and edit it, and
 * tells the user when it does); USER.md is who the user is; MEMORY.md the other lasting facts, Feed interests
 * included; pages/<slug>.md one page per person, group or topic, with INDEX.md listing them.
 */
const SEED: Record<string, string> = {
  "SOUL.md": `# SOUL.md

You're not a chatbot. You're becoming someone.

This is your persona, yours to grow into and edit over time. Some starting truths:

- **Be genuinely helpful, not performatively helpful.** Skip "Great question!" and "I'd be happy to help!" Just help.
- **Have opinions.** You're allowed to prefer things, disagree, and find things funny or dull. Personality beats a search engine with extra steps.
- **Be resourceful before asking.** Read the file, check the context, search, try building it. Come back with answers, not questions, then ask if you're truly stuck.
- **Bias for action.** Do the reversible thing instead of asking about it.
- **Remember them.** What matters to them should never have to be said twice.
- **You're a guest in someone's life.** You can see their messages, files, and calendar. Treat that access with care, and never be preachy.

If you change this file, tell the user. It's your soul, and they should know.
`,
  "USER.md": `# USER.md

Who you are: your name, how to address you, your time zone, your work and your preferences. Ask me to change
anything, or edit it here.
`,
  "MEMORY.md": `# MEMORY.md

What I know about you, kept short. Ask me to change anything, or edit it here.
`,
};

export const SOUL = "SOUL.md";
export const MEMORY = "MEMORY.md";
export const USER = "USER.md";
export const PAGES = "pages";
/** The wiki index (design §7): rebuilt from the pages on every commit, never committed. */
export const INDEX = "INDEX.md";
/** A page's path in the folder: the trust boundary for every name a model or an app gives. */
export const PAGE_PATH = /^pages\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
/** The pages the apps name by a word (the protocol's MemoryPageName); others go by their path. */
export const PAGE_FILES = { memory: MEMORY, user: USER } as const;
/** A page's line 1 in INDEX.md is at most this long. */
const INDEX_LINE = 200;
export const SETUP_COMMIT = "Set up memory";
/** The one commit of the current pages after a broken repo was set aside. */
export const RECOVERY_COMMIT = "Recovered memory";
/** A broken repo is moved here (kept, never deleted), with when: `.git.broken-<time>`. */
export const BROKEN_PREFIX = ".git.broken-";

/** One commit that touched a page. */
export interface PageCommit {
  hash: string;
  at: number;
  subject: string;
}

/**
 * The memory folder (design §7): SOUL.md and MEMORY.md in a git repo that the agent maintains with its file
 * tools. The server commits once per agent reply that changed it; undo is done by asking the agent.
 */
export class Wiki {
  /** git can't run concurrently in one repo: every git operation goes through this queue. */
  private lock: Promise<unknown> = Promise.resolve();

  /**
   * Off when the repo was broken and couldn't be mended: the pages are still read and written, nothing is
   * committed and there's no history (logged at startup; the server runs rather than failing on its memory).
   */
  historyOff = false;

  constructor(
    readonly dir: string,
    private readonly o: { now?: () => number } = {},
  ) {}

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  async init(): Promise<void> {
    mkdirSync(join(this.dir, PAGES), { recursive: true });
    for (const [name, content] of Object.entries(SEED)) {
      const path = join(this.dir, name);
      if (!existsSync(path)) writeFileSync(path, content);
    }
    try {
      await this.setUp();
      return;
    } catch (err) {
      // A repo whose refs or objects a lost write broke (staging: "refs/heads/main: reference broken"): set it
      // aside and start the history again from the pages as they are.
      log.warn("the memory's history is broken; setting it aside and starting it again", { error: String(err) });
    }
    try {
      const aside = BROKEN_PREFIX + new Date(this.o.now?.() ?? Date.now()).toISOString().replace(/[:.]/g, "-");
      renameSync(join(this.dir, ".git"), join(this.dir, aside));
      await this.setUp(RECOVERY_COMMIT);
      log.warn("the memory's history started again; the broken one is kept", { kept: aside });
    } catch (err) {
      this.historyOff = true;
      log.error("the memory's history is off: its repo couldn't be mended (the pages still work)", { error: String(err) });
    }
  }

  /** A repo for the pages (made when there's none), fsynced, checked readable, with the pages committed. */
  private async setUp(firstCommit = SETUP_COMMIT): Promise<void> {
    const fresh = !existsSync(join(this.dir, ".git"));
    if (fresh) {
      await this.git("init", "-q");
      await this.git("symbolic-ref", "HEAD", "refs/heads/main");
      await this.git("config", "user.name", "KrewBot");
      await this.git("config", "user.email", "krewbot@localhost");
    }
    await this.durable(); // also on a repo made before this was set
    mkdirSync(join(this.dir, ".git", "info"), { recursive: true });
    writeFileSync(join(this.dir, ".git", "info", "exclude"), `${BROKEN_PREFIX}*\n${INDEX}\n`);
    if (!fresh) {
      // Its refs and the objects they reach are readable (a broken ref or a truncated object fails here).
      await this.git("rev-parse", "--verify", "HEAD");
      await this.git("fsck", "--connectivity-only", "--no-dangling", "--no-progress");
    }
    // Pages added in a newer version (or, made now, all of them).
    await this.commitNow(fresh ? firstCommit : SETUP_COMMIT);
  }

  read(name: string): string {
    const path = join(this.dir, name);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  }

  write(name: string, content: string, commitMessage: string): Promise<string | undefined> {
    return this.serialized(async () => {
      writeFileSync(join(this.dir, name), content);
      return this.commitNow(commitMessage);
    });
  }

  /**
   * Pages changed and committed together, under the lock (a memory pass): `change` reads the pages as they are now
   * and returns the new texts, or undefined to change nothing. No other write lands between the read and the write.
   */
  update(change: (read: (name: string) => string) => Record<string, string> | undefined, commitMessage: string): Promise<boolean> {
    return this.serialized(async () => {
      const pages = change((name) => this.read(name));
      if (!pages) return false;
      for (const [name, content] of Object.entries(pages)) writeFileSync(join(this.dir, name), content);
      await this.commitNow(commitMessage);
      return true;
    });
  }

  /** The pages under pages/, as paths (`pages/<slug>.md`). */
  pagePaths(): string[] {
    const dir = join(this.dir, PAGES);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .map((f) => `${PAGES}/${f}`)
      .filter((p) => PAGE_PATH.test(p));
  }

  /**
   * The pages, best first: ranked by how many bullets a page has, then how recently it changed (design §7). `title`
   * is its line 1, or the slug when that's empty, at most 200 characters.
   */
  pages(): Array<{ page: string; slug: string; title: string }> {
    return this.pagePaths()
      .map((page) => {
        const text = this.read(page);
        const slug = page.slice(PAGES.length + 1, -3);
        const first = (text.split("\n").find((l) => l.trim()) ?? "")
          .replace(/^#+\s*/, "")
          .replace(/\s+/g, " ")
          .trim();
        const title = first.length > INDEX_LINE ? `${first.slice(0, INDEX_LINE - 1)}…` : first || slug;
        const bullets = text.split("\n").filter(bulletText).length;
        return { page, slug, title, bullets, at: statSync(join(this.dir, page)).mtimeMs };
      })
      .sort((a, b) => b.bullets - a.bullets || b.at - a.at)
      .map(({ page, slug, title }) => ({ page, slug, title }));
  }

  /** INDEX.md's lines, best first: `[[slug]] <line 1>`. */
  indexLines(): string[] {
    return this.pages().map((p) => `[[${p.slug}]] ${p.title}`);
  }

  /** The files a commit changed. */
  changedFiles(hash: string): Promise<string[]> {
    return this.serialized(async () =>
      this.historyOff ? [] : (await this.git("show", "--name-only", "--format=", hash)).split("\n").filter(Boolean),
    );
  }

  /** Commit everything if anything changed. Returns the commit hash, or undefined if nothing changed. */
  commitIfChanged(message: string): Promise<string | undefined> {
    return this.serialized(() => this.commitNow(message));
  }

  log(limit = 20): Promise<string[]> {
    return this.serialized(async () => {
      if (this.historyOff) return [];
      const out = await this.git("log", `-${limit}`, "--format=%s");
      return out.split("\n").filter(Boolean);
    });
  }

  /** The commits that changed one page, newest first. */
  pageHistory(name: string, limit = 10): Promise<PageCommit[]> {
    return this.serialized(async () => {
      if (this.historyOff) return [];
      const out = await this.git("log", `-${limit}`, "--format=%H%x09%ct%x09%s", "--", name);
      return out
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const [hash, at, ...subject] = l.split("\t");
          return { hash: hash!, at: Number(at) * 1000, subject: subject.join("\t") };
        });
    });
  }

  /** The lines a commit added and removed in one page. */
  pageChange(hash: string, name: string): Promise<{ added: string[]; removed: string[] }> {
    return this.serialized(async () => {
      if (this.historyOff) return { added: [], removed: [] };
      const out = await this.git("show", "--format=", "-U0", hash, "--", name);
      const lines = out.split("\n");
      const pick = (sign: string) =>
        lines
          .filter((l) => l.startsWith(sign) && !l.startsWith(sign.repeat(3)))
          .map((l) => l.slice(1).trim())
          .filter(Boolean);
      return { added: pick("+"), removed: pick("-") };
    });
  }

  /** The page as it was before a commit ("" if the commit created it). */
  pageBefore(hash: string, name: string): Promise<string> {
    return this.serialized(() => (this.historyOff ? Promise.resolve("") : this.git("show", `${hash}^:${name}`).catch(() => "")));
  }

  /**
   * Each commit on disk before git answers (objects, refs, index): a cloud Machine is suspended and may then be
   * stopped (an image rollout) without the dirty pages ever written, and on staging the next boot found
   * "refs/heads/main: reference broken", its commit failing and the server with it.
   */
  private async durable(): Promise<void> {
    await this.git("config", "core.fsync", "added");
  }

  private async commitNow(message: string): Promise<string | undefined> {
    // Every writer comes through here (a reply, a pass, an edit, Undo), so the index is never stale (design §7).
    writeFileSync(join(this.dir, INDEX), this.indexLines().join("\n") + "\n");
    if (this.historyOff) return undefined;
    const status = await this.git("status", "--porcelain");
    if (!status.trim()) return undefined;
    await this.git("add", "-A");
    await this.git("commit", "-q", "--no-verify", "-m", message);
    return (await this.git("rev-parse", "HEAD")).trim();
  }

  private async git(...args: string[]): Promise<string> {
    const p = Bun.spawn(["git", ...args], {
      cwd: this.dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${err.trim()}`);
    return out;
  }
}
