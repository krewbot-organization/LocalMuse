import { RpcError } from "../core/errors.ts";
import type { EventHub } from "../core/events.ts";
import type { Db } from "../db/database.ts";
import type { VaultEntry, VaultKind } from "../protocol/models.ts";
import type { SecretStore } from "../secrets/secret-store.ts";
import { homedir } from "node:os";
import { plainConfig, plainSendHosts, readPlainSend, shellWords, unencryptedSites } from "./plain-send.ts";
import { GUEST_OWNER_ONLY } from "../devices/device-registry.ts";

export const VAULT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
/** `{{vault:name}}`, `{{vault:name.username}}` or `{{vault:name.password}}` in a command. */
export const PLACEHOLDER = /\{\{\s*vault:([a-z0-9][a-z0-9_-]{0,63})(?:\.(username|password))?\s*\}\}/gi;
const MASK = "••••";

/** A value with only its letters and digits (an IBAN saved "GB82 WEST …" typed as "GB82WEST…"): browser_type's compact. */
export function compactValue(value: string): string {
  return value.replace(/[^\p{L}\p{N}]/gu, "");
}

/** A value and, when it differs, its compact form: both are masked out of what the agent reads. */
const withCompact = (value: string): string[] => {
  const compact = compactValue(value);
  return compact !== value && compact.length >= 4 ? [value, compact] : [value];
};

type Values = { kind: "secret"; value: string } | { kind: "login"; username: string; password: string };

export type VaultInput =
  | { name: string; kind: "secret"; site?: string; value: string }
  | { name: string; kind: "login"; site?: string; username: string; password: string };

interface Row {
  name: string;
  kind: VaultKind;
  site: string | null;
  /** Hosts the user let a secret with no site go to (JSON array). */
  hosts: string | null;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
  /** The guest account that saved it; null: the owner's. */
  saved_by: string | null;
}

/**
 * What the guard runs instead of a command with vault placeholders, and the values to hide in its output. A plain
 * send (plain-send.ts) is curl's config, which the server runs itself (plain-run.ts): its values never reach the
 * agent's processes. Any other command (one the user approved with a card) gets them as written below.
 */
export type VaultRewrite = { mask: string[] } & (
  | { config: string }
  | {
      /** The values written into the command, shell-quoted (for engines that don't keep the run command). */
      command: string;
      /** The same command reading the values from environment variables instead, and those variables. */
      envCommand: string;
      env: Record<string, string>;
    }
);

/**
 * The secrets vault (design §15). The agent never sees a value: the guard swaps `{{vault:…}}` placeholders
 * into a command just before it runs and every engine masks the values in the output. Values live in the
 * secret store (the Keychain on the Mac), base64-encoded so any character survives; the database only knows
 * what's there.
 */
export class Vault {
  constructor(
    private readonly db: Db,
    private readonly secrets: SecretStore,
    private readonly events: EventHub,
    private readonly now: () => number = Date.now,
    /** The agent's home: what a plain send's leading ~/ is. */
    private readonly home = homedir(),
  ) {}

  list(): VaultEntry[] {
    return (this.db.query("SELECT * FROM vault_entries ORDER BY name").all() as Row[]).map(toEntry);
  }

  /**
   * Saves an entry for `by`: "" the owner (or anyone on a self-hosted assistant), else a guest's account
   * (security review 2026-12-06). A guest replaces only a secret it saved, or a login (logins are shared); a new one
   * is recorded as its own.
   */
  set(input: VaultInput, by = ""): Promise<VaultEntry[]> {
    input = { ...input, name: input.name.trim().toLowerCase() };
    // Checked and saved in turn (one save at a time): a save racing this one can't slip in between.
    return this.serially(async () => {
      this.mayChange(input.name, by, input.kind);
      if (!VAULT_NAME.test(input.name)) throw RpcError.conflict("Names use letters, digits, - and _ (up to 64)");
      const values: Values =
        input.kind === "secret"
          ? { kind: "secret", value: input.value }
          : { kind: "login", username: input.username, password: input.password };
      if (values.kind === "secret" ? !values.value : !values.password) throw RpcError.conflict("The value is empty");
      await this.secrets.set(key(input.name), Buffer.from(JSON.stringify(values)).toString("base64"));
      const now = this.now();
      this.db
        .query(
          `INSERT INTO vault_entries (name, kind, site, created_at, updated_at, saved_by) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET kind = excluded.kind, site = excluded.site, hosts = NULL, updated_at = excluded.updated_at`,
        )
        .run(input.name, input.kind, input.site?.trim() || null, now, now, by || null);
      this.events.publish({ type: "vault.changed" });
      return this.list();
    });
  }

