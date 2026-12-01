import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { logger } from "../core/log.ts";

const log = logger("memory");

/**
 * The memory (decided 2026-11-30): two pages, the only ones the user sees and edits. SOUL.md is who the assistant
 * is (it may grow into it and edit it, and tells the user when it does); MEMORY.md is what it knows about the
 * user, as bullets it may group under headings of its own. Feed interests live in MEMORY.md too.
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
  "MEMORY.md": `# MEMORY.md

What I know about you, kept short. Ask me to change anything, or edit it here.
`,
};

export const SOUL = "SOUL.md";
export const MEMORY = "MEMORY.md";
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
    for (const [name, content] of Object.entries(SEED)) {
      // "wx": never through a link the agent left in a page's place.
      try {
        writeFileSync(join(this.dir, name), content, { flag: "wx" });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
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
    writeFileSync(join(this.dir, ".git", "info", "exclude"), `${BROKEN_PREFIX}*\n`);
    if (!fresh) {
      // Its refs and the objects they reach are readable (a broken ref or a truncated object fails here).
      await this.git("rev-parse", "--verify", "HEAD");
      await this.git("fsck", "--connectivity-only", "--no-dangling", "--no-progress");
    }
    // Pages added in a newer version (or, made now, all of them).
    await this.commitNow(fresh ? firstCommit : SETUP_COMMIT);
  }

  read(name: string): string {
    const path = this.page(name);
    if (!path) return "";
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (err) {
      if (["ENOENT", "ELOOP"].includes((err as NodeJS.ErrnoException).code ?? "")) return "";
      throw err;
    }
    try {
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  }

  write(name: string, content: string, commitMessage: string): Promise<string | undefined> {
    return this.serialized(async () => {
      const path = this.page(name);
      if (!path) throw new Error(`${name} isn't a page in the memory wiki`);
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW);
      try {
        writeFileSync(fd, content);
      } finally {
        closeSync(fd);
      }
      return this.commitNow(commitMessage);
    });
  }

  /** A page's path, or undefined when its folder is outside the wiki. The page itself is opened with O_NOFOLLOW: the
   *  agent can make symlinks in its sandbox, and this process isn't sandboxed. As the Library does for the workspace.
   *  shortcut: a folder swapped for a link between this check and the open still races; openat when it matters. */
  private page(name: string): string | undefined {
    const path = join(this.dir, name);
    try {
      const parent = realpathSync(dirname(path));
      const root = realpathSync(this.dir);
      return parent === root || parent.startsWith(root + sep) ? path : undefined;
    } catch {
      return undefined;
    }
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
