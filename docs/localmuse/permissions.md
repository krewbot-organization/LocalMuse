# KrewBot permission model

The tiers below describe full access on Mac and the container. The default Mac sandbox
further restricts file access. See [design §9](design.md#9-permissions-and-approvals)
for enforcement and exceptions, including spending budgets.

## Principle

Evaluate the requested action, its destination and the data involved. Reading public
information can proceed while an unrelated action waits for review. Some actions are
denied even if the user offers to approve them.

## Public research

Opening KrewBot's browser and ordinary searches need no approval by themselves.
[Browser access](browser.md) can require a separate user choice. Both engine paths
ask each time a search matches a private-data pattern. The card omits the query.
Patterns can flag benign queries and miss unstructured personal information.

For direct fetches and recognized curl and wget reads, the server checks each URL before dispatch.
Private details require a one-time decision even on the first call, including on an already allowed site.
Explicit browser open and navigation use the same private-query check before login handling.

Recognize a structured read from its parameters, including on the first call.
An article lookup pairs a parse or query action with one title and an explicit response
property. A snapshot lookup pairs one bare domain (optionally with www) with a valid
calendar timestamp. Additional fields must be recognized controls for that operation.
A fixed loop over literal domains is checked as a batch before any request runs.

For a generic HTTPS lookup, a domain or whole phrase in the user's request still qualifies.
A prior search result's title or domain alone cannot authorize arbitrary text. The existing
exact-link rule below is separate. A match never stores a site grant. Unknown parameters,
computed targets and ambiguous requests can still require review. The classifier recognizes
request shapes. It cannot certify the remote service's behavior or the origin of free text.

See [search policy](../../server/src/permissions/search.ts), [dispatch tests](../../server/test/e2e/public-reads.test.ts)
and the [bounded model](../../verification/models/public_reads.py). The model assumes correct extraction
and checks up to two URLs across three prior histories. It does not prove that shell parsing or recognition
of personal information is complete.

## Tiers

- **Allow:** almost all shell use, git (not push), installs and builds, ordinary public GET requests, reading and editing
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
| Email | search, read, draft; move to a folder, mark read or flagged (said, with how to undo) | send, reply, forward; move to the trash or junk |
| Calendar | read; create events with no guests; move or change one with no guests (said, with what it was); delete one KrewBot made | deleting an event KrewBot didn't make; invites, answers to invites, or changes to events that have attendees |
| Messages | read | send |
| Notes, files, reminders | create; edit a note KrewBot made (said, with the old text) | editing a note the person wrote |
| The person's files | in the owner's chats: Spotlight search and `use_file` in ~/Documents, ~/Desktop and ~/Downloads (each folder can be set back to Ask in Settings → Privacy & Security) | Spotlight over the whole Mac; `use_file` elsewhere, for a secrets file, or in a guest's chat |
| Contacts | read; add (said) | changing a contact the person has |
| Browser | ordinary navigation and search | sensitive searches, form submissions, posting and purchases subject to the applicable policy |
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
  The MCP servers a person adds on their Mac (design §15) start through it too, from the app.
- **D.** A container egress allow-list. **Rejected for v1.**

## Approval lifecycle

The server pauses the action under review. Independent work may continue. A card
presents a request in the originating conversation. Match answers by request ID
so a repeated answer cannot resolve another request.

- **Delivery.** An ordinary chat can receive a hidden follow-up when the decision is ready.
  An [interactive worker](workers.md) keeps its own decisions across attempts and tools.
  A live call can consume the answer, otherwise it follows the worker into its next turn.
  The parent cannot reuse it. Rejection means the action must not be retried automatically.
- **Pending review.** The ordinary review window is three days with reminders after four hours
  and on the expiry day. A worker can retire the request much earlier. The [worker deadlines](workers.md#lifetime-and-ownership)
  apply even if the card would otherwise remain valid. Closing a required page can invalidate it too.
- **After approval.** A one-time grant covers one reviewed action. The ten-minute use window
  starts at pickup. Time queued before pickup does not spend that window. A required permission
  step can hold the grant. Worker retirement still takes precedence.
- **After handoff.** A lost reply can leave the outcome unknown. Check what happened
  before attempting the action again. Handing back a browser page confers no approval.

See [the approval store](../../server/src/approvals/approvals.ts),
[grant model](../../verification/models/grants.py) and [decision replay](../../server/test/e2e/approval-model.test.ts).

## Two engines

Claude Code and OpenCode use different hooks. Both routes consult the server's
[permission policy](../../server/src/permissions/). Generated engine configuration
can change with the selected mode. Check both routes when changing a shared rule.

## Container differences

- Drop the macOS-only rules.
- Deny `rm -r` on the workspace and memory volumes.
- No tokens in the container's environment.
- Never run OpenCode with `--auto`.

## Notes

- **Rule order:** the last matching rule wins, so cautious rules go last. A mid-pattern `*` rule could be
  beaten by putting the keyword in an argument or a redirect (`gh auth token > view`): an allow now holds only
  when the command's subcommand alone allows it too (gh's command and subcommand, git without its global options
  such as `-C`, `-c`, `--git-dir`, `--work-tree`; security audit 2026-12-03, #40).
- **The upload card is a speed bump, not a boundary (security audit 2026-12-03, #35):** curl's and wget's
  arguments are read the way they read them (`--json`, `-F`/`-T` with the value attached, `@file` anywhere,
  `--data-*`, `-G` with data, `--url-query`, `-K`; wget's `--post-*`, `--body-*`, `--method`, `-e`), and any
  body, form, file, method or option file asks. No network proxy or egress allow-list stands behind it.
- **Direct web reads.** Apart from the public research rules above, a query larger than a small flag or
  a path over 100 characters asks to send data out unless the user named the site, granted Always,
  or a result showed that link. This applies before and after outside input. Tiny flags, data in
  host names, requests initiated by page scripts and code in other languages remain limitations.
- **After outside input.** Until the next user message, an app change that normally runs by default
  asks with the tool's usual Always option. A worker starts with its chat's outside-input state.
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
