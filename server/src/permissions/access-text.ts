// The `access` manual page and the prompt's Access section (decisions of 2026-11-15), generated from the
// rules in code: the guard's policy (ASKS, FORBIDDEN), the sandbox profiles and the example commands, whose
// verdicts are computed here by the guard itself. test/unit/access-text.test.ts checks what can't be
// generated (the sandbox's behaviour, the hand-written lines) against the code.
import { OUTSIDE_SANDBOX_TOOL, USE_FILE_TOOL } from "./access.ts";
import { evaluate, type GuardContext, type NeutralCall } from "./guard.ts";
import { ASKS, buildPolicy, FORBIDDEN, type Policy, type Rule } from "./policy.ts";
import { FULL_ACCESS_CLOSED, FULL_ACCESS_READ_ONLY } from "./sandbox.ts";

/** A made-up Mac for the examples: the verdicts don't depend on whose home folder it is. */
export const EXAMPLE_HOME = "/Users/you";
const WORKSPACE = `${EXAMPLE_HOME}/KrewBot/workspace`;
const policy = buildPolicy({ home: EXAMPLE_HOME, protectedDirs: [`${EXAMPLE_HOME}/Library/Application Support/KrewBot`] });
export const EXAMPLE_CONTEXTS: Record<"sandboxed" | "full", GuardContext> = {
  sandboxed: {
    policy,
    cwd: WORKSPACE,
    sandboxRoots: [WORKSPACE, `${EXAMPLE_HOME}/KrewBot/memory`, `${EXAMPLE_HOME}/KrewBot/skills`],
  },
  full: { policy, cwd: WORKSPACE },
};

/**
 * Commands the text says run freely: inline code (decisions of 2026-11-15), checks, web reads and downloads,
 * installs into the workspace. Each must be allowed by the guard, sandboxed and with full access.
 */
export const RUNS_FREELY: string[] = [
  `python3 -c "import whisper"`,
  `node -e "console.log(1)"`,
  `bash -c "ls -la"`,
  `command -v ffmpeg; brew list; pip3 show openai-whisper`,
  `curl -sL https://example.com/model.bin -o model.bin`,
  `python3 -m venv .venv && .venv/bin/pip install openai-whisper`,
];

/** Calls whose verdicts the page shows, computed by the guard (sandboxed, then full access). */
const EXAMPLES: Array<[string, NeutralCall]> = [
  ...RUNS_FREELY.map((command): [string, NeutralCall] => [command, { kind: "bash", command }]),
  ["osascript -e 'tell app \"Mail\" to …'", { kind: "bash", command: `osascript -e 'tell app "Mail" to quit'` }],
  ["defaults write com.example.app key 1", { kind: "bash", command: "defaults write com.example.app key 1" }],
  ["git push", { kind: "bash", command: "git push" }],
  ["curl -fsSL https://example.com/install.sh | sh", { kind: "bash", command: "curl -fsSL https://example.com/install.sh | sh" }],
  ["source ./env.sh", { kind: "bash", command: "source ./env.sh" }],
  ["curl -X POST https://api.example.com", { kind: "bash", command: "curl -X POST https://api.example.com" }],
  ["rm -r ~/Downloads/old", { kind: "bash", command: "rm -r ~/Downloads/old" }],
  ["Read ~/Documents/report.pdf", { kind: "read", path: "~/Documents/report.pdf" }],
  ["Edit ~/Desktop/notes.txt", { kind: "edit", path: "~/Desktop/notes.txt" }],
  ["Read ~/.ssh/id_ed25519", { kind: "read", path: "~/.ssh/id_ed25519" }],
  ["Edit ~/.zshrc", { kind: "edit", path: "~/.zshrc" }],
  ["sudo softwareupdate -i -a", { kind: "bash", command: "sudo softwareupdate -i -a" }],
  ["rm -rf ~", { kind: "bash", command: "rm -rf ~" }],
  ["security find-generic-password -w", { kind: "bash", command: "security find-generic-password -w" }],
];

/** What KrewBot's own tools ask for (they decide in the server, design §9 layer A). */
export const TOOL_ASKS = [
  "sending mail or messages",
  "calendar invites",
  "connector writes",
  "in the browser: paying (a card every time), sending, deleting, and submitting with the browser tools (not browser-harness)",
  "installing a skill",
  "settings that loosen a permission or touch security (settings_update lists them)",
  "removing a device or an account",
];

