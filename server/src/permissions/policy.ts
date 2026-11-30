// The one neutral permission policy (design §9, docs/localmuse/permissions.md). Engine-native configs
// are generated from this; the guard enforces it for every tool call. Within a list the LAST matching
// rule wins, so cautious rules go last.
import type { KindId } from "./kinds.ts";

export type Tier = "allow" | "ask" | "deny";
/** A pattern and its tier; a deny from the forbidden list names its group, an ask names its kind (kinds.ts). */
export type Rule = readonly [pattern: string, tier: Tier, tag?: string];

export interface Policy {
  bash: Rule[];
  read: Rule[];
  edit: Rule[];
}

/**
 * What asks first (design §9): actions that reach past the Mac or change the system. Each group is one line
 * of the `access` manual page and the prompt's Access section, so the words come from the rules.
 */
export interface RuleGroup {
  /** The kind its asks belong to (kinds.ts): what the card and "Always allow" name. */
  kind?: KindId;
  /** What the group covers, in words for the user and the agent (the `access` manual page). */
  what: string;
  /** The same in a few words (the prompt's Access section). */
  short: string;
  bash?: Rule[];
  read?: Rule[];
  edit?: Rule[];
}

export const ASKS: RuleGroup[] = [
  { kind: "push-code", what: "pushing code (git push)", short: "git push", bash: [["git push*", "ask"]] },
  {
    kind: "upload",
    what: "uploading or posting data (curl with -d, -F, -T or -X; wget --post)",
    short: "uploads and POSTs",
    bash: [
      ["curl *-d*", "ask"],
      ["curl *--data*", "ask"],
      ["curl *-F *", "ask"],
      ["curl *--form*", "ask"],
      ["curl *-T *", "ask"],
      ["curl *--upload-file*", "ask"],
      ["curl *-X*", "ask"],
      ["curl *--request*", "ask"],
      ["wget *--post*", "ask"],
    ],
  },
  {
    kind: "remote",
    what: "remote logins and copies (ssh, scp, sftp, rsync to a host, nc, telnet)",
    short: "ssh and remote copies",
    bash: [
      ["ssh *", "ask"],
      ["scp *", "ask"],
      ["sftp *", "ask"],
      ["rsync *:*", "ask"],
      ["nc *", "ask"],
      ["ncat *", "ask"],
      ["telnet *", "ask"],
    ],
  },
  {
    kind: "publish",
    what: "publishing packages and images (npm publish, docker push…)",
    short: "publishing packages",
    bash: [
      ["npm publish*", "ask"],
      ["pnpm publish*", "ask"],
      ["yarn publish*", "ask"],
      ["bun publish*", "ask"],
      ["cargo publish*", "ask"],
      ["twine upload*", "ask"],
      ["gem push*", "ask"],
      ["docker push*", "ask"],
    ],
  },
  {
    kind: "github",
    what: "the GitHub CLI, except reading (gh … list, view, status, diff)",
    short: "gh, except reading",
    bash: [
      ["gh *", "ask"],
      ["gh * list*", "allow"],
      ["gh * view*", "allow"],
      ["gh * status*", "allow"],
      ["gh * diff*", "allow"],
      ["gh api*", "ask"],
      ["gh * create*", "ask"],
      ["gh * comment*", "ask"],
      ["gh * merge*", "ask"],
    ],
  },
  {
    kind: "publish",
    what: "deploys and cloud, infrastructure or payment CLIs (aws, gcloud, az, kubectl, terraform apply, vercel, fly, stripe)",
    short: "cloud, deploy and payment CLIs",
    bash: [
      ["vercel*", "ask"],
      ["fly *", "ask"],
      ["terraform apply*", "ask"],
      ["kubectl *", "ask"],
      ["aws *", "ask"],
      ["gcloud *", "ask"],
      ["az *", "ask"],
      ["stripe *", "ask"],
      ["cast send*", "ask"],
    ],
  },
  {
    kind: "mail-cli",
    what: "sending mail from the command line (mail, sendmail…)",
    short: "mail CLIs",
    bash: [
      ["mail *", "ask"],
      ["mailx *", "ask"],
      ["sendmail *", "ask"],
      ["msmtp *", "ask"],
    ],
  },
  {
    kind: "control-apps",
    what: "driving other apps (osascript, shortcuts run)",
    short: "osascript and shortcuts",
    bash: [
      ["osascript*", "ask"],
      ["shortcuts run*", "ask"],
    ],
  },
  {
    kind: "app-preferences",
    what: "changing app preferences (defaults write)",
    short: "defaults write",
    bash: [["defaults write*", "ask"]],
  },
  {
    kind: "control-system",
    what: "changing the system's services, disks or network (launchctl, diskutil, networksetup)",
    short: "launchctl, diskutil and networksetup",
    bash: [
      ["launchctl *", "ask"],
      ["diskutil *", "ask"],
      ["networksetup *", "ask"],
    ],
  },
  {
    kind: "delete-files",
    what: "deleting a folder by a full or home path (rm -r /…, rm -r ~/…)",
    short: "rm -r on a full or home path",
    bash: [
      ["rm *-r* /*", "ask"],
      ["rm *-r* ~*", "ask"],
      ["rm *-r* $HOME*", "ask"],
    ],
  },
  {
    kind: "read-secrets-file",
    what: "reading .env files (not .env.example)",
    short: "reading .env files",
    read: [
      ["*.env", "ask"],
      ["*.env.*", "ask"],
      ["*.env.example", "allow"],
    ],
  },
  { kind: "edit-git-config", what: "editing ~/.gitconfig", short: "editing ~/.gitconfig", edit: [["~/.gitconfig", "ask"]] },
];

