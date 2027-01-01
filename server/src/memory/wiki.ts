import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { revision } from "../core/revision.ts";
import { logger } from "../core/log.ts";
import { lowPriority } from "../core/low-priority.ts";
import { readInside, statInside, writeInside } from "../core/no-links.ts";
import { bulletText } from "./facts.ts";
import { systemBin } from "../core/system-bin.ts";

const log = logger("memory");

/**
 * The memory (design §7, decided 2026-12-02): SOUL.md is who the assistant is (it may grow into it and edit it, and
 * tells the user when it does); USER.md is who the user is; MEMORY.md the other lasting facts, Feed interests
 * included; NOW.md what's going on now (the nightly pass rewrites it); pages/<slug>.md one page per person, group or
 * topic, with INDEX.md listing them.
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
  "NOW.md": `# NOW.md

What's going on now: your current projects, what you've committed to, open threads. I rewrite it every night.
`,
};

export const SOUL = "SOUL.md";
export const MEMORY = "MEMORY.md";
export const USER = "USER.md";
export const NOW = "NOW.md";
export const PAGES = "pages";
/** The wiki index (design §7): rebuilt from the pages on every commit, never committed. */
export const INDEX = "INDEX.md";
/** A page's path in the folder: the trust boundary for every name a model or an app gives. */
export const PAGE_PATH = /^pages\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
/** The pages the apps name by a word (the protocol's MemoryPageName); others go by their path. */
export const PAGE_FILES = { memory: MEMORY, user: USER, now: NOW } as const;
/** A page's line 1 in INDEX.md is at most this long. */
const INDEX_LINE = 200;
export const SETUP_COMMIT = "Set up memory";
/** What forgetting commits: the subject itself is never in a commit message. */
export const FORGET_COMMIT = "Forget what the user asked";
/** Commit subjects that mean the user wrote the lines: an edit on a card, or Undo of the assistant's change. */
export const isUserCommit = (subject: string) => subject.startsWith("Edit ") || subject.startsWith("Undo the assistant's change to ");
/** The one commit of the current pages after a broken repo was set aside. */
export const RECOVERY_COMMIT = "Recovered memory";
/** A broken repo is moved beside it (kept, never deleted), with when: `memory.git.broken-<time>` (`.git.broken-<time>` in the folder, before 2026-12-04). */
export const BROKEN_PREFIX = ".git.broken-";
/**
 * The memory's git config, written whole at every start: nothing in it runs a program (security audit #5). fsync:
 * each commit is on disk before git answers (objects, refs, index): a cloud Machine is suspended and may then be
 * stopped (an image rollout) without the dirty pages ever written, and on staging the next boot found
 * "refs/heads/main: reference broken", its commit failing and the server with it.
 */
const GIT_CONFIG = `[core]
\trepositoryformatversion = 0
\tfilemode = true
\tbare = false
\tlogallrefupdates = true
\tfsync = added
[user]
\tname = KrewBot
\temail = krewbot@localhost
`;
/**
 * Every git call: no hooks, no fsmonitor, and no config but the repo's own (rewritten above), so no filter, diff or
 * merge driver can run (the agent writes the work tree, .gitattributes included).
 */
const HARDENED = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"];

/** One commit that touched a page. */
export interface PageCommit {
  hash: string;
  at: number;
  subject: string;
}

/**
 * The memory folder (design §7): SOUL.md and MEMORY.md in a git repo that the agent maintains with its file
 * tools. The server commits once per agent reply that changed it; undo is done by asking the agent. The repo itself
 * (`gitDir`) is in the server's private data folder, out of the agent's reach (security audit 2026-12-03, #5): the
 * agent writes only the pages.
 */
export class Wiki {
  /** git can't run concurrently in one repo: every git operation goes through this queue. */
  private lock: Promise<unknown> = Promise.resolve();

  /**
   * Off when the repo was broken and couldn't be mended: the pages are still read and written, nothing is
   * committed and there's no history (logged at startup; the server runs rather than failing on its memory).
   */
  historyOff = false;

