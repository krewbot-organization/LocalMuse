// The kinds of action the user decides on (permissions model of 2026-11-15, decisions 3–5). Every action
// that asks belongs to a named kind with a scope (a folder, a host, an account…). A kind's level is Ask
// (the card: Allow once / Always allow / Don't allow) or Ask-only (the card has no Always). The user moves a
// kind between Ask and Always for a scope with the card's "Always allow", and back with "Back to Ask" in
// Settings → Privacy & Security; the assistant can never do either. Free and Forbidden actions have no kind
// here: they never reach a card (policy.ts holds the forbidden list).
import { realpathSync, statSync } from "node:fs";
import { dirname, normalize, resolve } from "node:path";
import { CATALOG, MESSAGES } from "../connections/connections.ts";
import type { ConnectionId } from "../protocol/models.ts";
import { shellWords } from "../vault/plain-send.ts";
import { commandHosts } from "../vault/vault.ts";
import { ANY_SITE, FORM_ON } from "./any-site.ts";
import { FULL_ACCESS_KEEP } from "./sandbox.ts";

export type Scope = "none" | "folder" | "host" | "account" | "app" | "recipient" | "site" | "connection" | "tool" | "name" | "file";

export interface Kind {
  /** For the user, on the card and in Settings: "Push code". */
  name: string;
  /** Ask-only: one tap from any device, never Always. */
  askOnly?: boolean;
  /** Asks every time, but isn't Ask-only: no Always (decisions of 2026-11-15: crossings, restarts). */
  noAlways?: boolean;
  /** Always is allowed but not recommended: why, shown by Always allow. */
  warning?: string;
  /** What "Always allow" is remembered for. "none": the whole kind. */
  scope: Scope;
}

