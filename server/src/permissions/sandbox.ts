// sandbox-exec profiles that wrap the engine process (design §9, layer C). The kernel enforces them
// for the engine and every process it starts, whatever the engine's own rules say.

export interface SandboxPaths {
  home: string;
  /** Folders the agent works in (workspace, memory). */
  writable: string[];
  /** The engine's own state folder (sessions, config). */
  engineState: string;
  /** Read-only folders the engine needs (its binary). */
  readable: string[];
  /** KrewBot's private files the agent must never touch (database, secrets, certs, host token). */
  protectedPaths: string[];
  /**
   * KrewBot's private data folder, closed whole in full access but for the engine's own folders in it (security review
   * 2026-12-06), as the sandbox's home rule closes it. Absent where the user's files are inside it (the container).
   */
  dataDir?: string;
  /**
   * KrewBot's folders the engine reads but never writes (security audit 2026-12-03, #8 and #65): the run folder, where
   * the sandbox wrappers and profiles are, and the OpenCode guard plugin's folder.
   */
  readOnly?: string[];
  /** Sandboxed: the apps (bundle IDs) the agent's commands may send Apple Events to, set to Always by the user. */
  appleEvents?: string[];
  /**
   * Ports the agent may not connect to, on any address: Chrome's DevTools (KrewBot's, and the user's Chrome on
   * 9222), where a connection drives the browser with no card (security review 2026-11-25).
   */
  closedPorts?: number[];
}

const q = (p: string) => JSON.stringify(p); // SBPL strings use the same escaping as JSON

const bundleIds = new Map<string, string | undefined>();
/**
 * An app's bundle ID by its name ("Notes" → com.apple.Notes), for an Apple Events allow: the app in the system's or
 * the user's Applications folders. shortcut: apps installed elsewhere aren't found, so driving them stays outside the
 * sandbox (their Always still runs them with no card there); search Spotlight if that's ever missed.
 */
export function bundleIdOf(app: string, home = process.env.HOME ?? ""): string | undefined {
  if (process.platform !== "darwin" || !/^[^/]+$/.test(app)) return undefined;
  if (bundleIds.has(app)) return bundleIds.get(app);
  let id: string | undefined;
  for (const dir of [
    "/System/Applications",
    "/System/Applications/Utilities",
    "/Applications",
    "/Applications/Utilities",
    `${home}/Applications`,
  ]) {
    const p = Bun.spawnSync([
      "/usr/bin/plutil",
      "-extract",
      "CFBundleIdentifier",
      "raw",
      "-o",
      "-",
      `${dir}/${app}.app/Contents/Info.plist`,
    ]);
    if (p.exitCode === 0 && (id = p.stdout.toString().trim())) break;
  }
  bundleIds.set(app, id || undefined);
  return id || undefined;
}

/**
 * Sandboxed (the default): read and write only the workspace and memory, plus what the engine needs.
 * KrewBot's private files and credential stores stay closed. A "Use this file" card has no Always.
 */
export function sandboxedProfile(p: SandboxPaths): string {
  // No LaunchServices (security review 2026-11-25): an app `open` starts runs outside the sandbox, so
  // `open x.command` ran anything. Opening something on the Mac goes through run_outside_sandbox's card.
  // No Apple Events (security audit 2026-12-03, #9) except to the apps set to Always: telling Finder or Terminal to
  // open a script ran it outside too. Nor the Shortcuts command (a shortcut can run a shell script): both go through
  // that card as well.
  return `(version 1)
(allow default)
(deny lsopen)
(deny appleevent-send)
${(p.appleEvents ?? []).map((id) => `(allow appleevent-send (appleevent-destination ${q(id)}))`).join("\n")}
(deny process-exec (literal "/usr/bin/shortcuts"))
${PERSISTENCE}
(deny file-read* file-write* (subpath ${q(p.home)}))
(allow file-read* file-write*
  ${[...p.writable, p.engineState].map((d) => `(subpath ${q(d)})`).join("\n  ")})
(allow file-read*
  (literal ${q(p.home)})
  ${p.readable.map((d) => `(subpath ${q(d)})`).join("\n  ")})
(deny file-read* file-write*
  ${FULL_ACCESS_CLOSED.map((rel) => `(${FILES.has(rel) ? "literal" : "subpath"} ${q(`${p.home}/${rel}`)})`).join(" ")})
(deny file-write*
  ${INSTALL_FOLDERS.map((d) => `(subpath ${q(d)})`).join(" ")})
${protectedRules(p)}
`;
}