  /** How many forgets have started: a pass that read memory before one throws its result away (it may hold the words). */
  forgets = 0;

  constructor(
    readonly dir: string,
    readonly gitDir: string,
    private readonly o: { now?: () => number; git?: string } = {},
  ) {}

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  async init(): Promise<void> {
    mkdirSync(join(this.dir, PAGES), { recursive: true });
    for (const [name, content] of Object.entries(SEED))
      if (!lstatSync(join(this.dir, name), { throwIfNoEntry: false })) writeInside(this.dir, name, content);
    this.adoptOldRepo();
    try {
      await this.setUp();
      return;
    } catch (err) {
      // A repo whose refs or objects a lost write broke (staging: "refs/heads/main: reference broken"): set it
      // aside and start the history again from the pages as they are.
      log.warn("the memory's history is broken; setting it aside and starting it again", { error: String(err) });
    }
    try {
      const aside = `${this.gitDir}.broken-${new Date(this.o.now?.() ?? Date.now()).toISOString().replace(/[:.]/g, "-")}`;
      renameSync(this.gitDir, aside);
      await this.setUp(RECOVERY_COMMIT);
      log.warn("the memory's history started again; the broken one is kept", { kept: aside });
    } catch (err) {
      this.historyOff = true;
      log.error("the memory's history is off: its repo couldn't be mended (the pages still work)", { error: String(err) });
    }
  }

  /**
   * The repo that was in the folder (memory/.git, before 2026-12-04) moves to the private one, once: only a real
   * folder (never a link), and only while there's no private repo yet. Its config and hooks are replaced (setUp),
   * since the agent could write them. A .git left in the folder after that is the agent's: git never reads it.
   */
  private adoptOldRepo(): void {
    const old = join(this.dir, ".git");
    if (existsSync(this.gitDir) || !lstatSync(old, { throwIfNoEntry: false })?.isDirectory()) return;
    mkdirSync(dirname(this.gitDir), { recursive: true });
    try {
      renameSync(old, this.gitDir);
    } catch (err) {
      // Another file system (a user folder elsewhere): leave it, and start a history of its own.
      log.warn("couldn't move the memory's history into the data folder; starting a new one", { error: String(err) });
      return;
    }
    rmSync(join(this.gitDir, "hooks"), { recursive: true, force: true });
    log.info("moved the memory's history into the data folder");
  }

  /** A repo for the pages (made when there's none), fsynced, checked readable, with the pages committed. */
  private async setUp(firstCommit = SETUP_COMMIT): Promise<void> {
    const fresh = !existsSync(this.gitDir);
    if (fresh) {
      await this.git("init", "-q");
      await this.git("symbolic-ref", "HEAD", "refs/heads/main");
    }
    // Written whole, also on a repo made before fsync was set: only the server writes it now, but a repo moved from
    // the folder had a config the agent could change.
    // The server's alone: a repo moved from a container's shared folder kept the engine user's group.
    chmodSync(this.gitDir, 0o700);
    writeFileSync(join(this.gitDir, "config"), GIT_CONFIG);
    mkdirSync(join(this.gitDir, "info"), { recursive: true });
    writeFileSync(join(this.gitDir, "info", "exclude"), `${BROKEN_PREFIX}*\n${INDEX}\n`);
    if (!fresh) {
      // Its refs and the objects they reach are readable (a broken ref or a truncated object fails here).
      await this.git("rev-parse", "--verify", "HEAD");
      await this.git("fsck", "--connectivity-only", "--no-dangling", "--no-progress");
    }
    // Pages added in a newer version (or, made now, all of them).
    await this.commitNow(fresh ? firstCommit : SETUP_COMMIT);
  }

  /** A page's text; "" when there's none, or when it's a link or not a regular file (logged: the agent may plant one). */
  read(name: string): string {
    return readInside(this.dir, name) ?? "";
  }