  remove(name: string, by = ""): Promise<VaultEntry[]> {
    name = name.toLowerCase();
    return this.serially(async () => {
      if (!this.get(name)) throw RpcError.notFound("Vault entry");
      this.mayChange(name, by);
      await this.secrets.delete(key(name));
      this.db.query("DELETE FROM vault_entries WHERE name = ?").run(name);
      this.events.publish({ type: "vault.changed" });
      return this.list();
    });
  }

  /**
   * Whether `by` ("" the owner, else a guest's account) may replace or remove the entry named `name`: any login
   * (`kind`: what replaces it, a login too), else only what it saved. Decided by the kind stored, so a guest can't
   * take an owner's secret over by saving a login under its name.
   */
  canChange(name: string, by: string, kind: VaultKind = "login"): boolean {
    if (!by) return true;
    const row = this.db.query("SELECT kind, saved_by FROM vault_entries WHERE name = ?").get(name.toLowerCase()) as {
      kind: VaultKind;
      saved_by: string | null;
    } | null;
    return !row || (row.kind === "login" && kind === "login") || row.saved_by === by;
  }

  private mayChange(name: string, by: string, kind?: VaultKind): void {
    if (!this.canChange(name, by, kind)) throw RpcError.forbidden(GUEST_OWNER_ONLY);
  }