export const KINDS = {
  // Commands (the guard's ASKS groups name these).
  "push-code": { name: "Push code", scope: "none" },
  "private-search": { name: "Search with private details", askOnly: true, scope: "none" },
  upload: { name: "Send data out", scope: "host" },
  remote: { name: "Log in to another machine", scope: "host" },
  publish: { name: "Publish or deploy", scope: "none" },
  github: { name: "Change things on GitHub", scope: "none" },
  "mail-cli": { name: "Send mail from the command line", scope: "none" },
  "control-apps": { name: "Control other apps", scope: "app" },
  "app-preferences": { name: "Change app preferences", scope: "app" },
  "control-system": { name: "Change system services, disks or network", scope: "none" },
  "delete-files": { name: "Delete folders", scope: "folder" },
  // Full access on a Mac (security review 2026-12-06): deleting in the user's own folders goes through
  // run_outside_sandbox, with an Always per folder; wiping a whole one, or the home folder, always asks.
  "delete-user-files": { name: "Delete files", scope: "folder" },
  "wipe-folder": { name: "Delete a whole folder of yours", noAlways: true, scope: "none" },
  "read-secrets-file": { name: "Read a secrets file", scope: "folder" },
  "edit-git-config": { name: "Change your git settings", scope: "none" },
  // Ask-only: an Always with no scope would let any command through a pipe into sh.
  "shell-code": { name: "Run code KrewBot can't read", askOnly: true, scope: "none" },
  // The one unreadable code with an Always: `source FILE` / `. FILE` with a literal name, remembered for that one file
  // (a virtualenv's activate). Anything else unreadable on the line keeps it "shell-code".
  "source-file": { name: "Run the shell script", scope: "file" },
  // Sandbox crossings: Allow, or turn full access on; never Always (decisions of 2026-11-15).
  "use-files": { name: "Use a file from outside the sandbox", noAlways: true, scope: "none" },
  "run-outside": { name: "Run a command outside the sandbox", noAlways: true, scope: "none" },
  // Starting apps, closed in the sandbox (security review 2026-11-25): `open` gets an Always for one app,
  // web links or one kind of document; osascript starting an app is "control-apps" for that app.
  "open-apps": { name: "Open files, links and apps", scope: "app" },
  // KrewBot's own tools. A connection's capabilities (Gmail send, Drive edits…) are its own levels in
  // Settings → Connections: the card's Always sets that level (connections.ts), scope "<connection>/<capability>".
  connection: { name: "Use a connection", scope: "connection" },
  "send-imessage": { name: "Send an iMessage", scope: "recipient", warning: MESSAGES },
  invite: { name: "Invite people", scope: "account" },
  // Answering an invite tells its organizer: asked every time, with an Always per account and answer, scope
  // "<account>/<accept|decline|maybe>".
  "calendar-reply": { name: "Answer calendar invites", scope: "account" },
  // An app's action (connectors, Composio): Always sets that one tool to Allow on the app's page
  // (connectors.ts), scope "<app>/<tool>" (decisions 1-3 of 2026-11-15). One that reaches people warns.
  "app-action": { name: "Use an app", scope: "tool" },
  "app-message": { name: "Send or share through an app", scope: "tool", warning: MESSAGES },
  // A code host's CI workflow written or something made public: asked every time (#22, UX item 9).
  "app-expose": { name: "Change CI or make code public through an app", noAlways: true, scope: "none" },
  // A tool from another service the engine brings (not KrewBot's, not an app's): scope, the tool's name.
  "other-tool": { name: "Use the tool", scope: "name" },
  "browser-message": { name: "Post or send a message on a website", scope: "site", warning: MESSAGES },
  "browser-act": { name: "Act on a website", scope: "site" },
  // A detail the user lets go to any site in a form: the scope is the detail itself, normalized.
  "browser-details": { name: "Send a detail to any site", scope: "name" },
  // Typing a vault secret into another site in the browser; and, before 2026-11-26, a command's (kept: those
  // Always choices still count, turn-runner.ts).
  "vault-other-host": { name: "Send a vault secret to another site", scope: "host" },
  // A command a vault secret goes out in that isn't a plain curl to its site. Scope "<secrets> → <hosts>", or
  // "<secrets> → any command" when the command names no host: an Always for one secret never covers another
  // (security review 2026-11-25; every card has an Always, the owner, 2026-11-26).
  "vault-send": { name: "Use a vault secret in a command", scope: "name" },
  // A plain curl sending a vault secret over http:// or with -k (security audit 2026-12-03). Scope: the
  // exact site, "http://host:port".
  "vault-unencrypted": { name: "Send a vault secret without encryption", scope: "name" },
  // A sensitive detail (a date of birth, an ID or tax number) going out in a mail, a message, an app or a form: asks
  // even where the channel's own Always holds. Scope "<what> → <where>": an Always for one detail and destination.
  "sensitive-send": { name: "Send a sensitive detail", scope: "name" },
  "install-skill": { name: "Install a skill", scope: "none" },
  // Mac tools that can show what's on the screen, the clipboard or in any file (security review 2026-12-06): asked
  // once, with Always, like other Mac tools.
  "mac-screenshot": { name: "See a window on your Mac", scope: "none" },
  "mac-clipboard": { name: "Read your Mac's clipboard", scope: "none" },
  "mac-spotlight": { name: "Search your Mac with Spotlight", scope: "none" },
  // Reading the person's files in their own folders (owner, 2026-12-22): on by default for ~/Documents, ~/Desktop and
  // ~/Downloads (an Always row each, set once by a migration), the owner's chats only; Back to Ask in Settings
  // turns a folder back to a card. Spotlight then searches those folders without a card too.
  "read-files": { name: "Read your files", scope: "folder" },
  "mac-note-edit": { name: "Change your Apple Notes", scope: "none" },
  // The person's attachments: each deletion is asked, never Always (decided 2026-11-25).
  "delete-attachments": { name: "Delete attachments", noAlways: true, scope: "none" },
  "manage-krewbot": { name: "Manage KrewBot", noAlways: true, scope: "none" },
  // A friend's assistant (friends.md): what goes to them, or what they suggest, is the owner's call each time.
  "friend-answer": { name: "Answer a friend's assistant", noAlways: true, scope: "none" },
  "friend-suggestion": { name: "Pass on a friend's suggestion", noAlways: true, scope: "none" },
  // Ask-only (decision 12): one tap from any device, and never Always.
  "security-settings": { name: "Change security settings", askOnly: true, scope: "none" },
  "full-access": { name: "Turn on full access", askOnly: true, scope: "none" },
  devices: { name: "Pair or remove a device", askOnly: true, scope: "none" },
  accounts: { name: "Remove an account", askOnly: true, scope: "none" },
  purchase: { name: "Buy something", askOnly: true, scope: "none" },
  move: { name: "Move KrewBot to another machine", askOnly: true, scope: "none" },
} satisfies Record<string, Kind>;