  snapshot(name: string): { text: string; revision: string } {
    const text = readInside(this.dir, name);
    if (text === undefined) return { text: "", revision: "missing" };
    return { text, revision: revision(join(this.dir, name), text) };
  }

  write(name: string, content: string, commitMessage: string, beforeWrite?: () => void): Promise<string | undefined> {
    return this.serialized(async () => {
      await this.takeUnsaved();
      beforeWrite?.();
      writeInside(this.dir, name, content);
      return this.commitNow(commitMessage, name);
    });
  }

  /**
   * Pages changed and committed together, under the lock (a memory pass): `change` reads the pages as they are now
   * and returns the new texts, or undefined to change nothing. No other write lands between the read and the write.
   */
  update(
    change: (read: (name: string) => string) => Record<string, string | null> | undefined,
    commitMessage: string,
  ): Promise<string | undefined> {
    return this.serialized(async () => {
      await this.takeUnsaved();
      const pages = change((name) => this.read(name));
      if (!pages) return undefined;
      for (const [name, content] of Object.entries(pages)) {
        if (content === null) rmSync(join(this.dir, name), { force: true });
        else writeInside(this.dir, name, content);
      }
      return this.commitNow(commitMessage);
    });
  }

  /**
   * The lines of a page the user wrote (design §7: the user's edits win): lines still on the page that an edit on its
   * card or an Undo put there. Passes that rewrite a page keep every one of them.
   */
  async userLines(name: string): Promise<Set<string>> {
    const now = new Set(
      this.read(name)
        .split("\n")
        .map((l) => l.trim()),
    );
    const mine = new Set<string>();
    if (this.historyOff) return mine;
    // Every user commit to the page, however old (git picks them by subject: no cap).
    const out = await this.serialized(() =>
      this.git("log", "--format=%H", "--extended-regexp", "--grep=^(Edit |Undo the assistant's change to )", "--", name),
    );
    for (const hash of out.split("\n").filter(Boolean)) {
      for (const l of (await this.pageChange(hash, name)).added) if (now.has(l)) mine.add(l);
    }
    return mine;
  }

  /** The pages about a subject (its slug or line 1 names it): forget deletes them whole. */
  pagesAbout(matches: (s: string) => boolean): string[] {
    return this.pagePaths().filter(
      (p) =>
        matches(p.slice(PAGES.length + 1, -3).replaceAll("-", " ")) ||
        matches(
          this.read(p)
            .split("\n")
            .find((l) => l.trim()) ?? "",
        ),
    );
  }

  /**
   * Forget (design §7, step 3): every line `matches` finds is gone from the pages (one commit) and from every stored
   * object in the history; commit messages lose the words too. Then the old objects are pruned and the broken repos
   * kept aside are deleted. Returns whether nothing that matches is left anywhere in the repo.
   */
  forget(matches: (s: string) => boolean): Promise<boolean> {
    this.forgets++;
    return this.serialized(async () => {
      const whole = this.pagesAbout(matches);
      for (const name of [SOUL, USER, MEMORY, NOW, ...this.pagePaths()]) {
        const text = this.read(name);
        if (whole.includes(name)) rmSync(join(this.dir, name));
        else if (text.split("\n").some(matches)) writeInside(this.dir, name, dropLines(text, matches));
      }
      await this.commitNow(FORGET_COMMIT);
      for (const f of readdirSync(this.dir)) if (f.startsWith(BROKEN_PREFIX)) rmSync(join(this.dir, f), { recursive: true, force: true });
      const aside = `${basename(this.gitDir)}.broken-`;
      for (const f of readdirSync(dirname(this.gitDir)))
        if (f.startsWith(aside)) rmSync(join(dirname(this.gitDir), f), { recursive: true, force: true });
      if (this.historyOff) return true;
      const stream = await this.gitBytes(["fast-export", "--all", "--signed-tags=strip", "--reencode=yes"]);
      await this.gitBytes(["fast-import", "--force", "--quiet"], scrubExport(stream, matches, whole));
      await this.git("reset", "-q", "--hard");
      await this.git("reflog", "expire", "--expire=now", "--all");
      await this.git("gc", "-q", "--prune=now");
      const all = new TextDecoder().decode(await this.gitBytes(["cat-file", "--batch-all-objects", "--batch"]));
      return !all.split("\n").some(matches);
    });
  }