  private writing: Promise<unknown> = Promise.resolve();
  private serially<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writing.then(fn, fn);
    this.writing = run.catch(() => undefined);
    return run;
  }

  get(name: string): VaultEntry | undefined {
    const row = this.db.query("SELECT * FROM vault_entries WHERE name = ?").get(name.toLowerCase()) as Row | null;
    return row ? toEntry(row) : undefined;
  }

  /** A login's values, for the server to fill into a web page (never for the agent). */
  async login(name: string): Promise<{ username: string; password: string }> {
    const entry = this.get(name);
    if (!entry || entry.kind !== "login") throw RpcError.notFound("Saved login");
    const v = await this.values(entry.name);
    if (v.kind !== "login") throw RpcError.notFound("Saved login");
    this.db.query("UPDATE vault_entries SET last_used_at = ? WHERE name = ?").run(this.now(), entry.name);
    return { username: v.username, password: v.password };
  }

  /**
   * A secret's value, to type into a page on `host` (the browser-harness gate): `fits` when the secret's site is
   * that host, or the user let it go there before; otherwise the caller asks (vault-other-host).
   */
  async secretFor(name: string, host: string): Promise<{ value: string; fits: boolean }> {
    const row = this.row(name.toLowerCase());
    if (!row) throw new Error(`There's no vault entry called “${name}”. Ask the user to add it (vault_request).`);
    const v = await this.values(row.name);
    if (v.kind !== "secret") throw new Error(`“${row.name}” is a login: use browser_login for logins, never type them.`);
    return { value: v.value, fits: row.site ? sameSite(host, siteHost(row.site)) : hostsOf(row).includes(host) };
  }

  /** Every value in the vault, only to mask it out of what a page returns to the agent (the browser-harness gate). */
  async allValues(): Promise<string[]> {
    const out: string[] = [];
    for (const e of this.list()) {
      const v = await this.values(e.name).catch(() => undefined);
      if (v) out.push(...(v.kind === "secret" ? [v.value] : [v.password, v.username]).filter((x) => x.length >= 4).flatMap(withCompact));
    }
    return out;
  }

  /** Every value with its entry's name: text the agent reads names the entry in place of the value. */
  async namedValues(): Promise<Array<{ name: string; value: string }>> {
    const out: Array<{ name: string; value: string }> = [];
    for (const e of this.list()) {
      const v = await this.values(e.name).catch(() => undefined);
      if (!v) continue;
      for (const value of v.kind === "secret" ? [v.value] : [v.password, v.username])
        if (value.length >= 4) for (const form of withCompact(value)) out.push({ name: e.name, value: form });
    }
    return out;
  }

  /**
   * Whether a command's secrets may go where it sends them without asking (decisions of 2026-11-15): a secret
   * with a site goes freely to that site (and its subdomains); one with no site, to the hosts the user already
   * let it go to. Anything else, or a command whose hosts can't be told (no URL, a proxy or --connect-to),
   * asks; `question` is the card's line.
   */
  sendsTo(command: string): { ok: true } | { ok: false; question: string } {
    // Only a plain curl can be told where it sends (security review 2026-11-25): anything else asks.
    const hosts = sendHosts(command);
    const named = hosts ?? commandHosts(command);
    const outside: string[] = [];
    for (const name of new Set([...command.matchAll(PLACEHOLDER)].map((m) => m[1]!.toLowerCase()))) {
      const row = this.row(name);
      if (!row) continue; // rewrite says it's missing
      if (!hosts || !hosts.every((h) => this.fits(row.name, h))) outside.push(row.name);
    }
    if (!outside.length) return { ok: true };
    const secrets = outside.map((n) => `“${n}”`).join(", ");
    const s = outside.length > 1 ? "s" : "";
    // Its own site, in a command KrewBot can't check (a pipe, a script): said so, not "another site".
    const own = !hosts && named?.every((h) => outside.every((n) => this.fits(n, h)));
    if (own) return { ok: false, question: `Use the vault secret${s} ${secrets} with ${named!.join(", ")} in this command` };
    const where = named ? named.join(", ") : "a host the command doesn't name";
    return { ok: false, question: `Send the vault secret${s} ${secrets} to ${where}` };
  }

  /** Whether a secret may go to a host: its site (and subdomains), or a host the user let it go to. */
  private fits(name: string, host: string): boolean {
    const row = this.row(name);
    return !!row && (row.site ? sameSite(host, siteHost(row.site)) : hostsOf(row).includes(host));
  }

  /** After the user approved a command: its hosts are remembered for the secrets in it that have no site. */
  remember(command: string): void {
    const hosts = sendHosts(command) ?? commandHosts(command);
    if (!hosts) return;
    for (const name of new Set([...command.matchAll(PLACEHOLDER)].map((m) => m[1]!.toLowerCase()))) {
      const row = this.row(name);
      if (!row || row.site) continue;
      const next = [...new Set([...hostsOf(row), ...hosts])];
      this.db.query("UPDATE vault_entries SET hosts = ? WHERE name = ?").run(JSON.stringify(next), row.name);
    }
  }

  private row(name: string): Row | undefined {
    return (this.db.query("SELECT * FROM vault_entries WHERE name = ?").get(name.toLowerCase()) as Row | null) ?? undefined;
  }

  /** Whether a command uses the vault. */
  static uses(command: string): boolean {
    return new RegExp(PLACEHOLDER.source, "i").test(command);
  }

  /**
   * Fills a command's placeholders. Throws (with a message for the agent) when an entry is missing or a
   * placeholder doesn't fit its kind. Values go in single-quoted for the shell.
   */
  /**
   * Why the command's placeholders can't be filled (an entry that isn't there, the wrong form for its kind),
   * without reading any value; undefined when they can. Checked before any card: a command that can't run
   * isn't asked about.
   */
  problem(command: string): string | undefined {
    for (const [, name, field] of command.matchAll(PLACEHOLDER)) {
      const entry = this.get(name!);
      if (!entry) return `There's no vault entry called “${name}”. Ask the user to add it (vault_request).`;
      if (entry.kind === "secret" && field) return `“${entry.name}” is a secret: use {{vault:${entry.name}}}.`;
      if (entry.kind !== "secret" && !field)
        return `“${entry.name}” is a login: use {{vault:${entry.name}.username}} or {{vault:${entry.name}.password}}.`;
    }
    return undefined;
  }

  async rewrite(command: string): Promise<VaultRewrite> {
    const found = [...command.matchAll(PLACEHOLDER)];
    const cache = new Map<string, Values>();
    for (const [, name] of found) {
      const entry = this.get(name!);
      if (!entry) throw new Error(`There's no vault entry called “${name}”. Ask the user to add it (vault_request).`);
      if (!cache.has(entry.name)) cache.set(entry.name, await this.values(entry.name));
    }
    const mask = new Set<string>();
    const env: Record<string, string> = {};
    const vars = new Map<string, string>();
    const value = (rawName: string, field?: string): string => {
      const entry = this.get(rawName)!;
      const v = cache.get(entry.name)!;
      let out: string;
      if (v.kind === "secret") {
        if (field) throw new Error(`“${entry.name}” is a secret: use {{vault:${entry.name}}}.`);
        out = v.value;
      } else {
        if (!field)
          throw new Error(`“${entry.name}” is a login: use {{vault:${entry.name}.username}} or {{vault:${entry.name}.password}}.`);
        out = field.toLowerCase() === "username" ? v.username : v.password;
      }
      // Also as curl writes it in a URL (-w %{url_effective}, an error): percent-encoded, in either case.
      if (out.length >= 4) for (const form of encodings(out)) mask.add(form);
      return out;
    };
    const inline = (rawName: string, field?: string) => shellQuote(value(rawName, field));
    const variable = (rawName: string, field?: string) => {
      const v = value(rawName, field);
      let name = vars.get(v);
      if (!name) {
        name = `LM_VAULT_${vars.size + 1}`;
        vars.set(v, name);
        env[name] = v;
      }
      return '"$' + name + '"';
    };
    // A plain send runs as it was checked: rebuilt from its words, with the system's program (plain-send.ts).
    const send = readPlainSend(command, undefined, this.home);
    // -v shows -u's value as Basic base64: masked as curl sends it (security audit 2026-12-03, #12), the value
    // attached (-uX:…, -svuX:…) or the next word, and with the ":" curl adds when it has none.
    const fill = (w: string) => w.replace(PLACEHOLDER, (_m, n: string, f?: string) => value(n, f));
    for (const user of userValues(send?.args ?? shellWords(command) ?? command.split(/\s+/)))
      if (new RegExp(PLACEHOLDER.source, "i").test(user))
        for (const cred of user.includes(":") ? [fill(user)] : [fill(user), `${fill(user)}:`])
          mask.add(Buffer.from(cred).toString("base64"));
    const now = this.now();
    for (const name of cache.keys()) this.db.query("UPDATE vault_entries SET last_used_at = ? WHERE name = ?").run(now, name);
    if (send) return { config: plainConfig(send, value), mask: [...mask] };
    const out = command.replace(PLACEHOLDER, (_m, n: string, f?: string) => inline(n, f));
    const envCommand = command.replace(PLACEHOLDER, (_m, n: string, f?: string) => variable(n, f));
    return { command: out, envCommand, env, mask: [...mask] };
  }

  private async values(name: string): Promise<Values> {
    const raw = await this.secrets.get(key(name));
    if (!raw) throw new Error(`The value for “${name}” is missing; ask the user to save it again in Settings → Vault.`);
    return JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as Values;
  }
}

