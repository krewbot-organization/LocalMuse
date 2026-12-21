import { revision } from "../core/revision.ts";
import { lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, normalize, relative, sep } from "node:path";
import { RpcError } from "../core/errors.ts";
import { logger } from "../core/log.ts";
import { readInside, resolveWithin } from "../core/no-links.ts";
import type { SettingsFile } from "../settings/settings-file.ts";
import type { ChatStore } from "../chats/chat-store.ts";
import type { Message, Skill } from "../protocol/models.ts";
import type { FetchedSkill } from "./skill-source.ts";
import setupSkill from "./builtin/krewbot-setup/SKILL.md" with { type: "text" };
import shoppingSkill from "./builtin/shopping/SKILL.md" with { type: "text" };
import voiceCallSkill from "./builtin/voice-call/SKILL.md" with { type: "text" };
import { alphaOn } from "../settings/features.ts";

/**
 * Built-in skills (decision of 2026-11-08): shipped inside the server like the manual, always on and
 * read-only. They're written into the exposed folder next to the user's own and aren't listed in Settings.
 */
export const BUILTIN_SKILLS: Record<string, string> = { "krewbot-setup": setupSkill, shopping: shoppingSkill };

/** Built-in skills of alpha features: exposed only while their feature is on (off is dormant: no prompt text). */
export const ALPHA_BUILTIN_SKILLS: Record<string, { alpha: string; text: string }> = {
  "voice-call": { alpha: "voiceCalls", text: voiceCallSkill },
};

type CardPart = Extract<Message["parts"][number], { type: "card" }>;

const log = logger("skills");

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/**
 * Skills (design §15): `SKILL.md` folders in ~/KrewBot/skills, exposed to whichever engine runs. The
 * engines see one generated folder holding links to the enabled skills only:
 * - Claude loads it as a local plugin (`<exposed>/.claude-plugin/plugin.json` + `<exposed>/skills/`);
 * - OpenCode reads `<exposed>/skills` through its `skills.paths`.
 * Turning a skill off keeps its folder; Remove deletes it.
 */
export class Skills {
  constructor(
    private readonly settings: SettingsFile,
    /** ~/KrewBot/skills: where skills live (the agent writes new ones here). */
    readonly dir: string,
    /** The generated plugin folder the engines load. */
    readonly exposedDir: string,
    /** Where a link in the skills folder may lead (real paths), besides the skills folder itself. */
    private readonly linksTo: string[] = [],
  ) {
    mkdirSync(dir, { recursive: true });
    // Turned on or off in settings.json: the engines see the change.
    settings.onChange((next, prev) => {
      if (JSON.stringify(next.skills?.disabled ?? []) !== JSON.stringify(prev.skills?.disabled ?? [])) this.sync();
    });
  }

  /** The folder of enabled skills (OpenCode's skills path). */
  get exposedSkillsDir(): string {
    return join(this.exposedDir, "skills");
  }

  list(): Skill[] {
    const off = this.disabled();
    const out: Skill[] = [];
    for (const name of readdirSync(this.dir).sort()) {
      if (!NAME.test(name)) continue;
      const text = this.userText(name);
      if (text === undefined) continue;
      const meta = frontmatter(text);
      out.push({ name, description: meta.description ?? "", enabled: !off.has(name) });
    }
    return out;
  }

  /** A skill's SKILL.md as the engines get it: a built-in's, or the user's own copy. */
  text(name: string): string | undefined {
    const own = <T>(of: Record<string, T>) => (Object.hasOwn(of, name) ? of[name] : undefined);
    const alpha = own(ALPHA_BUILTIN_SKILLS);
    return own(BUILTIN_SKILLS) ?? (alpha && alphaOn(this.settings.value, alpha.alpha) ? alpha.text : this.userText(name));
  }

