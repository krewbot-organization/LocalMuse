# KrewBot permission model (approved 2026-11-05)

Applies to Mac **full access** and the **container**. The Mac default is **sandboxed** (workspace only).

## Principle

Local and reversible actions are allowed. Anything that leaves the machine, reaches people or the public,
publishes, deploys, spends money or changes system settings asks first (Approve card on every device).
Irreversible, privilege-escalating, persistence and credential actions are denied.

## Tiers

- **Allow:** almost all shell use, git (not push), installs and builds, GET requests, reading and editing
  files anywhere, our read/search/draft tools.
- **Ask:**
  - `git push`, curl/wget uploads and POSTs, ssh/scp/sftp/remote rsync/nc;
  - publishing packages (`npm`/`cargo` publish, `docker push`…), `gh` writes and `gh api`;
  - cloud and deploy CLIs (aws, gcloud, az, vercel, fly, terraform apply, kubectl), stripe;
  - mail CLIs, osascript, `shortcuts run`, `defaults write`, launchctl, diskutil, networksetup;
  - recursive `rm` outside the workspace.
- **Deny:**
  - sudo/su/doas; `rm -r` on `/`, `~` and system or top-level home folders;
  - dd to devices, mkfs, disk erase, csrutil/spctl/nvram/tccutil/systemsetup;
  - `security` (keychain), launchctl load/bootstrap, crontab writes, shutdown/reboot;
  - admin-privilege osascript, any command mentioning credential paths;
  - editing shell rc files, LaunchAgents, `~/.ssh`, system roots, and OpenCode/KrewBot config (the agent
    can't widen its own permissions).
  - Reads: credential stores are denied; `.env` asks.

## Our MCP tools (enforced by our server based on arguments; OpenCode rules can't see arguments)

| Tool group | Allow | Ask |
| --- | --- | --- |
| Email | search, read, draft | send, reply, forward |
| Calendar | read; create events with no guests | invites, or changes to events that have attendees |
| Messages | read | send |
| Notes, files, reminders | create and edit | — |
| Contacts | read | changes |
| Browser | navigation | form submits, purchases, posting |
| Remote connectors | read-only tools the user allow-listed | everything else, by default |

## Layers (approved)

- **A.** Our server enforces the ask/allow rules for our own MCP tools, based on recipients and arguments.
- **B.** An OpenCode guard plugin on the tool hook (`tool.execute.before` in 1.x, `execute.before` in 2.x since
  2026-11-23) re-applies the deny list. This is needed because "always" approvals override config denies in
  OpenCode, verified against v1.19.5 source. It also flags
  `-c`/`-e` interpreter bodies and `| sh`. Approve cards offer "always" only for narrow patterns.
- **C.** In full access, a deny-only `sandbox-exec` profile (`allow default` plus denies on credential
  stores and persistence paths), enforced by the kernel for every child process. Since the security review of
  2026-12-06 it also closes KrewBot's secrets (`secret.key` with them), every shell startup file and git's global
  config (`~/.gitconfig`, `~/.config/git`) for writing, deleting the user's own files (the home folder's folders,
  Desktop, Documents, Downloads, Pictures, Movies, Music, iCloud Drive), and Apple Events. Those go through
  "Run outside the sandbox", whose card offers them in full access too and runs the command under the same profile
  without those last denies (credentials, KrewBot's secrets and launchd stay closed). `git config --global` keeps its
  own card, "Change your git settings", with its Always. Deleting inside one of those folders asks "Delete files in <folder>", with "Always allow
  deleting in <folder>" per folder; deleting a whole one, a wildcard over one, files in several, or the home
  folder asks "Delete a whole folder of yours", never Always. On a hosted assistant each vault entry records who
  saved it: a guest replaces or removes only the secrets it saved (entries saved before count as the owner's).
  Logins are shared: anyone replaces or removes one, but only with a login (a login never replaces a secret of
  the same name).
- **Not KrewBot.app's macOS permissions (security review 2026-12-06):** on a Mac the engines and the commands
  allowed outside the sandbox start through `krewbot-disclaim`, which makes each responsible for itself, so they
  don't use the Accessibility, Automation, Screen Recording or Files and Folders permissions granted to KrewBot for
  its own Mac tools. Driving an app always goes through "Run outside the sandbox" (on the server's side, an app's
  Always runs it with no card); in full access, `use_file` copies a file from a folder macOS guards (Desktop,
  Documents, Downloads, iCloud Drive, other volumes) from the server's side, with no card.
- **D.** A container egress allow-list. **Rejected for v1.**

## Approvals are non-blocking (approved 2026-11-06)

- The guard stops only the action that needs approval and tells the agent "queued as #N, carry on".
  The agent continues with its other work and lists pending approvals at the end of its reply.
- Approve cards appear on all devices, plus a "Waiting for approval" list (menu bar and app). Each card
  shows the exact action.
- On approve, the server posts "#N approved, do it now" into that chat (queued if the chat is busy), and the
  guard allows that exact call once. On reject, the agent is told and doesn't retry.
- Reminder notifications at 4 hours and on the expiry day. Expiry after 3 days counts as a reject.
  The Mac and the container behave the same.

## Two engines (approved 2026-11-06)

KrewBot can run OpenCode or the Claude Agent SDK. This policy is the single source of truth. The guard
logic lives in our server; each engine has a thin adapter that asks the server before every tool call
(OpenCode: the guard plugin; Claude: a pre-tool-use hook). The server also generates each engine's native
allow/deny config from this policy. `sandbox-exec` wraps whichever engine process runs; Claude's own
sandbox stays off. The OpenCode block below is one generated output, not the source.

## Container differences

- Drop the macOS-only rules.
- Deny `rm -r` on the workspace and memory volumes.
- No tokens in the container's environment.
- Never run OpenCode with `--auto`.

## Draft OpenCode `permission` block (full access)

```jsonc
{
  "permission": {
    "*": "allow",
    "external_directory": "allow",
    "doom_loop": "ask",
    "read": {
      "*": "allow", "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow",
      "~/.ssh/*": "deny", "~/.aws/*": "deny", "~/.gnupg/*": "deny", "~/.netrc": "deny",
      "~/.config/gh/*": "deny", "~/.docker/config.json": "deny", "~/.kube/*": "deny",
      "~/Library/Keychains/*": "deny", "*/Cookies*": "deny", "*/Login Data*": "deny"
    },
    "edit": {
      "*": "allow",
      "~/.zshrc": "deny", "~/.zprofile": "deny", "~/.bashrc": "deny", "~/.bash_profile": "deny", "~/.profile": "deny",
      "~/Library/LaunchAgents/*": "deny", "~/.ssh/*": "deny", "~/.gitconfig": "ask",
      "/System/*": "deny", "/Library/*": "deny", "/etc/*": "deny", "/usr/*": "deny",
      "~/.config/opencode/*": "deny", "*opencode.json*": "deny", "*/.opencode/*": "deny",
      "~/Library/Application Support/KrewBot/*": "deny"
    },
    "bash": {
      "*": "allow",
      "git push*": "ask",
      "curl *-d*": "ask", "curl *--data*": "ask", "curl *-F *": "ask", "curl *--form*": "ask",
      "curl *-T *": "ask", "curl *--upload-file*": "ask", "curl *-X*": "ask", "curl *--request*": "ask",
      "wget *--post*": "ask",
      "ssh *": "ask", "scp *": "ask", "sftp *": "ask", "rsync *:*": "ask",
      "nc *": "ask", "ncat *": "ask", "telnet *": "ask",
      "npm publish*": "ask", "pnpm publish*": "ask", "yarn publish*": "ask", "bun publish*": "ask",
      "cargo publish*": "ask", "twine upload*": "ask", "gem push*": "ask", "docker push*": "ask",
      "gh *": "ask", "gh * list*": "allow", "gh * view*": "allow", "gh * status*": "allow", "gh * diff*": "allow",
      "gh api*": "ask", "gh * create*": "ask", "gh * comment*": "ask", "gh * merge*": "ask",
      "vercel*": "ask", "fly *": "ask", "terraform apply*": "ask", "kubectl *": "ask",
      "aws *": "ask", "gcloud *": "ask", "az *": "ask", "stripe *": "ask", "cast send*": "ask",
      "mail *": "ask", "mailx *": "ask", "sendmail *": "ask", "msmtp *": "ask",
      "osascript*": "ask", "shortcuts run*": "ask",
      "defaults write*": "ask", "launchctl *": "ask", "diskutil *": "ask", "networksetup *": "ask",
      "rm *-r* /*": "ask", "rm *-r* ~*": "ask", "rm *-r* $HOME*": "ask",
      "rm *-r* /": "deny", "rm *-r* /*/": "deny", "rm *-r* ~": "deny", "rm *-r* ~/": "deny",
      "rm *-r* $HOME": "deny", "rm *-r* $HOME/": "deny",
      "rm *-r* /System*": "deny", "rm *-r* /Library*": "deny", "rm *-r* /usr*": "deny",
      "rm *-r* /etc*": "deny", "rm *-r* /Applications*": "deny", "rm *-r* /Users": "deny",
      "rm *-r* ~/Library": "deny", "rm *-r* ~/Documents": "deny", "rm *-r* ~/Desktop": "deny",
      "sudo*": "deny", "su *": "deny", "doas *": "deny",
      "dd *of=/dev/*": "deny", "mkfs*": "deny", "newfs*": "deny", "diskutil *erase*": "deny",
      "csrutil *": "deny", "spctl *": "deny", "nvram *": "deny", "tccutil *": "deny", "systemsetup *": "deny",
      "security *": "deny", "launchctl load*": "deny", "launchctl bootstrap*": "deny",
      "crontab *": "deny", "crontab -l": "allow", "kill *-1": "deny",
      "shutdown*": "deny", "reboot*": "deny", "halt*": "deny",
      "*with administrator privileges*": "deny",
      "*.ssh/*": "deny", "*.aws/credentials*": "deny", "*Keychains*": "deny", "*Cookies*": "deny",
      "*Login Data*": "deny", "*.netrc*": "deny", "*.gnupg*": "deny"
    },
    "krewbot_*": "allow",
    "ext-*": "ask"
  }
}
```

## Notes

- **Rule order:** the last matching rule wins, so cautious rules go last. A mid-pattern `*` rule could be
  beaten by putting the keyword in an argument or a redirect (`gh auth token > view`): an allow now holds only
  when the command's subcommand alone allows it too (gh's command and subcommand, git without its global options
  such as `-C`, `-c`, `--git-dir`, `--work-tree`; security audit 2026-12-03, #40).
- **The upload card is a speed bump, not a boundary (security audit 2026-12-03, #35):** curl's and wget's
  arguments are read the way they read them (`--json`, `-F`/`-T` with the value attached, `@file` anywhere,
  `--data-*`, `-G` with data, `--url-query`, `-K`; wget's `--post-*`, `--body-*`, `--method`, `-e`), and any
  body, form, file, method or option file asks. A GET with the data in its URL, a download tool we don't read, and
  code in another language (`python3 -c`, `node -e`, run freely) still send without a card, except as below. No
  network proxy or egress allow-list (layer D) stands behind it.
- **After content from outside (approved 2026-12-07):** once a turn has read content from outside (a web fetch or
  search, curl or wget, an email, calendar event or message from other people, a browser page, an app's result,
  another service's tool, an attachment, a friend's assistant's note, or a worker's or scheduled run's report
  that read one), until the person's next message, a web fetch, curl or wget whose link carries data (a query
  value bigger than a flag, which is up to 3 letters or digits or true/false/yes/no/on/off, like `rules=1` or
  `lang=en`; or a path over 100 characters) to a site the person didn't name in their message and hasn't set to
  Always, and that no result this turn showed as it is (a page's own link, whole or as `/path?query`), asks "Send data out" for that site; its card shows what's sent and offers "Always allow <site>". An app's
  change that runs by default (creating, editing, uploading) asks too, with the tool's usual Always. Before any such
  read nothing changes. A worker starts with its chat's state. Data split over short links, put in the host name or
  sent by a browser page or another language still goes without a card.
- **App control and persistence at the kernel (security audit 2026-12-03, #9; review 2026-12-06):** both profiles
  refuse Apple Events and the sandboxed one the Shortcuts command. Driving an app goes through the "Run outside the
  sandbox" card, where an app set to Always for "Control other apps" runs with no card (never offered for apps that
  run code: Finder, Terminal, System Events, Script Editor, iTerm, Shortcuts…). Both profiles refuse launchd job
  creation and writes to the crontab folder.
- **Verified in OpenCode v1.19.5** (KrewBot moved to 2.3.2 on 2026-11-23; OpenCode's own permission rules now
  allow everything but Code Mode, subagents and `question`, and the guard plugin is the gate):
  - bash commands are parsed with tree-sitter, and each part of a pipe, `&&` chain or `$(…)` is checked;
  - `~` and `$HOME` are expanded in patterns but not in command text;
  - MCP tools are matched by `<server>_<tool>`, with no access to arguments;
  - `--auto` still enforces deny;
  - the dev branch is rewriting permissions, so pin the version.
- **Assumed, not checked:** our tool and server names, `sandbox-exec` continuing to work, and the read tool
  matching absolute paths outside the workspace.