  /** The pages under pages/, as paths (`pages/<slug>.md`): regular files only, never a link. */
  pagePaths(): string[] {
    const dir = join(this.dir, PAGES);
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => `${PAGES}/${e.name}`)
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
        return { page, slug, title, bullets, at: statInside(this.dir, page)?.mtimeMs ?? 0 };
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
    return this.serialized(() => this.historyNow(name, limit));
  }

  private async historyNow(name: string, limit: number): Promise<PageCommit[]> {
    if (this.historyOff) return [];
    const out = await this.git("log", `-${limit}`, "--format=%H%x09%ct%x09%s", "--", name);
    return out
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [hash, at, ...subject] = l.split("\t");
        return { hash: hash!, at: Number(at) * 1000, subject: subject.join("\t") };
      });
  }

  /** The lines a commit added and removed in one page. */
  pageChange(hash: string, name: string): Promise<{ added: string[]; removed: string[] }> {
    return this.serialized(() => this.changeNow(hash, name));
  }

  /**
   * Told what a reply had written in a page and not committed yet, before somebody else's edit or a pass commits it
   * along with its own: `page` undefined, nobody asks.
   */
  unsaved?: { page(): string | undefined; took(change: { added: string[]; removed: string[] }): void };

  private async takeUnsaved(): Promise<void> {
    const page = this.unsaved?.page();
    const hash = page && (await this.commitNow("Reply", page));
    if (hash) this.unsaved!.took(await this.changeNow(hash, page));
  }

  private async changeNow(hash: string, name: string): Promise<{ added: string[]; removed: string[] }> {
    if (this.historyOff) return { added: [], removed: [] };
    const out = await this.git("show", "--format=", "-U0", hash, "--", name);
    const lines = out.split("\n");
    const pick = (sign: string) =>
      lines
        .filter((l) => l.startsWith(sign) && !l.startsWith(sign.repeat(3)))
        .map((l) => l.slice(1).trim())
        .filter(Boolean);
    return { added: pick("+"), removed: pick("-") };
  }

  /** Check ownership and restore under the same lock as every other wiki write. */
  undoPage(name: string, eligible: (commit: PageCommit) => boolean, message: string): Promise<string | undefined> {
    return this.serialized(async () => {
      const [latest] = await this.historyNow(name, 1);
      if (!latest || !eligible(latest)) return;
      const parent = `${latest.hash}^`;
      const existed = await this.git("ls-tree", "--name-only", parent, "--", name);
      const before = existed ? await this.git("show", `${parent}:${name}`) : "";
      // A working-tree edit can precede its chat commit. Leave it intact.
      const expected = await this.git("show", `${latest.hash}:${name}`);
      if (this.read(name) !== expected) return;
      writeInside(this.dir, name, before);
      return this.commitNow(message, name);
    });
  }

  private async commitNow(message: string, page?: string): Promise<string | undefined> {
    // Every writer comes through here (a reply, a pass, an edit, Undo), so the index is never stale (design §7).
    writeInside(this.dir, INDEX, this.indexLines().join("\n") + "\n");
    if (this.historyOff) return undefined;
    // A user save or Undo owns just that page. Other working-tree edits belong to their own writers.
    const paths = page ? ["--", page] : [];
    const status = await this.git("status", "--porcelain", ...paths);
    if (!status.trim()) return undefined;
    await this.git("add", "-A", ...paths);
    await this.git("commit", "-q", "--no-verify", "-m", message, ...paths);
    return (await this.git("rev-parse", "HEAD")).trim();
  }

  private async gitBytes(args: string[], input?: Uint8Array): Promise<Uint8Array> {
    const p = Bun.spawn(lowPriority([this.o.git ?? systemBin("git"), ...HARDENED, ...args]), {
      cwd: this.dir,
      stdin: input ?? "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: this.env(),
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${err.trim()}`);
    return new Uint8Array(out);
  }

  private async git(...args: string[]): Promise<string> {
    const p = Bun.spawn(lowPriority([this.o.git ?? systemBin("git"), ...HARDENED, ...args]), {
      cwd: this.dir,
      stdout: "pipe",
      stderr: "pipe",
      env: this.env(),
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${err.trim()}`);
    return out;
  }

  /** The private repo for the folder's pages; no system or global config (the user's own may name hooks or drivers). */
  private env(): Record<string, string | undefined> {
    return {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_DIR: this.gitDir,
      GIT_WORK_TREE: this.dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    };
  }
}