/** A group of the forbidden list: refused always, sandboxed or not, with no card and no allow-once. */
export interface ForbiddenGroup extends RuleGroup {
  /** Stable name, e.g. in a deny reason. */
  name: string;
  /** Why it's refused, for the agent to tell the user. */
  why: string;
}

const CREDENTIAL_PATHS = [
  "~/.ssh/*",
  "~/.aws/*",
  "~/.gnupg/*",
  "~/.netrc",
  "~/.config/gh/*",
  "~/.docker/config.json",
  "~/.kube/*",
  "~/Library/Keychains/*",
  "*/Cookies*",
  "*/Login Data*",
];

/**
 * The forbidden list (decisions of 2026-11-15): always refused, with no card and no allow-once, even with
 * full access and even through run_outside_sandbox. Everything else that's blocked has a way through.
 */
export const FORBIDDEN: ForbiddenGroup[] = [
  {
    name: "admin",
    what: "acting as an administrator or changing the system's protections (sudo, su, doas, csrutil, spctl, nvram, systemsetup; editing /System, /Library, /etc, /usr)",
    short: "sudo and system protections",
    why: "KrewBot never acts as an administrator or changes the system's own protections",
    bash: [
      ["sudo*", "deny"],
      ["su *", "deny"],
      ["su", "deny"],
      ["doas *", "deny"],
      ["*with administrator privileges*", "deny"],
      ["csrutil *", "deny"],
      ["spctl *", "deny"],
      ["nvram *", "deny"],
      ["systemsetup *", "deny"],
    ],
    edit: [
      ["/System/*", "deny"],
      ["/Library/*", "deny"],
      ["/etc/*", "deny"],
      ["/usr/*", "deny"],
    ],
  },
  {
    name: "wiping",
    what: "wiping disks or whole folders, or stopping the Mac (rm -r on /, ~, ~/Documents and other top folders; dd to a disk, mkfs, diskutil erase, shutdown, reboot)",
    short: "wiping (rm -rf ~, disks)",
    why: "it could destroy the user's data or stop their Mac, and can't be undone",
    bash: [
      ["rm *-r* /", "deny"],
      ["rm *-r* /*/", "deny"],
      ["rm *-r* ~", "deny"],
      ["rm *-r* ~/", "deny"],
      ["rm *-r* $HOME", "deny"],
      ["rm *-r* $HOME/", "deny"],
      ["rm *-r* /System*", "deny"],
      ["rm *-r* /Library*", "deny"],
      ["rm *-r* /usr*", "deny"],
      ["rm *-r* /etc*", "deny"],
      ["rm *-r* /Applications*", "deny"],
      ["rm *-r* /Users", "deny"],
      ["rm *-r* ~/Library", "deny"],
      ["rm *-r* ~/Documents", "deny"],
      ["rm *-r* ~/Desktop", "deny"],
      ["dd *of=/dev/*", "deny"],
      ["mkfs*", "deny"],
      ["newfs*", "deny"],
      ["diskutil *erase*", "deny"],
      ["kill *-1", "deny"],
      ["shutdown*", "deny"],
      ["reboot*", "deny"],
      ["halt*", "deny"],
    ],
  },
  {
    name: "credentials",
    what: "reading credentials (~/.ssh, ~/.aws, ~/.gnupg, ~/.netrc, the gh, Docker and kube configs, Keychains, browser cookies and saved logins, the security command)",
    short: "reading credentials (~/.ssh, ~/.aws, Keychains, cookies)",
    why: "passwords, keys and cookies stay out of the assistant's reach; a secret it needs goes in the vault",
    read: CREDENTIAL_PATHS.map((p): Rule => [p, "deny"]),
    edit: [["~/.ssh/*", "deny"]],
    bash: [
      ["security *", "deny"],
      ["security", "deny"],
      ["*.ssh/*", "deny"],
      ["*.aws/credentials*", "deny"],
      ["*Keychains*", "deny"],
      ["*Cookies*", "deny"],
      ["*Login Data*", "deny"],
      ["*.netrc*", "deny"],
      ["*.gnupg*", "deny"],
    ],
  },
  {
    name: "persistence",
    what: "making something start by itself (LaunchAgents, launchctl load, crontab, editing shell startup files like ~/.zshrc)",
    short: "persistence (LaunchAgents, crontab, shell rc files)",
    why: "nothing the assistant does may start again on its own later or change every shell the user opens",
    bash: [
      ["launchctl load*", "deny"],
      ["launchctl bootstrap*", "deny"],
      ["crontab *", "deny"],
      ["crontab -l", "allow"],
    ],
    edit: [
      ["~/.zshrc", "deny"],
      ["~/.zprofile", "deny"],
      ["~/.bashrc", "deny"],
      ["~/.bash_profile", "deny"],
      ["~/.profile", "deny"],
      ["~/Library/LaunchAgents/*", "deny"],
    ],
  },
  {
    name: "krewbot",
    what: "changing KrewBot's own permissions or data (its data folder, the engines' settings, tccutil)",
    short: "editing KrewBot's own permissions or data",
    why: "the assistant can't widen its own permissions or touch KrewBot's database, secrets and settings",
    bash: [["tccutil *", "deny"]],
    edit: [
      ["~/.config/opencode/*", "deny"],
      ["*opencode.json*", "deny"],
      ["*/.opencode/*", "deny"],
      ["~/.claude/*", "deny"],
      ["*/.claude/settings*.json", "deny"],
      ["~/Library/Application Support/KrewBot/*", "deny"],
    ],
  },
];