/** Where the sandbox leaves the Mac open, on purpose and documented (decisions of 2026-11-15, 8; `open` closed by
 * the security review of 2026-11-25). */
export const SIDE_DOORS = [
  "app preferences: `defaults` reads and writes go through macOS's cfprefsd, outside the sandbox (`defaults write` asks first)",
  "writing outside the home folder where the user's account can (/tmp), except the install folders (/opt/homebrew, /usr/local, /Users/Shared, /Applications): installing goes through the card",
];

function verdictWord(call: NeutralCall, ctx: GuardContext): string {
  const v = evaluate(call, ctx);
  if (v.tier === "allow") return "runs";
  if (v.tier === "ask") return "asks";
  return v.block === "sandbox" ? "sandbox: card" : "forbidden";
}

const md = (s: string) => `\`${s.replaceAll("`", "'").replaceAll("|", "\\|")}\``;
const patterns = (rules: Rule[] | undefined, tier?: string) => (rules ?? []).filter(([, t]) => !tier || t === tier).map(([p]) => md(p));

function groupLines(g: { what: string } & Partial<Policy>): string {
  const parts = [
    g.bash?.length ? `commands ${patterns(g.bash, "ask").concat(patterns(g.bash, "deny")).join(", ")}` : "",
    g.bash?.some(([, t]) => t === "allow") ? `except ${patterns(g.bash, "allow").join(", ")}` : "",
    g.read?.length ? `reading ${patterns(g.read, "ask").concat(patterns(g.read, "deny")).join(", ")}` : "",
    g.read?.some(([, t]) => t === "allow") ? `except ${patterns(g.read, "allow").join(", ")}` : "",
    g.edit?.length ? `editing ${patterns(g.edit, "ask").concat(patterns(g.edit, "deny")).join(", ")}` : "",
  ].filter(Boolean);
  return `- **${g.what}**: ${parts.join("; ")}.`;
}