/**
 * The hosts a command sends to: the host of every URL in it (scheme://host). Undefined when that can't be
 * told: no URL, or a flag or variable that sends the request somewhere else (a proxy, curl's --connect-to or
 * --resolve). Tested with curl 8.7 (sandbox-design tests/vault-hosts.ts): with -L it follows the site's own
 * redirects, keeping custom headers and the query, but drops Authorization on a redirect to another host.
 */
/** curl and wget flags whose next word is a file, data or a header, not where the request goes. */
const VALUE_FLAGS = new Set([
  "-o",
  "--output",
  "-O",
  "-d",
  "--data",
  "--data-binary",
  "--data-raw",
  "-F",
  "--form",
  "-T",
  "--upload-file",
  "-H",
  "--header",
  "-u",
  "--user",
  "-A",
  "-e",
  "-b",
  "-c",
  "--cookie",
  "-K",
  "--config",
  "--output-document",
]);

export function commandHosts(command: string): string[] | undefined {
  // curl's -x is a proxy (-X is the method, so the flags are case-sensitive); HTTPS_PROXY= in any case.
  // curl's -x in a cluster or with its value attached (-sx, -xhost) counts only in a curl's own words, so
  // `| bash -x` or `tar -xzf` keep their host.
  const curlWords = command
    .split(/[|;&\n]/)
    .map((part) => part.trim().split(/\s+/))
    .filter((w) => /(^|\/)curl$/.test(w[0] ?? ""))
    .flat();
  if (
    curlWords.some((w) => /^-[a-zA-Z0-9]*x/.test(w)) ||
    /(^|\s)(--proxy\S*|--preproxy\S*|--socks\S*|--connect-to|--resolve|--doh-url)(\s|=|$)/.test(command) ||
    /_proxy=/i.test(command)
  )
    return undefined;
  // curl sends to a bare host too (`curl … evil.com/x`): a word that looks like one, with no scheme, can't be
  // told apart from a file name, so the command asks.
  // A redirect's file (`> out.json`, `2>/dev/null`) isn't a host.
  const all = command.split(/\s+/).filter((w, i, ws) => !/^\d*>>?/.test(w) && !/^\d*>>?$/.test(ws[i - 1] ?? ""));
  const words = all.filter(
    (w, i) => !w.startsWith("-") && !VALUE_FLAGS.has(all[i - 1] ?? "") && !w.includes("://") && !w.includes("{{") && !w.includes("="),
  );
  if (words.some((w) => /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d+)?(\/|$)/i.test(w.replace(/^["']/, "")))) return undefined;
  const hosts = [...command.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s/?#@\\'"]*@)?(\[[^\]\s]+\]|[^\s/:?#@\\'"]+)/gi)].map((m) =>
    m[1]!.toLowerCase().replace(/\.$/, ""),
  );
  return hosts.length ? [...new Set(hosts)] : undefined;
}

/** Whether a command is a plain curl (plain-send.ts): the only kind a secret goes out in without a card. */
export function plainSend(command: string): boolean {
  return readPlainSend(command) !== undefined;
}

/** The sites a plain send reaches without checked encryption (http://, -k); empty for any other command. */
export function unencrypted(command: string): string[] {
  const send = readPlainSend(command);
  return send ? unencryptedSites(send) : [];
}

/** The values a curl command gives -u / --user: the next word, or attached in a cluster (-u…, -svu…). */
function userValues(words: string[]): string[] {
  const out: string[] = [];
  words.forEach((w, i) => {
    const next = words[i + 1];
    if (w === "--user" || /^-[a-zA-Z0-9]*u$/.test(w)) {
      if (next !== undefined) out.push(next);
    } else {
      const attached = /^-[a-zA-Z0-9]*?u(.+)$/.exec(w);
      if (attached && !w.startsWith("--")) out.push(attached[1]!);
    }
  });
  return out;
}

/** Where a plain send goes; undefined for any other command, or when it can't be told. */
export function sendHosts(command: string): string[] | undefined {
  const send = readPlainSend(command);
  return send && plainSendHosts(send);
}

/** A saved site's host: "github.com/login" and "https://www.github.com" are both github.com. */
export function siteHost(site: string): string {
  try {
    return new URL(site.includes("://") ? site : `https://${site}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return site.trim().toLowerCase();
  }
}

function sameSite(host: string, site: string): boolean {
  return host === site || host.endsWith(`.${site}`);
}

function hostsOf(row: Row): string[] {
  try {
    const v = JSON.parse(row.hosts ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((h): h is string => typeof h === "string") : [];
  } catch {
    return [];
  }
}

/** Replaces every copy of the values (longest first) in a tool's output. */
export function maskText(text: string, mask: string[]): string {
  let out = text;
  for (const v of [...mask].sort((a, b) => b.length - a.length)) out = out.split(v).join(MASK);
  return out;
}

/** Each value replaced with "(from vault: <name>)", the longest first. */
export function maskNamed(text: string, values: Array<{ name: string; value: string }>): string {
  let out = text;
  for (const { name, value } of [...values].sort((a, b) => b.value.length - a.value.length))
    out = out.split(value).join(`(from vault: ${name})`);
  return out;
}

/** The same, through any JSON-like output (an engine's structured tool result). */
export function maskDeep<T>(value: T, mask: string[]): T {
  if (typeof value === "string") return maskText(value, mask) as T;
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, mask)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, mask)])) as T;
  }
  return value;
}

/**
 * A value as itself, percent-encoded (upper and lower case hex, a space as %20 or +), in hex, and in base64
 * wherever it sits in what's encoded (security audit 2026-12-03, #18): at each of the 3 byte alignments, the
 * characters that come from the value alone (`printf %s … | base64`, a Basic header, `xxd -p`). Also as a site
 * may write it back: in a JSON string (`\/`, `\u` escapes), in base64url, and with HTML entities.
 */
export function encodings(v: string): string[] {
  const enc = encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const lower = enc.replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase());
  const bytes = Buffer.from(v);
  const hex = bytes.toString("hex");
  const base64 = [0, 1, 2]
    .map((k) =>
      Buffer.concat([Buffer.alloc(k), bytes])
        .toString("base64")
        .slice(Math.ceil((8 * k) / 6), Math.floor((8 * (k + bytes.length)) / 6)),
    )
    .filter((b) => b.length >= 4);
  const json = JSON.stringify(v).slice(1, -1);
  // Every character but printable ASCII as \uXXXX (as Go and some JSON writers do, also <, > and &), and with / as \/.
  const jsonAscii = [...v]
    .map((c) => (/[\x20-\x7e]/.test(c) && !/[<>&]/.test(c) ? JSON.stringify(c).slice(1, -1) : escapeUnicode(c)))
    .join("");
  const html = v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const url64 = base64.map((b) => b.replace(/\+/g, "-").replace(/\//g, "_"));
  return [
    ...new Set(
      [
        v,
        enc,
        lower,
        enc.replace(/%20/g, "+"),
        lower.replace(/%20/g, "+"),
        encodeURIComponent(v),
        hex,
        hex.toUpperCase(),
        ...base64,
        ...url64,
      ]
        .concat([json, json.replace(/\//g, "\\/"), jsonAscii, jsonAscii.replace(/\//g, "\\/"), html, html.replace(/&#39;/g, "&#x27;")])
        .filter((f) => f.length >= 4),
    ),
  ];
}

/** A character as JSON's \uXXXX escape (a pair of them outside the basic plane), lower case as most writers use. */
function escapeUnicode(c: string): string {
  return [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`).join("");
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function key(name: string): string {
  return `vault.${name.toLowerCase()}`;
}

function toEntry(r: Row): VaultEntry {
  return {
    name: r.name,
    kind: r.kind,
    ...(r.site ? { site: r.site } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(r.last_used_at ? { lastUsedAt: r.last_used_at } : {}),
  };
}