  /**
   * The user's SKILL.md: a regular file (never a FIFO, socket or device), reached
   * through links only inside the skills folder or the folders in `linksTo`. Anything else reads as none (logged).
   */
  private userText(name: string): string | undefined {
    let root: string;
    try {
      root = join(realpathSync(dirname(this.dir)), basename(this.dir));
    } catch {
      return undefined;
    }
    const file = resolveWithin(join(root, name, "SKILL.md"), [root, ...this.linksTo]);
    return file === undefined ? undefined : readInside(dirname(file), basename(file));
  }

  setEnabled(name: string, enabled: boolean): Skill[] {
    this.find(name);
    const off = this.disabled();
    if (enabled) off.delete(name);
    else off.add(name);
    this.settings.update((d) => void (d.skills = { ...d.skills, disabled: [...off] }));
    this.sync();
    return this.list();
  }

  remove(name: string): Skill[] {
    this.find(name);
    rmSync(join(this.dir, name), { recursive: true, force: true });
    this.sync();
    return this.list();
  }

  /** The folder name a downloaded skill gets: its frontmatter `name`, else the link's last folder. */
  nameFor(skill: FetchedSkill): string {
    const md = skill.files.find((f) => f.path === "SKILL.md")!;
    const fromMeta = frontmatter(new TextDecoder().decode(md.data)).name;
    const fromUrl = new URL(skill.url).pathname
      .split("/")
      .filter((s) => s && !/^skill\.md$/i.test(s))
      .pop();
    const name = (fromMeta || fromUrl || "").trim();
    if (!NAME.test(name)) throw new Error(`“${name}” can't be a skill name (letters, digits, . _ - only).`);
    return name;
  }