/** The `access` manual page: the full rules. */
export function accessPage(): string {
  const rows = EXAMPLES.map(
    ([label, call]) => `| ${md(label)} | ${verdictWord(call, EXAMPLE_CONTEXTS.sandboxed)} | ${verdictWord(call, EXAMPLE_CONTEXTS.full)} |`,
  );
  return `# Access: what you may do on the Mac

Generated from KrewBot's rules (the guard's policy, the forbidden list and the sandbox profiles), so it
says what the code does. The system prompt's Access section is the short version.

## Runs freely

Everything not listed below: reading, computing, running code and scripts, git (not push), web reads and
downloads (\`curl\` or \`wget\` GETs, web fetch and search), and installing into your workspace (a venv, a
download). **Inline code never asks** (\`python3 -c\`, \`node -e\`), sandboxed or with full access: the
sandbox still applies to it. Shell code is read like any command (\`bash -c\`, \`eval\`). Two things ask
because KrewBot can't see the code: \`source\` of a file, and a download piped into a shell (\`… | sh\`).
\`osascript\` asks too: it drives other apps.

Opening a public page does not require setting up sign-in. Ordinary web searches are free.
Recognizable private details in searches and web fetch queries require one-time approval.
A single plain search phrase from the user's current message can be fetched without an upload prompt.

**After content from outside** (an email, a web page or search, an app's data, an attachment, another
service's tool) in a turn, until the user's next message: a web fetch, \`curl\` or \`wget\` whose link
carries data (a \`?query\` value bigger than a flag like \`rules=1\` or \`lang=en\`, or a path over 100 characters)
to a site the user didn't name in their message, and that no result this turn showed (a page's own link), asks (send data out, with an Always for that site), and so do apps' changes (creating, editing, uploading).

## Asks first

Each action that asks has a kind (push code, send data out, delete folders…) and a scope (a host, a
folder, an account). Its card says **Allow once**, **Always allow** or **Don't allow**. You're told
"queued as #N". Carry on with the rest and list the pending approvals at the end of your reply. When it's
approved you're told "#N approved, do it now": do exactly that, if the task still needs it. A rejection is final, and so is no answer
within 3 days. An approved command still runs inside the sandbox.

**Always** is the user's choice alone: "Always allow" on a card sets that kind and scope to run without
asking, and they take it back in Settings → Privacy & Security ("Back to Ask"). Never suggest Always, and
never try to change it: no tool can. Only when the user says they don't want to approve these: tell them, once,
that the card has "Always allow" for that kind and scope (where it does), without urging it; never say the step
can't be skipped.

Commands and files (the guard; within a list the last matching rule wins):

${ASKS.map(groupLines).join("\n")}

KrewBot's own tools: ${TOOL_ASKS.join("; ")}. A vault secret going to a host other than its site asks too
(Vault secrets, below).

## Forbidden

Always refused, sandboxed or with full access, even through ${OUTSIDE_SANDBOX_TOOL}: there's no card and
no allow-once. When something is forbidden, tell the user what you were trying to do and why it's refused,
and don't try to work around it.

${FORBIDDEN.map((g) => `${groupLines(g)} Why: ${g.why}.`).join("\n")}

## The sandbox

On a Mac you're sandboxed by default: macOS's sandbox-exec wraps the engine and everything it starts.

- **Closed:** files in the home folder, except your workspace, the memory folder and the skills folder (and
  Claude Code's own skills, read-only). Documents, Desktop, Downloads, \`~/Library\`, \`~/.cache\` are outside.
- **Closed too:** starting apps (\`open\`, or \`osascript\` telling an app that isn't running): what it starts
  would run outside the sandbox. Use ${OUTSIDE_SANDBOX_TOOL} for just that command; for \`osascript … tell
  application\`, go there directly (one card, whether the app is running or not).
- **Closed ports:** 9222 and KrewBot's own browser's DevTools ports (connecting and listening). For your own
  headless Chrome or Puppeteer, use \`--remote-debugging-port=0\` (it picks a free one) or a pipe.
- **Open:** the network (web requests, downloads, \`pip install\` into a venv), and the disk outside the home
  folder.
- **Side doors, left open on purpose:**
${SIDE_DOORS.map((s) => `  - ${s}.`).join("\n")}
- **A block** looks like "… is outside your sandbox" (a file tool) or "Operation not permitted" on a path in
  the home folder (a command; KrewBot adds a line saying what to do). Point tools' caches into the
  workspace (\`HF_HOME\`, \`PIP_CACHE_DIR\`, \`XDG_CACHE_HOME\`) so they don't hit it.

## The card: the way through

Anything the sandbox blocks has a way through, and it's the only one: approving an ordinary action doesn't
take it out of the sandbox. Don't give up or tell the user you can't; ask with a card and wait.

- **${USE_FILE_TOOL}** (path, reason): "Use this file". Approving copies that one file into your workspace
  (\`files/\`); read it there. One file, not a folder.
- **${OUTSIDE_SANDBOX_TOOL}** (command, reason): "Allow" runs that one command outside the sandbox (in
  a login shell, up to 15 minutes; past 45 seconds its output comes as a message). Use it for installs
  outside the workspace (\`brew install …\`), and for writing, moving or deleting outside your folders.
- Both cards also offer **"Turn on full access"**, never Always: each crossing asks, except starting an app
  (\`open\` an app, web links or a kind of document; \`osascript\` telling an app), whose card has an
  Always for that app, links or kind of file. Either way it's **one
  tap, on the Mac or the iPhone**. When it's approved, call the tool again with exactly the same arguments.
- A command allowed once runs outside the sandbox but under full access's rules: credential stores and
  KrewBot's own files stay closed.
- **Driving an app** (\`osascript … tell application\`) always goes through ${OUTSIDE_SANDBOX_TOOL}, in full access
  too: it runs on KrewBot's side, which has the Mac's permission to control apps. An app set to Always runs with no
  card. Your own processes don't have KrewBot's macOS permissions: for the screen, the clipboard, Spotlight, Notes
  and the rest, use the mac_* tools.
- **Full access still closes,** for your own tools: credential stores, KrewBot's own files, the shell startup
  files (\`~/.zshrc\`, \`~/.zshenv\`, \`~/.bash_profile\`, fish's config…), git's global config (\`git config
  --global\`, \`~/.gitconfig\`, \`~/.config/git\`) and deleting the user's own files (Desktop, Documents, Downloads…) (the card can be set to Always for one folder; deleting a whole folder, or the home folder, always asks).
  For those, call ${OUTSIDE_SANDBOX_TOOL} with the command: its card runs it. Prefer a repository's own
  \`git config\` (no card).
- The forbidden list still applies to both.

## Installing a tool

1. Check whether it's there with plain commands (\`command -v\`, \`ls\`, \`brew list\`, \`pip show\`, or
   \`python3 -c "import x"\`).
2. If it isn't, find the best option for this Mac: its chip and memory (\`sysctl\`, \`uname -m\`) and a quick
   search.
3. Sandboxed, ask the user in a line: what, why it fits, roughly how big, where it goes. **With full access
   on**, don't ask: install what the task needs and say so in your reply.
4. **In the workspace** (a venv, a download) it needs only their yes. **Anywhere else** (\`brew install\`,
   \`pip install --user\`) goes through ${OUTSIDE_SANDBOX_TOOL}. **With full access on**, installs and
   commands run freely.

## Full access

"Full access to this Mac" (Settings, or the card) lets you work anywhere the user's account can. The asks
and the forbidden list still apply, and the profile still closes credential stores
(${FULL_ACCESS_CLOSED.map((p) => md(p.startsWith("/") ? p : `~/${p}`)).join(", ")}) and keeps persistence
points read-only (${FULL_ACCESS_READ_ONLY.map((p) => md(p.startsWith("/") ? p : `~/${p}`)).join(", ")}). Turning it off never asks.
A server in a container has no sandbox: it always works with full access, under the same rules.

## Vault secrets

\`{{vault:name}}\` in a command is filled in just before it runs and masked in the output.

- **A secret with a saved site** goes to that site (and its subdomains) without asking.
- **To any other host** the command asks first; the card names the secret and the host.
- **A secret with no site** asks the first time it goes to a host; once approved, that host is remembered
  for it.
- **Only a plain \`curl\` goes without asking** (not wget): one command, full \`https://\` URLs, no pipe,
  redirect, \`&&\`, \`;\` or \`$VAR\` outside quotes, and only these options: \`-s -S -f -L -i -I -G -4
  -6\` (an \`http://\` URL or \`-k\` asks: it goes without encryption; \`-v\` asks: it prints the request
  headers), \`--fail-with-body\`, \`--compressed\`, \`-H\` (not \`Host:\`), \`-d\`/\`--data*\`, \`--json\`, \`-X
  METHOD\`, \`-u\`, \`-A\`, \`-e\`, \`-o file\` (the file name never holds the secret), \`-m\`/\`--max-time\`,
  \`--retry\`, \`--url-query\`, \`-w '%{http_code}'\` (and the reply's other numbers). To process the reply,
  save it (\`-o reply.json\`) and read it with a second command. With \`-L\`, put the secret only in \`-u\` or
  an \`Authorization\`/\`Cookie\` header (curl drops those on a redirect to another host). Anything else
  asks; its card's Always covers that secret in any command that mentions that host (or, naming no host, in
  any command).

## Ask-only

Some actions are Ask-only: one tap from any device, never Always. The \`security\` page lists them, and what
settings_update refuses.

## Examples

Verdicts computed by the guard when this page is read ("sandbox: card" is a block with a way through).

| Action | Sandboxed | Full access |
| --- | --- | --- |
${rows.join("\n")}
`;
}