export type KindId = keyof typeof KINDS;

export function kindOf(id: string | undefined): (Kind & { id: KindId }) | undefined {
  if (!id || !(id in KINDS)) return undefined;
  return { id: id as KindId, ...(KINDS as Record<string, Kind>)[id]! };
}

/**
 * Whether "Always allow" may be offered for this kind and scope: an Ask kind (not Ask-only) whose scope is
 * known. An unscoped Always, or one for the whole home folder or disk, would cover too much.
 */
export function canAlways(id: string | undefined, scope = ""): boolean {
  const k = kindOf(id);
  if (!k || k.askOnly || k.noAlways) return false;
  if (k.scope === "none") return true;
  if (scope === "") return false;
  // A folder: below the home folder or elsewhere, never the home folder, a parent of it, or ~/Library (cookies,
  // keychains and app data live there).
  if (id === "delete-user-files") return FULL_ACCESS_KEEP.some((f) => scope === `~/${f}`);
  // Reading freely: only the person's own Documents, Desktop and Downloads, or a folder inside them.
  if (id === "read-files") return /^~\/(?:Documents|Desktop|Downloads)(?:\/[^/]+)*$/.test(scope) && !scope.includes("/..");
  if (k.scope === "folder") return scope.startsWith("~/") ? !/^~\/Library(\/|$)/.test(scope) : scope.startsWith("/") && scope !== "/";
  // A host: a real name, not a bare top-level domain (an Always for "com" would cover every .com host).
  if (k.scope === "host" || k.scope === "site") return scope.includes(".");
  // A connection's capability: only one whose levels include Allow.
  if (k.scope === "connection") {
    const cap = connectionScope(scope).capability;
    return !!cap && (cap.choices ?? ["allow"]).includes("allow");
  }
  // One file, named in full.
  if (k.scope === "file") return /^(~|)\/./.test(scope);
  // One app's one tool, never a whole app.
  if (k.scope === "tool") return /^[^/]+\/[^/]+$/.test(scope);
  // An app that runs whatever it's told (a shell, a script, a file it opens) always asks.
  if (id === "control-apps") return !runsCode(scope);
  return true;
}

/**
 * The scope of a shell command for its kind: the host it sends to, the folder it deletes in, the app it
 * drives. "" when it can't be told: "Always allow" then isn't offered (an unscoped Always would cover too much),
 * except for kinds whose scope is "none".
 */
/**
 * AppleScript (or JavaScript for Automation) that can run a shell command or load code: `do shell script` in any
 * spacing or case, a raw `«event sysoexec»`, `use framework` and the ObjC bridge (NSTask, NSWorkspace, ObjC), JXA's
 * doShellScript. It never comes under an Always for the app it names: its card shows every time. Checked on the
 * script's code, its strings and comments left out (a note's text that says "NSFW" runs nothing); the names of
 * the bridge's classes are case-sensitive, as the bridge is.
 */
const CODE_WORDS =
  /do\s+shell\s+script|run\s+script|load\s+script|system\s+attribute|«\s*event|<<\s*event|\bevent\s+sysoexec|use\s+framework|(^|\s)-l\s+JavaScript/i;
const CODE_NAMES = /\bNS[A-Z]\w+|\bObjC\b|doShellScript|\$\.NS/;