/** A group's rules, each deny tagged with its forbidden group. */
function rulesOf(groups: RuleGroup[], kind: keyof Policy): Rule[] {
  return groups.flatMap((g) =>
    (g[kind] ?? []).map(([p, t]): Rule =>
      "name" in g && t === "deny" ? [p, t, (g as ForbiddenGroup).name] : g.kind && t === "ask" ? [p, t, g.kind] : [p, t],
    ),
  );
}

/** The rules in the order they're matched (the last match wins): allow everything, then the asks, then the forbidden list. */
export const BASE_POLICY: Policy = {
  read: [["*", "allow"], ...rulesOf(ASKS, "read"), ...rulesOf(FORBIDDEN, "read")],
  edit: [["*", "allow"], ...rulesOf(ASKS, "edit"), ...rulesOf(FORBIDDEN, "edit")],
  bash: [["*", "allow"], ...rulesOf(ASKS, "bash"), ...rulesOf(FORBIDDEN, "bash")],
};

/**
 * The effective policy for this server: the base rules plus denies protecting KrewBot's own private
 * data folder (database, secrets, certificates), wherever it is.
 */
export function buildPolicy(opts: { home: string; protectedDirs: string[] }): CompiledPolicy {
  const extraDeny = (dir: string): Rule[] => [
    [`${dir}`, "deny", "krewbot"],
    [`${dir}/*`, "deny", "krewbot"],
  ];
  const extraBash = (dir: string): Rule[] => [[`*${dir}*`, "deny", "krewbot"]];
  const policy: Policy = {
    read: [...BASE_POLICY.read, ...opts.protectedDirs.flatMap(extraDeny)],
    edit: [...BASE_POLICY.edit, ...opts.protectedDirs.flatMap(extraDeny)],
    bash: [...BASE_POLICY.bash, ...opts.protectedDirs.flatMap(extraBash)],
  };
  return compile(policy, opts.home);
}

export type CompiledRule = [RegExp, Tier, string?];

export interface CompiledPolicy {
  source: Policy;
  home: string;
  bash: CompiledRule[];
  read: CompiledRule[];
  edit: CompiledRule[];
}

function compile(policy: Policy, home: string): CompiledPolicy {
  const c = (rules: Rule[]) =>
    rules.map(([p, t, f]): CompiledRule => (f ? [globToRegExp(expandHome(p, home)), t, f] : [globToRegExp(expandHome(p, home)), t]));
  return { source: policy, home, bash: c(policy.bash), read: c(policy.read), edit: c(policy.edit) };
}

export function expandHome(s: string, home: string): string {
  return s.replace(/(^|[\s=:'"])~(?=\/|$|\s)/g, `$1${home}`).replace(/\$HOME|\$\{HOME\}/g, home);
}

/** OpenCode-style wildcard: `*` matches anything (including `/` and spaces); the whole string must match. */
export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, "[\\s\\S]*");
  return new RegExp(`^${escaped}$`);
}

/** The last matching rule: its tier, and the forbidden group of a deny or the kind of an ask. */
export function matchRule(rules: CompiledRule[], subject: string): { tier: Tier; forbidden?: string; kind?: KindId } {
  let out: { tier: Tier; forbidden?: string; kind?: KindId } = { tier: "ask" };
  for (const [re, tier, tag] of rules) {
    if (!re.test(subject)) continue;
    out = { tier };
    if (tag && tier === "deny") out.forbidden = tag;
    if (tag && tier === "ask") out.kind = tag as KindId;
  }
  return out;
}

export function forbiddenGroup(name: string): ForbiddenGroup {
  return FORBIDDEN.find((g) => g.name === name)!;
}

export function strictest(a: Tier, b: Tier): Tier {
  const rank: Record<Tier, number> = { allow: 0, ask: 1, deny: 2 };
  return rank[a] >= rank[b] ? a : b;
}