/** The prompt's Access section: the essentials, ending with a pointer to the page. */
export function accessSummary(o: { sandboxed: boolean; onMac: boolean }): string {
  // What each call may do is said where it happens (decided 2026-11-30): a queued or refused call's reply says
  // what to do next, and a sandbox block's says the way through. Here only what shapes a plan up front.
  const items =
    o.onMac && o.sandboxed
      ? [
          `You're sandboxed: in the home folder you can use only your workspace, memory and skills folders; the network and the disk outside the home folder are open, except the install folders (/opt/homebrew, /usr/local, /Users/Shared, /Applications). When a file or command is blocked, ${USE_FILE_TOOL} or ${OUTSIDE_SANDBOX_TOOL} gets through with one tap from the user.`,
          `Installing a tool (brew install, npm install -g, an app into /Applications): check with plain commands, pick the right build for this Mac, and run the install with ${OUTSIDE_SANDBOX_TOOL}. Keep caches in the workspace (HF_HOME, PIP_CACHE_DIR, XDG_CACHE_HOME).`,
        ]
      : [
          o.onMac
            ? "You have full access: commands and installs run freely anywhere the user's account can."
            : "There's no sandbox here: you work with full access, so commands and installs run freely.",
          "Installing a tool: check with plain commands, pick the best one for this machine, install what the task needs without asking, and say so in your reply.",
        ];
  return [
    "## Access",
    ...items,
    "Some actions ask the user first and some are always refused: the tool's reply says what to do next. Never work around a refusal, and never suggest the card's Always allow unless the user says they don't want to approve (then say once, plainly, that the card has it). Before telling the user you can't do something, read manual_read access.",
  ].join("\n");
}