/** An AppleScript's code without its strings and comments; the whole script when one doesn't end (it won't run). */
function codeOf(script: string): string {
  let out = "";
  for (let i = 0; i < script.length;) {
    const c = script[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < script.length && script[j] !== '"') j += script[j] === "\\" ? 2 : 1;
      if (j >= script.length) return script;
      out += '""';
      i = j + 1;
    } else if (script.startsWith("--", i) || c === "#") {
      const end = script.indexOf("\n", i);
      i = end < 0 ? script.length : end;
    } else if (script.startsWith("(*", i)) {
      let depth = 0;
      let j = i;
      for (; j < script.length; j++) {
        if (script.startsWith("(*", j)) {
          depth++;
          j++;
        } else if (script.startsWith("*)", j)) {
          j++;
          if (--depth === 0) break;
        }
      }
      if (j >= script.length) return script;
      out += " ";
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const scriptRunsCode = (code: string) => CODE_WORDS.test(code) || CODE_NAMES.test(code);

/** A command's AppleScript code when it's `osascript -e …` only; else the whole command, as it is. */
function scriptCode(command: string): string {
  const words = shellWords(command.trim());
  if (!words?.length || words[0]!.split("/").pop() !== "osascript" || words.length % 2 === 0) return command;
  const scripts: string[] = [];
  for (let i = 1; i < words.length; i += 2) {
    if (words[i] !== "-e") return command;
    scripts.push(words[i + 1]!);
  }
  return codeOf(scripts.join("\n"));
}

/** Where the Mac's apps are installed, at any depth; the agent's sandbox can write none of them. */
function inAppFolders(app: string, home: string): boolean {
  const folders = ["/Applications", "/System/Applications", ...(home ? [`${home}/Applications`] : [])];
  const inside = (p: string) => folders.some((f) => p.startsWith(f + "/"));
  const path = normalize(app.startsWith("~/") ? home + app.slice(1) : app);
  if (!path.startsWith("/") || !inside(path)) return false;
  try {
    return inside(realpathSync(path)); // not through a link to elsewhere
  } catch {
    return true; // no such app: open fails
  }
}

export function commandScope(kind: KindId, command: string, home: string): string {
  const scope = KINDS[kind].scope as Scope;
  if (scope === "none") return "";
  const words = command.trim().split(/\s+/);
  if (scope === "host") {
    const hosts = commandHosts(command);
    if (hosts) return hosts.length === 1 ? hosts[0]! : "";
    if (kind !== "remote") return "";
    // ssh user@host, scp file host:path
    const targets = words.slice(1).filter((w) => !w.startsWith("-") && (w.includes("@") || w.includes(":")));
    return one(
      targets.map((t) =>
        t
          .replace(/^[^@]*@/, "")
          .replace(/:.*$/, "")
          .toLowerCase(),
      ),
    );
  }
  if (scope === "folder")
    return one(
      words
        .slice(1)
        .filter((w) => !w.startsWith("-"))
        .map((w) => folderOf(w, home)),
    );
  if (scope === "app") {
    // defaults write com.example.app …, osascript -e 'tell app "Mail" …'
    if (words[0] === "defaults") return words.slice(2).find((w) => !w.startsWith("-")) ?? "";
    if (scriptRunsCode(scriptCode(command))) return "";
    return one([...command.matchAll(/tell (?:app|application) \\?["']?([^"'\\]+)/gi)].map((m) => m[1]!.trim()));
  }
  return "";
}

/** The scope when every part agrees on it, else "" (no Always): `rm -r ~/Pictures ~/Downloads/x` has none. */
function one(scopes: string[]): string {
  return scopes.length && scopes.every((x) => x && x === scopes[0]) ? scopes[0]! : "";
}

/** The folder a path is in, written with ~ for the home folder: Always for a folder covers its subfolders. */
export function folderOf(path: string, home: string): string {
  const full = path.startsWith("~/") ? home + path.slice(1) : path.startsWith("$HOME/") ? home + path.slice(5) : path;
  // A relative path, a glob or a variable can't be pinned to a folder: no scope, so no Always.
  if (!full.startsWith("/") || /[*?[$`]/.test(full)) return "";
  // Normalized, so ~/Downloads/x/../../Documents is ~/Documents, not inside ~/Downloads.
  const dir = dirname(normalize(full).replace(/\/+$/, ""));
  if (dir === home) return "~";
  if (dir.startsWith(home + "/")) return "~" + dir.slice(home.length);
  // A parent of the home folder (/Users) would cover all of it.
  return home.startsWith(dir + "/") ? "/" : dir;
}

/** Whether a remembered scope covers this one: the same, the whole kind (""), or a parent folder. */

export function scopeCovers(kind: string, remembered: string, scope: string): boolean {
  // "date of birth → any site" covers that detail going in a site's form ("date of birth → form on example.com", as
  // approval.ts asks for a form), never a mail, a message or a chat on a site ("date of birth → messenger.com").
  if (kind === "sensitive-send" && remembered.endsWith(ANY_SITE)) {
    const [what, where = ""] = scope.split(" → ");
    const host = where.startsWith(FORM_ON) ? where.slice(FORM_ON.length) : "";
    return `${what}${ANY_SITE}` === remembered && (where === "any site" || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(host));
  }
  if (remembered === "" && kindOf(kind)?.scope === "none") return true;
  if (remembered === scope) return remembered !== "" || kindOf(kind)?.scope === "none";
  if (kindOf(kind)?.scope === "folder") return scope.startsWith(remembered.endsWith("/") ? remembered : remembered + "/");
  if (kindOf(kind)?.scope === "host" || kindOf(kind)?.scope === "site") return scope.endsWith("." + remembered);
  return false;
}

/** An app tool's name for a card or Settings ("GitHub: Create an issue"), from the apps (connectors.ts sets it). */
export const appTools: { describe: (scope: string) => string | undefined } = { describe: () => undefined };

/** How a kind and scope read on a card or in Settings: "Delete folders in ~/Downloads", "Gmail: Send emails". */
export function describeKind(kind: string, scope: string): string {
  const k = kindOf(kind);
  if (!k) return kind;
  if (k.scope === "connection") {
    const { connection, capability } = connectionScope(scope);
    return capability ? `${connection.name}: ${capability.title}` : k.name;
  }
  if (k.scope === "tool") return appTools.describe(scope) ?? k.name;
  if (!scope) return k.name;
  // "Use “gh” in commands that mention api.github.com" (the Always covers any command naming the host: said so,
  // security audit 2026-12-03), "Use “gh” in any command"; "Open Notes", "Open .pdf files".
  if (kind === "vault-send") {
    const [names = "", hosts = ""] = scope.split(" → ");
    const quoted = names
      .split(", ")
      .map((n) => `“${n}”`)
      .join(", ");
    return hosts === "any command" ? `Use ${quoted} in any command` : `Use ${quoted} in commands that mention ${hosts}`;
  }
  if (kind === "vault-unencrypted") return `${k.name} to ${scope}`;
  if (kind === "sensitive-send") {
    const [what, where] = scope.split(" → ");
    return `Send your ${what} to ${where}`;
  }
  if (kind === "open-apps") return `Open ${scope}`;
  if (kind === "read-files")
    return `Read your files in ${scope} without asking (what KrewBot reads there can end up in what it sends or posts)`;
  if (kind === "browser-details") return `Send “${scope}” in forms on any site`;
  if (kind === "calendar-reply") {
    const at = scope.lastIndexOf("/");
    const verb = { accept: "Accept", decline: "Decline", maybe: "Answer Maybe to" }[scope.slice(at + 1)];
    return verb && at > 0 ? `${verb} invites in ${scope.slice(0, at)}` : k.name;
  }
  const preposition: Record<Scope, string> = {
    none: "",
    folder: "in",
    host: "to",
    account: "from",
    app: "in",
    recipient: "to",
    site: "on",
    connection: "",
    tool: "",
    name: "",
    file: "",
  };
  return preposition[k.scope] ? `${k.name} ${preposition[k.scope]} ${scope}` : `${k.name} ${scope}`;
}

/** Why Always isn't recommended for this kind and scope, if it isn't (a connection's capability can say). */
export function alwaysWarning(kind: string, scope: string): string | undefined {
  const k = kindOf(kind);
  return k?.scope === "connection" ? connectionScope(scope).capability?.warning : k?.warning;
}

/** "gmail/send": the connection and its capability. */
export function connectionScope(scope: string) {
  const [id, cap] = scope.split("/");
  const connection = CATALOG[id as ConnectionId] ?? { name: id ?? "", capabilities: [] };
  return { id: id as ConnectionId, connection, capability: connection.capabilities.find((c) => c.id === cap) };
}

/** Documents `open` may open with an Always: they open in a viewer or editor, never run. */
const DOCUMENTS = new Set(
  (
    "pdf png jpg jpeg gif heic webp tiff bmp svg ico txt md log rtf csv tsv json yaml yml toml xml html htm doc docx " +
    "xls xlsx ppt pptx odt ods odp pages numbers key mp3 m4a wav aac flac ogg opus mp4 mov m4v webm avi mkv mpg zip " +
    "epub ics vcf"
  ).split(" "),
);
/** Links `open` may open with an Always, by scheme: none of these runs anything. */
const LINKS: Record<string, string> = {
  http: "web links",
  https: "web links",
  mailto: "mail links",
  maps: "Maps links",
  "x-apple.systempreferences": "System Settings panes",
};
/** Apps that run what they're given to open (a script, a workflow): opening a file with one has no Always. */
const RUNNERS = /^(terminal|iterm2?|script editor|automator|shortcuts|python launcher|ghostty|warp|kitty|alacritty)(\.app)?$/i;
/** And apps that run code when scripted (Finder opens a .command, System Events runs shells and clicks): no Always to drive them. */
const SCRIPTED_RUNNERS = /^(finder|system events|shortcuts events|script debugger|keyboard maestro( engine)?|xcode|bbedit)(\.app)?$/i;
export const runsCode = (app: string) => RUNNERS.test(app.trim()) || SCRIPTED_RUNNERS.test(app.trim());

/**
 * The card for a command run outside the sandbox that only starts an app (security review 2026-11-25): the
 * sandbox closes LaunchServices, so these cross it. Each has an Always (the owner, 2026-11-26): `open -a
 * Notes x.txt` for Notes, `open https://…` for web links, `open a.pdf` for PDF files, `open ~/x` for folders;
 * `osascript -e 'tell application "Notes" …'` (or a heredoc) is "control-apps" for Notes, the same Always as
 * inside the sandbox. A leading `cd <folder> &&` is fine. Undefined for anything else (a script, an installer,
 * an app bundle, a file for Terminal, osascript running a shell command): that card has no Always.
 */
export function outsideAsk(
  command: string,
  cwd = process.cwd(),
  home = process.env.HOME ?? "",
): { kind: KindId; scope: string } | undefined {
  let rest = command.trim();
  let dir = cwd;
  const expand = (p: string) => (p === "~" || p.startsWith("~/") ? home + p.slice(1) : p);
  for (let m; (m = /^cd\s+('[^']*'|"[^"]*"|[^\s;&|'"]+)\s*&&\s*/.exec(rest)); rest = rest.slice(m[0].length))
    dir = resolve(dir, expand(m[1]!.replace(/^['"]|['"]$/g, "")));
  const heredoc = /^osascript\s*<<-?\s*(['"]?)(\w+)\1\s*\n([\s\S]*?)\n\s*\2\s*$/.exec(rest);
  const words = heredoc ? ["osascript"] : shellWords(rest);
  if (!words?.length) return undefined;
  const program = words[0]!.split("/").pop();
  if (program === "osascript") {
    const scripts: string[] = heredoc ? [heredoc[3]!] : [];
    for (let i = 1; i < words.length; i++) {
      if (words[i] !== "-e" || i + 1 >= words.length) return undefined; // a script file, -l JavaScript…
      scripts.push(words[++i]!);
    }
    const script = scripts.join("\n");
    if (!scripts.length || scriptRunsCode(codeOf(script))) return undefined;
    const app = one([...script.matchAll(/tell (?:app|application) "([^"]+)"/gi)].map((m) => m[1]!.trim()));
    return app ? { kind: "control-apps", scope: app } : undefined;
  }
  const deleting = deleteAsk(words, dir, home);
  if (deleting) return deleting;
  // git's global config (security review 2026-12-06): full access doesn't edit it, the card does, with its Always.
  if (program === "git" && words[1] === "config" && words.includes("--global")) return { kind: "edit-git-config", scope: "" };
  if (words[0] !== "open" && words[0] !== "/usr/bin/open") return undefined;
  let app = "";
  let byId = false;
  const targets: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (w === "-a" || w === "-b") {
      if (app || i + 1 >= words.length) return undefined;
      app = words[++i]!;
      byId = w === "-b";
    } else if (/^-[gjnFWRh]+$/.test(w)) continue;
    else if (w.startsWith("-"))
      return undefined; // --args, --env, -e, -t, --stdin…
    else targets.push(w);
  }
  if (app) {
    // An app named by its path may be any bundle given that name: by path, only one in the app folders (which the
    // agent can't write) has an Always.
    if (app.includes("/") && !inAppFolders(app, home)) return undefined;
    const name = app
      .split("/")
      .pop()!
      .replace(/\.app$/i, "");
    // An app that opens what it's given (an editor, Preview): its Always, whatever the files. One that runs
    // them, or one named by bundle id (com.apple.Terminal can't be told apart), with files: none.
    return (byId || RUNNERS.test(name)) && targets.length ? undefined : { kind: "open-apps", scope: name };
  }
  // Each target: a link by its scheme, a folder, or a document by its extension; anything else has none.
  const kindOf = (t: string) => {
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(t)?.[1]?.toLowerCase();
    if (scheme && scheme.length > 1) return LINKS[scheme] ?? "";
    const path = resolve(dir, expand(t));
    const ext = /\.([a-z0-9]+)$/i.exec(path.split("/").pop()!)?.[1]?.toLowerCase();
    if (ext) return DOCUMENTS.has(ext) ? `.${ext} files` : ""; // an app bundle, a script, an installer
    try {
      return statSync(path).isDirectory() ? "folders" : "";
    } catch {
      return "";
    }
  };
  const scope = one(targets.map(kindOf));
  return scope ? { kind: "open-apps", scope } : undefined;
}

/**
 * `rm` of the user's own files (security review 2026-12-06): inside one of the folders full access doesn't delete in,
 * "Delete files" with an Always for that folder; the folder itself, the home folder or a folder of it, a
 * wildcard over one, or files in several of them: "Delete a whole folder of yours", which always asks.
 */
export function deleteAsk(words: string[], cwd: string, home: string): { kind: KindId; scope: string } | undefined {
  if (words[0]?.split("/").pop() !== "rm" || !home) return undefined;
  const targets = words.slice(1).filter((w) => !w.startsWith("-"));
  const abs = targets.map((w) => resolve(cwd, w === "~" || w.startsWith("~/") ? home + w.slice(1) : w));
  const folders = new Set<string>();
  for (const [i, p] of abs.entries()) {
    if (p === home || dirname(p) === home) {
      if (p === home || /[*?[]/.test(targets[i]!) || FULL_ACCESS_KEEP.includes(p.slice(home.length + 1)))
        return { kind: "wipe-folder", scope: "" };
      continue;
    }
    const f = FULL_ACCESS_KEEP.find((k) => p === `${home}/${k}` || p.startsWith(`${home}/${k}/`));
    if (!f) continue;
    const rest = p.slice(`${home}/${f}`.length);
    if (!rest || /^\/[*?]+$/.test(rest)) return { kind: "wipe-folder", scope: "" };
    folders.add(`~/${f}`);
  }
  if (folders.size > 1) return { kind: "wipe-folder", scope: "" };
  return folders.size ? { kind: "delete-user-files", scope: [...folders][0]! } : undefined;
}
