import { createHash } from "node:crypto";

/** One file of a skill to install, by its path inside the skill folder. */
export interface SkillFile {
  path: string;
  data: Uint8Array;
}

export interface FetchedSkill {
  /** Where it came from, as given. */
  url: string;
  files: SkillFile[];
  /** SHA-256 over every path and its bytes: an approval covers exactly these contents. */
  hash: string;
}

const MAX_FILES = 50;
const MAX_BYTES = 1_000_000;
const MAX_DEPTH = 4;

export interface SkillSourceOptions {
  /** The GitHub REST API base (tests point it at a fake). */
  githubApi?: string;
  fetch?: typeof fetch;
}

/**
 * Downloads a skill from a link (design §15, approved 2026-11-07): a GitHub folder
 * (`https://github.com/<owner>/<repo>/tree/<ref>/<path>`, read through the GitHub API) or a direct link to
 * one `SKILL.md` (a GitHub `blob` link is read from raw.githubusercontent.com). Nothing is written here.
 */
export class SkillSource {
  private readonly api: string;
  private readonly fetch: typeof fetch;

  constructor(opts: SkillSourceOptions = {}) {
    this.api = (opts.githubApi ?? "https://api.github.com").replace(/\/$/, "");
    this.fetch = opts.fetch ?? fetch;
  }

  async get(url: string): Promise<FetchedSkill> {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new Error("That isn't a link.");
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Only http(s) links can be installed.");
    const files = await this.download(u);
    if (!files.some((f) => f.path === "SKILL.md")) throw new Error("There's no SKILL.md at that link.");
    const h = createHash("sha256");
    for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) h.update(f.path).update("\0").update(f.data).update("\0");
    return { url, files, hash: h.digest("hex") };
  }

  private async download(u: URL): Promise<SkillFile[]> {
    if (u.hostname === "github.com") {
      const [owner, repo, kind, ref, ...rest] = u.pathname.split("/").filter(Boolean);
      if (owner && repo && kind === "tree" && ref) return this.githubFolder(owner, repo, ref, rest.join("/"));
      if (owner && repo && kind === "blob" && ref && rest.length) {
        return [
          { path: "SKILL.md", data: await this.bytes(`https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${rest.join("/")}`) },
        ];
      }
      throw new Error("Use a link to a folder (…/tree/<branch>/<path>) or to a SKILL.md file.");
    }
    return [{ path: "SKILL.md", data: await this.bytes(u.toString()) }];
  }

  private async githubFolder(owner: string, repo: string, ref: string, root: string): Promise<SkillFile[]> {
    const out: SkillFile[] = [];
    let total = 0;
    const walk = async (dir: string, depth: number) => {
      if (depth > MAX_DEPTH) throw new Error("That skill's folders are nested too deeply.");
      const listing = await this.json(`${this.api}/repos/${owner}/${repo}/contents/${encodePath(dir)}?ref=${encodeURIComponent(ref)}`);
      if (!Array.isArray(listing)) throw new Error("That link isn't a folder.");
      for (const e of listing as Array<{ type: string; path: string; download_url?: string | null }>) {
        const rel = root ? e.path.slice(root.length + 1) : e.path;
        if (!rel || rel.split("/").some((s) => s === ".." || s === "." || s === "")) continue;
        if (e.type === "dir") await walk(e.path, depth + 1);
        else if (e.type === "file" && e.download_url) {
          if (out.length >= MAX_FILES) throw new Error(`That skill has more than ${MAX_FILES} files.`);
          const data = await this.bytes(e.download_url);
          total += data.length;
          if (total > MAX_BYTES) throw new Error("That skill is larger than 1 MB.");
          out.push({ path: rel, data });
        }
      }
    };
    await walk(root, 0);
    return out;
  }

  private async json(url: string): Promise<unknown> {
    const res = await this.fetch(url, { headers: { accept: "application/vnd.github+json", "user-agent": "KrewBot" } });
    if (!res.ok) throw new Error(`Couldn't read that folder from GitHub (${res.status}).`);
    return res.json();
  }

  private async bytes(url: string): Promise<Uint8Array> {
    const res = await this.fetch(url, { headers: { "user-agent": "KrewBot" } });
    if (!res.ok) throw new Error(`Couldn't download ${url} (${res.status}).`);
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.length > MAX_BYTES) throw new Error("That skill is larger than 1 MB.");
    return data;
  }
}

function encodePath(p: string): string {
  return p.split("/").filter(Boolean).map(encodeURIComponent).join("/");
}