/**
 * Where installs go, outside the home folder: closed for writing in the sandbox (what's put there runs later as the
 * user, the server included). Installing goes through run_outside_sandbox's card.
 */
export const INSTALL_FOLDERS = ["/usr/local", "/opt/homebrew", "/Users/Shared", "/Applications"];

/** Full access still closes these, relative to the home folder: credential stores, read or write. */
export const FULL_ACCESS_CLOSED = [".ssh", ".aws", ".gnupg", ".netrc", ".config/gh", ".docker/config.json", ".kube", "Library/Keychains"];
/**
 * And these persistence points, for writing (the last two outside the home folder): what a shell or git runs later
 * outside any sandbox (security review 2026-12-06: every startup file, and git's config, whose fsmonitor or pager runs).
 */
export const FULL_ACCESS_READ_ONLY = [
  "Library/LaunchAgents",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".zlogout",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".bash_logout",
  ".profile",
  ".config/fish",
  ".gitconfig",
  ".config/git",
  "/Library/LaunchDaemons",
  "/Library/LaunchAgents",
];
const FILES = new Set([
  ".netrc",
  ".docker/config.json",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".zlogout",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".bash_logout",
  ".profile",
  ".gitconfig",
]);
/**
 * The user's own files, which full access doesn't delete without a card (security review 2026-12-06: `rm -fr ~` wiped
 * the home folder): nothing in these, and none of the home folder's own folders. Changing a file stays open.
 */
export const FULL_ACCESS_KEEP = ["Desktop", "Documents", "Downloads", "Pictures", "Movies", "Music", "Library/Mobile Documents"];
/**
 * Nothing starts by itself later, in either mode (the forbidden list's persistence group, at the kernel's level,
 * security audit #9): no launchd jobs, no crontab (its files; macOS also refuses a sandboxed setuid crontab).
 */
const PERSISTENCE = `(deny job-creation)
(deny file-write* (subpath "/private/var/at"))`;
/**
 * A session answering (or asking) a friend (friends.md): deny-by-default. It may run the engine binary and
 * read what it needs to start (its own folders, the system libraries, a few devices), read and write only its
 * own working and engine-state folders and the temp folders, and connect only to the model endpoint and our
 * MCP endpoint (both on this machine; a remote model endpoint opens that port, and name lookups). Not the
 * owner's memory, workspace, home folder or the engine's other sessions.
 *
 * Beyond its own folders, the Claude engine needed (found running it under `(deny default)`):
 * - `process-exec` of its binary (sandbox-exec execs it after applying the profile) and `process-fork`;
 * - `file-read-metadata` everywhere (stat while resolving paths; no contents) and a listing of `/`;
 * - reads of /usr/lib, /System, the dyld cache, /private/etc, /usr/share and the time zone database
 *   (dylibs, frameworks, certificates, zoneinfo), and /dev/null, /dev/urandom, /dev/random;
 * - `sysctl-read` (CPU count, memory, OS version) and `signal` to itself;
 * - `mach-lookup` of the few services below (notification center, logging, DNS, trust evaluation for TLS).
 * OpenCode serves its API to us on localhost: it binds and accepts there (found live: without
 * `network-inbound`, `opencode serve` exits "Failed to start server").
 */