/** A page without the lines that match. */
export function dropLines(text: string, matches: (s: string) => boolean): string {
  return text
    .split("\n")
    .filter((l) => !matches(l))
    .join("\n");
}

/**
 * A `git fast-export` stream with the matching lines dropped from every file's content, files whose path matches
 * dropped from every commit, and the words taken out of every commit message (its subject stays readable). Lengths are counted in bytes, as fast-import reads them.
 */
export function scrubExport(stream: Uint8Array, matches: (s: string) => boolean, gonePaths: string[] = []): Uint8Array {
  const gone = new Set(gonePaths);
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const out: Uint8Array[] = [];
  let i = 0;
  let inBlob = false;
  while (i < stream.length) {
    let nl = stream.indexOf(10, i);
    if (nl < 0) nl = stream.length;
    const line = dec.decode(stream.subarray(i, nl));
    const data = /^data (\d+)$/.exec(line);
    if (!data) {
      if (/^(blob|commit|tag|reset) ?/.test(line)) inBlob = line === "blob";
      // A page forgotten whole leaves every commit, so no tree lists it and its old versions are pruned.
      const path = /^M \S+ \S+ (.+)$/.exec(line)?.[1] ?? /^D (.+)$/.exec(line)?.[1];
      const keep = !(path && gone.has(path.replace(/^"|"$/g, "")));
      if (keep) out.push(stream.subarray(i, Math.min(nl + 1, stream.length)));
      i = nl + 1;
      continue;
    }
    const start = nl + 1;
    const end = start + Number(data[1]);
    const raw = stream.subarray(start, end);
    const text = dec.decode(raw);
    const scrubbed = inBlob ? dropLines(text, matches) : scrubMessage(text, matches);
    // Untouched content keeps its exact bytes (a BOM, bytes that aren't UTF-8).
    const bytes = scrubbed === text ? raw : enc.encode(scrubbed);
    out.push(enc.encode(`data ${bytes.length}\n`), bytes);
    i = end;
  }
  const total = out.reduce((n, b) => n + b.length, 0);
  const all = new Uint8Array(total);
  let at = 0;
  for (const b of out) {
    all.set(b, at);
    at += b.length;
  }
  return all;
}

/** A commit message whose matching lines lose their quoted parts: `Memory from "Anna's party"` → `Memory from "…"`. */
function scrubMessage(text: string, matches: (s: string) => boolean): string {
  return text
    .split("\n")
    .map((l) => {
      if (!matches(l)) return l;
      const quoted = l.replace(/"[^"]*"/g, '"…"');
      return matches(quoted) ? "A forgotten change" : quoted;
    })
    .join("\n");
}

/**
 * What forget matches: the words as a whole word or phrase, any case ("ann" isn't "annual" or "Joanna"). The memory's
 * own file names can't be a subject: forgetting "memory" would take MEMORY.md out of the history.
 */
export function subjectMatcher(subject: string): ((s: string) => boolean) | undefined {
  const words = subject.trim();
  if (/^(soul|user|memory|now|index|pages?|md)$/i.test(words.replace(/\.md$/i, ""))) return undefined;
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu");
  return (s: string) => re.test(s);
}