  /** Writes a downloaded skill (after the user approved it). Refuses to overwrite an existing skill. */
  install(skill: FetchedSkill, chatId?: string): string {
    const name = this.nameFor(skill);
    const root = join(this.dir, name);
    // Taken by anything, a link that leads nowhere too: never written through.
    if (lstatSync(root, { throwIfNoEntry: false })) throw new Error(`A skill called ${name} already exists; remove it first.`);
    for (const f of skill.files) {
      const rel = normalize(f.path);
      if (rel.startsWith("..") || rel.startsWith("/")) throw new Error(`Bad path in that skill: ${f.path}`);
    }
    for (const f of skill.files) {
      const target = join(root, normalize(f.path));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.data);
    }
    this.sync();
    if (chatId) this.installations.get(chatId)?.(name);
    return name;
  }

  /** Bind Undo to this installation, including scripts edited independently of SKILL.md.
   * Walk metadata only, without following links. Missing evidence disables destructive Undo. */
  private revision(name: string): string | undefined {
    try {
      return revision(join(this.dir, name));
    } catch {
      return undefined;
    }
  }

  private readonly installations = new Map<string, (name: string) => void>();

  /** Observe this turn's writes at the tool boundary. A later user edit must never
   * become the revision that a delayed "Created skill" card can delete. */
  watchCreated(chatId: string) {
    const existing = new Set(this.list().map((s) => s.name));
    const created = new Map<string, string>();
    const remember = (name: string) => {
      const rev = this.revision(name);
      if (rev && !existing.has(name)) created.set(name, rev);
    };
    this.installations.set(chatId, remember);
    return {
      wrote: (path: string, content: unknown) => {
        const [name, file, ...rest] = relative(this.dir, path).split(sep);
        if (!name || !NAME.test(name) || existing.has(name) || file !== "SKILL.md" || rest.length) return;
        if (typeof content === "string" && this.userText(name) === content) remember(name);
      },
      close: () => {
        this.installations.delete(chatId);
      },
      cards: (): CardPart[] =>
        [...created]
          .filter(([name, rev]) => this.revision(name) === rev)
          .map(([skill, skillRevision]) => ({ type: "card", card: "skill_created", skill, skillRevision })),
    };
  }

  /** A stale card cannot delete a replacement, even if its contents are identical. */
  undoCreated(chats: ChatStore, messageId: string): Message {
    const message = chats.getMessage(messageId);
    const card = message.parts.find((p): p is CardPart => p.type === "card" && p.card === "skill_created");
    if (message.author !== "system" || !card?.skill) throw RpcError.conflict("That message isn't a new-skill card");
    if (!card.undone) {
      if (!NAME.test(card.skill) || !card.skillRevision || this.revision(card.skill) !== card.skillRevision)
        throw RpcError.conflict("This skill changed or can no longer be verified. Review it in Settings before removing it.");
      rmSync(join(this.dir, card.skill), { recursive: true, force: true });
      delete card.skillRevision;
      card.undone = true;
      chats.updateMessage(message);
      this.sync();
    }
    return message;
  }

  /**
   * Brings the exposed folder in line with the enabled skills. Run before every turn (the agent may have added one).
   * Only what differs is written: OpenCode may be reading the folder, and would tell the model that a skill missing for
   * a moment went away and came back. A folder that can't be read or written as it is gets made again.
   */
  sync(): void {
    try {
      this.expose();
    } catch (err) {
      log.warn("the enabled skills' folder couldn't be updated: made again", { error: String(err) });
      remove(this.exposedDir);
      this.expose();
    }
  }

  private expose(): void {
    const skills = this.exposedSkillsDir;
    const plugin = JSON.stringify({ name: "krewbot", description: "The user's KrewBot skills", version: "1.0.0" });
    // Nothing else stays there, nor a link in a folder's place: Claude loads the whole folder as a plugin (its hooks too).
    for (const dir of [this.exposedDir, skills]) {
      if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) remove(dir);
      mkdirSync(dir, { recursive: true });
    }
    for (const name of readdirSync(this.exposedDir))
      if (name !== ".claude-plugin" && name !== "skills") remove(join(this.exposedDir, name));
    put(join(this.exposedDir, ".claude-plugin"), "plugin.json", plugin);
    const builtins = { ...BUILTIN_SKILLS };
    for (const [name, s] of Object.entries(ALPHA_BUILTIN_SKILLS)) if (alphaOn(this.settings.value, s.alpha)) builtins[name] = s.text;
    const links = new Set(
      this.list()
        .filter((s) => s.enabled && !Object.hasOwn(BUILTIN_SKILLS, s.name) && !Object.hasOwn(ALPHA_BUILTIN_SKILLS, s.name))
        .map((s) => s.name),
    );
    for (const name of readdirSync(skills)) if (!links.has(name) && !Object.hasOwn(builtins, name)) remove(join(skills, name));
    for (const name of links) {
      const link = join(skills, name);
      const target = join(this.dir, name);
      if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(link) === target) continue;
      remove(link);
      symlinkSync(target, link, "dir");
    }
    for (const [name, text] of Object.entries(builtins)) put(join(skills, name), "SKILL.md", text);
  }

  private find(name: string): void {
    const ok = NAME.test(name) && lstatSync(join(this.dir, name), { throwIfNoEntry: false })?.isDirectory();
    if (!ok) throw RpcError.notFound("Skill");
  }

  private disabled(): Set<string> {
    return new Set(this.settings.value.skills?.disabled ?? []);
  }
}

const remove = (path: string) => rmSync(path, { recursive: true, force: true });

/** `dir` holding just `file` with `text`: made again only when it isn't so already. */
function put(dir: string, file: string, text: string) {
  const path = join(dir, file);
  const is = (p: string) => lstatSync(p, { throwIfNoEntry: false });
  if (is(dir)?.isDirectory() && is(path)?.isFile() && readdirSync(dir).length === 1 && readFileSync(path, "utf8") === text) return;
  remove(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, text);
}

/** The `name:` and `description:` lines of a SKILL.md's YAML frontmatter. */
function frontmatter(md: string): { name?: string; description?: string } {
  const m = md.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return {};
  const out: Record<string, string> = {};
  for (const line of m[1]!.split("\n")) {
    const kv = line.match(/^(name|description):\s*(.*)$/);
    if (kv) out[kv[1]!] = kv[2]!.replace(/^["']|["']$/g, "").trim();
  }
  return out;
}