export function friendSessionProfile(p: {
  /** Its own folders (working folder and engine state): read and write. */
  folders: string[];
  /** The engine binaries' folders (and our run folder, where the sandbox wrappers live): read and run. */
  readable: string[];
  protectedPaths: string[];
  readOnly?: string[];
  tmp: string[];
  /** The model endpoint's host and port, when it isn't on this machine. */
  remote?: { port: number };
}): string {
  const sub = (ds: string[]) => ds.map((d) => `(subpath ${q(d)})`).join(" ");
  return `(version 1)
(deny default)
(allow process-exec ${sub(p.readable)})
(allow process-fork)
(allow signal (target self))
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read-data (literal "/"))
(allow file-read*
  (subpath "/usr/lib") (subpath "/System") (subpath "/private/var/db/dyld") (subpath "/private/etc")
  (subpath "/usr/share") (subpath "/private/var/db/timezone") (subpath "/Library/Preferences/Logging")
  (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/dtracehelper")
  ${sub(p.readable)})
(allow file-read* file-write*
  ${sub([...p.folders, ...p.tmp])}
  (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/fd/"))
(allow file-ioctl (literal "/dev/null") (literal "/dev/tty"))
(allow mach-lookup
  (global-name "com.apple.system.notification_center") (global-name "com.apple.logd")
  (global-name "com.apple.system.logger") (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent")
  (global-name "com.apple.SecurityServer") (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.dnssd.service") (global-name "com.apple.mDNSResponder"))
(allow ipc-posix-shm-read* (ipc-posix-name "apple.shm.notification_center"))
(allow network-outbound (remote ip "localhost:*") (literal "/private/var/run/mDNSResponder"))
(allow network-bind (local ip "localhost:*"))
(allow network-inbound (local ip "localhost:*"))
(allow system-socket)
${p.remote ? `(allow network-outbound (remote tcp "*:${p.remote.port}"))` : ""}
${protectedRules(p)}
`;
}

/**
 * Full access: everything, except credential stores, persistence points, KrewBot's private files, and deleting the
 * user's own files. A command allowed once on its card (`card`) may delete them: the user read that command.
 */
export function fullAccessProfile(p: SandboxPaths, opts: { card?: boolean } = {}): string {
  const at = (rel: string) => {
    const path = q(rel.startsWith("/") ? rel : `${p.home}/${rel}`);
    return FILES.has(rel) ? `(literal ${path})` : `(subpath ${path})`;
  };
  const sub = (ds: string[]) => ds.map((d) => `(subpath ${q(d)})`).join("\n  ");
  const data = p.dataDir
    ? `(deny file-read* file-write* (subpath ${q(p.dataDir)}))
(allow file-read* file-write*
  ${sub([...p.writable, p.engineState])})
${p.readable.length || p.readOnly?.length ? `(allow file-read*\n  ${sub([...p.readable, ...(p.readOnly ?? [])])})` : ""}`
    : "";
  const home = q(p.home);
  const keep = opts.card
    ? ""
    : `(deny file-write-unlink
  (literal ${home}) (regex #"^${p.home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[^./][^/]*$")
  ${FULL_ACCESS_KEEP.map(at).join(" ")})`;
  return `(version 1)
(allow default)
${PERSISTENCE}
${data}
${keep}
(deny file-read* file-write*
  ${FULL_ACCESS_CLOSED.map(at).join(" ")})
(deny file-write*
  ${FULL_ACCESS_READ_ONLY.map(at).join(" ")})
${protectedRules(p)}
`;
}

function protectedRules(p: Pick<SandboxPaths, "protectedPaths" | "closedPorts" | "readOnly">): string {
  // "*:port", not "localhost:port": localhost misses ::ffff:127.0.0.1 (measured on macOS 15).
  // Bind is closed too, so a command can't take the port and make the server pick another one mid-turn.
  const ports = p.closedPorts?.length
    ? `\n(deny network-outbound\n  ${p.closedPorts.map((n) => `(remote ip "*:${n}")`).join("\n  ")})` +
      `\n(deny network-bind\n  ${p.closedPorts.map((n) => `(local ip "*:${n}")`).join("\n  ")})`
    : "";
  const readOnly = p.readOnly?.length ? `\n(deny file-write*\n  ${p.readOnly.map((d) => `(subpath ${q(d)})`).join("\n  ")})` : "";
  if (!p.protectedPaths.length) return (readOnly + ports).trim();
  return `(deny file-read* file-write*\n  ${p.protectedPaths.map((d) => `(subpath ${q(d)})`).join("\n  ")})${readOnly}${ports}`;
}
