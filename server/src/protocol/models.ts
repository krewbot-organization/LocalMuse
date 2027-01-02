// KrewBot wire models. These are the shapes clients see; the Swift Codable types mirror them by hand
// and both sides test against the JSON fixtures in /protocol/fixtures.
import { Type, type Static } from "@sinclair/typebox";

export const Id = Type.String({ minLength: 1, maxLength: 64 });

export const Author = Type.Union([Type.Literal("user"), Type.Literal("agent"), Type.Literal("system")]);
export type Author = Static<typeof Author>;

export const TextPart = Type.Object({
  type: Type.Literal("text"),
  text: Type.String(),
  /** Server time of the first delta (Unix ms), for ordering a preview against its worker's result. */
  startedAt: Type.Optional(Type.Integer()),
  /** `friend`: a note carrying a friend's assistant's words (friends.md); bug reports leave it out. */
  from: Type.Optional(Type.Literal("friend")),
  /**
   * A finished ask, for the apps to show as a message from the friend's assistant (friends.md, 2026-11-27): `text`
   * stays the whole note (the agent and search read it), this is its pieces.
   */
  friend: Type.Optional(
    Type.Object({
      label: Type.String({ description: 'The friend, as the user calls them: shown as "<label>\'s assistant"' }),
      asked: Type.Optional(Type.String({ description: "What the user asked, shown small" })),
      answer: Type.String({ description: "Their answer (a quote), or our own line when it couldn't ask" }),
      outcome: Type.Union([Type.Literal("answer"), Type.Literal("needs-you"), Type.Literal("failed")]),
    }),
  ),
});

export const AttachmentPart = Type.Object({
  type: Type.Literal("attachment"),
  attachmentId: Id,
  name: Type.String(),
  mime: Type.String(),
  size: Type.Integer(),
  kind: Type.Union([Type.Literal("image"), Type.Literal("file")]),
});

export const ToolStatus = Type.Union([
  Type.Literal("running"),
  Type.Literal("done"),
  Type.Literal("error"),
  Type.Literal("awaiting_approval"),
  Type.Literal("denied"),
]);
export type ToolStatus = Static<typeof ToolStatus>;

export const ToolPart = Type.Object({
  type: Type.Literal("tool"),
  toolCallId: Type.String(),
  name: Type.String({ description: "Friendly name shown to the user" }),
  rawName: Type.String(),
  status: ToolStatus,
  summary: Type.String(),
  approvalId: Type.Optional(Type.Integer()),
  doing: Type.Optional(Type.String({ description: 'What it\'s doing, in words, while it runs ("Searching the web: pizza")' })),
  did: Type.Optional(Type.String({ description: 'What it did, in words, once done ("Searched the web: pizza")' })),
  startedAt: Type.Optional(Type.Integer({ description: "Unix ms" })),
  endedAt: Type.Optional(Type.Integer({ description: "Unix ms: with startedAt, how long the reply's steps took" })),
  changes: Type.Optional(
    Type.Boolean({ description: "It changes something outside the chat (sends, adds, deletes): the chat keeps it in view" }),
  ),
  input: Type.Optional(Type.String({ description: "Compact JSON, truncated" })),
  output: Type.Optional(Type.String({ description: "Truncated output" })),
});

export const VaultKind = Type.Union([Type.Literal("login"), Type.Literal("secret")]);
export type VaultKind = Static<typeof VaultKind>;

/** A live browser page (design §14): tied to the chat that opened it. */
export const BrowserInfo = Type.Object({
  id: Type.String({ description: "b1, b2…" }),
  chatId: Id,
  url: Type.String(),
  title: Type.String(),
  takenOver: Type.Boolean({ description: "The user is controlling it; the agent waits" }),
  openedAt: Type.Optional(Type.Integer({ description: "When the page was requested, in Unix ms. Stable across navigation and handback." })),
  lastUsedAt: Type.Integer(),
  paused: Type.Optional(
    Type.Boolean({
      description: 'Its live view paused (browser.paused) until someone watches it again: the apps say "Paused, tap to resume"',
    }),
  ),
});
export type BrowserInfo = Static<typeof BrowserInfo>;

/** One tool of a connector and whether it runs without asking (design §15). */
export const ConnectorTool = Type.Object({
  name: Type.String(),
  title: Type.Optional(Type.String()),
  description: Type.String(),
  readOnly: Type.Boolean({ description: "The server marks it read-only (readOnlyHint)" }),
  permission: Type.Union([Type.Literal("allow"), Type.Literal("ask"), Type.Literal("deny")], {
    description:
      "What it does now: the user's choice for it, else for its connector, else by kind (reads and ordinary changes run; deleting, sending, posting, sharing, paying, deploying ask)",
  }),
  choice: Type.Optional(
    Type.Union([Type.Literal("allow"), Type.Literal("ask"), Type.Literal("deny")], { description: "The user's choice for this tool" }),
  ),
  allowed: Type.Boolean({ description: "permission is allow (older apps)" }),
});
export type ConnectorTool = Static<typeof ConnectorTool>;

/** A remote MCP server the agent can use (design §15). */
export const Connector = Type.Object({
  id: Id,
  name: Type.String(),
  url: Type.String(),
  enabled: Type.Boolean(),
  status: Type.Union([Type.Literal("ok"), Type.Literal("needs_signin"), Type.Literal("error")]),
  error: Type.Optional(Type.String()),
  logo: Type.Optional(Type.String({ description: "A bundled logo: the asset logo-<logo> in the apps" })),
  logoKey: Type.Optional(Type.String({ description: "A logo the server keeps: apps.logo" })),
  kind: Type.Optional(
    Type.Union([Type.Literal("composio"), Type.Literal("mac")], {
      description:
        "composio: through the user's Composio project (url is composio:<toolkit>); mac: an MCP server that runs on the user's Mac (url is that Mac's name); absent: a remote MCP server",
    }),
  ),
  macDeviceId: Type.Optional(Type.String({ description: "kind mac: the Mac it runs on" })),
  choice: Type.Optional(
    Type.Union([Type.Literal("allow"), Type.Literal("ask"), Type.Literal("deny")], { description: "The user's choice for all its tools" }),
  ),
  tools: Type.Array(ConnectorTool),
  accounts: Type.Optional(
    Type.Array(
      Type.Object({
        id: Id,
        label: Type.String({
          description: "How the assistant and Settings name it: the service's name for it, else the app's with a number",
        }),
        status: Type.Union([Type.Literal("ok"), Type.Literal("needs_signin"), Type.Literal("error")]),
        error: Type.Optional(Type.String()),
      }),
      {
        description:
          "With more than one account: each, the app's own first. connectors.signIn and connectors.remove take an account's id; connectors.addAccount adds one",
      },
    ),
  ),
  createdAt: Type.Integer(),
});
export type Connector = Static<typeof Connector>;

/** An app the user can add from "Add an app" (design §15). */
export const DirectoryApp = Type.Object({
  id: Type.String(),
  name: Type.String(),
  description: Type.String(),
  kind: Type.Union([Type.Literal("mcp"), Type.Literal("composio")], {
    description: "mcp: a remote MCP server (connectors.add with url); composio: through the user's Composio project (apps.connect with id)",
  }),
  url: Type.String({ description: "mcp: the server's URL; composio: composio:<toolkit>" }),
  logo: Type.Optional(Type.String({ description: "A bundled logo: the asset logo-<logo> in the apps" })),
  logoKey: Type.Optional(Type.String({ description: "A logo the server keeps: apps.logo" })),
  tested: Type.Boolean({ description: "On our tested list; untested ones come from a search and ask to confirm" }),
  added: Type.Boolean({ description: "Already one of the user's connectors" }),
  needsComposio: Type.Optional(
    Type.Boolean({ description: "composio: sign in to Composio first (apps.setUpComposio); the list is Composio's popular apps" }),
  ),
  popular: Type.Optional(Type.Boolean({ description: "Among the most used apps, shown first (direct or through Composio alike)" })),
});
export type DirectoryApp = Static<typeof DirectoryApp>;

/** A value a Composio app needs from the person (an API key, a subdomain…). */
export const AppField = Type.Object({
  name: Type.String(),
  label: Type.String(),
  description: Type.Optional(Type.String()),
  secret: Type.Boolean({ description: "Typed hidden" }),
  required: Type.Boolean(),
});
export type AppField = Static<typeof AppField>;

/** The user's own browsers the Mac app can import cookies from (design §14). */
export const CookieBrowser = Type.Union([
  Type.Literal("chrome"),
  Type.Literal("arc"),
  Type.Literal("brave"),
  Type.Literal("edge"),
  Type.Literal("safari"),
]);
export type CookieBrowser = Static<typeof CookieBrowser>;

/** One cookie, as the Mac app read it (Playwright's shape). */
export const Cookie = Type.Object({
  name: Type.String({ maxLength: 4096 }),
  value: Type.String({ maxLength: 16_384 }),
  domain: Type.String({ maxLength: 500 }),
  path: Type.String({ maxLength: 2000 }),
  expires: Type.Number({ description: "Unix seconds; -1 for a session cookie" }),
  httpOnly: Type.Boolean(),
  secure: Type.Boolean(),
  sameSite: Type.Union([Type.Literal("Strict"), Type.Literal("Lax"), Type.Literal("None")]),
});
export type Cookie = Static<typeof Cookie>;

export const PROVIDER_IDS = [
  "claude-subscription",
  "chatgpt-subscription",
  "anthropic",
  "openai",
  "openrouter",
  "google",
  "opencode-free",
  // "Run on this Mac": a model the Mac runs itself (llama.cpp), Apple Silicon only.
  "mac-local",
  // "Your model server": an OpenAI-compatible server the person runs (Ollama, llama.cpp…), not on a hosted assistant.
  "model-server",
] as const;
export const ProviderId = Type.Union(PROVIDER_IDS.map((p) => Type.Literal(p)));
export type ProviderId = (typeof PROVIDER_IDS)[number];

/**
 * The built-in connections (design §10, §13): apps on the Mac, and mail accounts (IMAP, with CalDAV
 * calendars). Gmail, Google Calendar, Google Drive and Outlook come through Composio as apps (2026-11-15).
 */
export const CONNECTION_IDS = ["apple_calendar", "apple_reminders", "apple_contacts", "imap"] as const;
export const ConnectionId = Type.Union(CONNECTION_IDS.map((c) => Type.Literal(c)));
export type ConnectionId = Static<typeof ConnectionId>;
/** Connections only older cards name (KrewBot's own Google and Outlook sign-ins, before they became Composio apps). */
export const LEGACY_CONNECTION_IDS = ["gmail", "google_calendar", "google_drive", "outlook"] as const;

/**
 * What offer_setup can offer (decisions of 2026-11-08). `connection` connects one or more built-in
 * connections (`connections`) on a card that shows only those services (2026-11-13).
 */
export const SETUP_KINDS = ["connection", "iphone", "mac", "tailscale", "model", "web_search", "passcode"] as const;
/** Kinds only older cards carry (before `connection`): Google is Gmail and Google Calendar, Microsoft is Outlook, mail is IMAP. */
export const LEGACY_SETUP_KINDS = ["google", "microsoft", "mail"] as const;
/** Which mail service an `imap` card connects: the card shows only that one's sign-in. */
export const MAIL_PROVIDERS = ["icloud", "yahoo", "other"] as const;
export type MailProvider = (typeof MAIL_PROVIDERS)[number];
export const SetupKind = Type.Union([...SETUP_KINDS, ...LEGACY_SETUP_KINDS].map((k) => Type.Literal(k)));
export type SetupKind = (typeof SETUP_KINDS)[number] | (typeof LEGACY_SETUP_KINDS)[number];

/** A profile of the user's Chrome on the server's machine (browser_profile card). */
export const ChromeProfile = Type.Object({
  dir: Type.String({ description: 'Its folder in Chrome\'s data, e.g. "Profile 19"' }),
  name: Type.String(),
  email: Type.Optional(Type.String({ description: "The Google account it's signed in to" })),
});
export type ChromeProfile = Static<typeof ChromeProfile>;

/** A profile of one of the user's browsers on their Mac, signed in to a site (site_login card). */
export const SiteLoginProfile = Type.Object({
  browser: Type.Union([Type.Literal("chrome"), Type.Literal("arc"), Type.Literal("brave"), Type.Literal("edge")]),
  dir: Type.String({ description: 'Its folder in the browser\'s data, e.g. "Profile 4"' }),
  name: Type.String(),
  email: Type.Optional(Type.String({ description: "The Google account it's signed in to" })),
});
export type SiteLoginProfile = Static<typeof SiteLoginProfile>;

/**
 * What a mac_access card asks for (design §13, decisions of 2026-11-15): messages (Full Disk Access, then
 * Messages turned on); a macOS permission a Mac tool needs, by its id in the Privacy & Security list; or
 * login-item (Start at login, offered once after the user's 15th message); this-mac (the asker's Mac hasn't let
 * this assistant use it: its "Let <name> use this Mac" switch, security #27).
 */
export const MAC_ACCESS_KINDS = [
  "full-disk-access",
  "messages",
  "automation-notes",
  "automation-messages",
  "automation-finder",
  "automation-chrome",
  "screen-recording",
  "contacts",
  "calendars",
  "reminders",
  "login-item",
  "this-mac",
] as const;
export const MacAccessKind = Type.Union(MAC_ACCESS_KINDS.map((k) => Type.Literal(k)));
export type MacAccessKind = Static<typeof MacAccessKind>;

export const MacPermissionState = Type.Union(
  [Type.Literal("on"), Type.Literal("off"), Type.Literal("not-asked"), Type.Literal("asks"), Type.Literal("unknown")],
  {
    description:
      "on: granted; off: not granted (turned off, or macOS doesn't say whether it was asked); not-asked: macOS hasn't asked yet; asks: macOS asks each time; unknown: can't be read without asking",
  },
);
export type MacPermissionState = Static<typeof MacPermissionState>;

/** What an answer about training can cover. Texts: those looked through for promises. */
export const TrainingCover = Type.Union([
  Type.Literal("mail"),
  Type.Literal("calendar"),
  Type.Literal("messages"),
  Type.Literal("drive"),
  Type.Literal("texts"),
]);

/** For the switch in Settings: the provider in use, if it may train on what it gets. Nothing in it: there's nothing to switch. */
export const TrainingState = Type.Object({
  provider: Type.Optional(Type.String()),
  covers: Type.Optional(Type.Array(TrainingCover, { description: "What the switch is about: what's connected" })),
  title: Type.Optional(Type.String({ description: "The switch's label, shown as is" })),
  allowed: Type.Optional(Type.Boolean({ description: "All of it may go there" })),
  text: Type.Optional(Type.String({ description: "What it gets and may do with it, as on the card, shown as is" })),
});
export type TrainingState = Static<typeof TrainingState>;

export const CardPart = Type.Object({
  type: Type.Literal("card"),
  card: Type.Union([
    Type.Literal("tailscale_signin"),
    Type.Literal("skill_created"),
    Type.Literal("vault_request"),
    Type.Literal("connector_request"),
    Type.Literal("browser"),
    Type.Literal("browser_login"),
    Type.Literal("mac_access"),
    Type.Literal("cookie_import"),
    Type.Literal("browser_profile"),
    Type.Literal("site_login"),
    Type.Literal("browser_access"),
    Type.Literal("setup"),
    Type.Literal("settings_changed"),
    Type.Literal("secret_request"),
    Type.Literal("notice"),
    Type.Literal("stuck"),
    Type.Literal("bug_report"),
    // The model's provider may train on what it gets: may it have the owner's texts (training.answer)? Asked once.
    Type.Literal("training"),
    // OpenCode's free models refused a turn (Zen's free usage limit). The reply says they're busy; the card
    // offers Sign in with Claude / Sign in with ChatGPT (settings.signIn.*). It carries nothing else.
    Type.Literal("free_limit"),
    // The model provider refused for a limit (a plan's usage limit, no credit, a rate limit),
    // on any engine and provider. `limit` says who and until when; the card offers the other sign-ins.
    Type.Literal("model_limit"),
    // Security review 2026-12-03 #21: the agent created or changed a scheduled task; the card shows it whole
    // (title, when it runs, its full instructions) with Delete (schedules.delete).
    Type.Literal("schedule_changed"),
    // The user started the main chat fresh (chats.startFresh): a divider, "Started fresh" and the message's date.
    // The assistant doesn't see what came before it; the messages stay.
    Type.Literal("started_fresh"),
    // What a reply made: the Spaces it created or changed and the documents and images it saved in the workspace,
    // each a card that opens it (as Muse shows what it makes, 2026-12-07). `made` lists them.
    Type.Literal("made"),
  ]),
  skill: Type.Optional(Type.String({ description: "skill_created: the new skill's folder name" })),
  skillRevision: Type.Optional(Type.String({ description: "skill_created: identifies the folder and its files when created" })),
  made: Type.Optional(
    Type.Array(
      Type.Object({
        kind: Type.Union([Type.Literal("space"), Type.Literal("file")]),
        title: Type.String({ description: "The Space's title, or the file's name" }),
        space: Type.Optional(Type.String({ description: "space: its name (spaces.get)" })),
        libraryId: Type.Optional(Type.String({ description: "file: its Library item id (ws:<path>)" })),
        mime: Type.Optional(Type.String({ description: "file: its type" })),
        created: Type.Boolean({ description: "New in this reply (false: changed)" }),
      }),
      { maxItems: 8, description: "made: what the reply made, Spaces first" },
    ),
  ),
  schedule: Type.Optional(
    Type.Object(
      {
        id: Id,
        title: Type.String(),
        prompt: Type.String({ description: "The task's full instructions, as they'll run" }),
        repeats: Type.Boolean(),
        runs: Type.Array(Type.Integer(), { maxItems: 3, description: "Its next run times (ms), soonest first" }),
        timeZone: Type.String(),
        change: Type.Union([Type.Literal("created"), Type.Literal("changed")]),
      },
      {
        description: "schedule_changed: the task as the agent left it (the Delete button's state is the schedule's own: gone when deleted)",
      },
    ),
  ),
  limit: Type.Optional(
    Type.Object(
      {
        provider: Type.String({ description: 'Settings → Model\'s name for it, e.g. "ChatGPT plan"' }),
        kind: Type.Union([Type.Literal("usage"), Type.Literal("credit"), Type.Literal("rate")], {
          description: "usage: a plan's usage limit; credit: an API account out of credit; rate: too many requests",
        }),
        resetsAt: Type.Optional(Type.Number({ description: "When the provider says it lifts (ms since the epoch)" })),
        overdue: Type.Optional(
          Type.Boolean({
            description:
              "free_limit: no time is known; they may not be back until tomorrow or later (always set: the free models' retry-after isn't a reset time)",
          }),
        ),
      },
      { description: "model_limit: who refused and until when; free_limit: no time, only overdue" },
    ),
  ),
  undone: Type.Optional(Type.Boolean({ description: "skill_created: the user pressed Undo and the skill was removed" })),
  vault: Type.Optional(
    Type.Object(
      { name: Type.String(), kind: VaultKind, site: Type.Optional(Type.String()), reason: Type.Optional(Type.String()) },
      { description: "vault_request: the entry the agent asks the user to add (the card has the value fields)" },
    ),
  ),
  connector: Type.Optional(
    Type.Object(
      {
        name: Type.String(),
        url: Type.String(),
        reason: Type.Optional(Type.String()),
        logo: Type.Optional(Type.String({ description: "A bundled logo: the asset logo-<logo> in the apps" })),
        logoKey: Type.Optional(Type.String({ description: "A logo the server keeps (an app through Composio): apps.logo" })),
        action: Type.Optional(
          Type.Union(
            [
              Type.Literal("add"),
              Type.Literal("signin"),
              Type.Literal("reconnect"),
              Type.Literal("enable"),
              Type.Literal("composio"),
              Type.Literal("unavailable"),
              Type.Literal("addAccount"),
            ],
            {
              description:
                "add (absent): add it; signin: added, finish signing in (connectorId); reconnect: sign in again (connectorId); enable: turn it on (connectorId); composio: sign in to Composio first (apps.setUpComposio), then the server looks the app up; unavailable: Composio doesn't have it (done); addAccount: add another account of a connected app (connectors.addAccount with connectorId)",
            },
          ),
        ),
        connectorId: Type.Optional(Type.String({ description: "signin, reconnect, enable, addAccount: the connector" })),
        accountId: Type.Optional(Type.String({ description: "addAccount, once started: the new account, done when it works" })),
      },
      { description: "connector_request: the app the agent asks the user to add, sign in to again or turn on" },
    ),
  ),
  browser: Type.Optional(
    Type.Object(
      {
        id: Type.String(),
        reason: Type.String(),
        signup: Type.Optional(
          Type.String({ description: "A sign-up form on this site: once handed back, offer adding the login to the vault" }),
        ),
        botCheck: Type.Optional(
          Type.Boolean({ description: "A bot check to solve: each app says where (the Mac's Chrome window, the iPhone's live view)" }),
        ),
      },
      { description: "browser: the agent needs the user in this browser" },
    ),
  ),
  login: Type.Optional(
    Type.Object(
      {
        browserId: Type.String(),
        site: Type.String(),
        saved: Type.Optional(Type.String({ description: "A vault login for this site" })),
        newPassword: Type.Optional(
          Type.Boolean({ description: "The form sets a new password (a reset or change): the user types it once" }),
        ),
        current: Type.Optional(Type.Boolean({ description: "newPassword: the form also asks for the current password" })),
        rejected: Type.Optional(Type.String({ description: "newPassword: what the site said when it last refused the new password" })),
      },
      { description: "browser_login: the user logs in, or sets a new password; the server fills the page" },
    ),
  ),
  access: Type.Optional(
    Type.Object(
      {
        kind: MacAccessKind,
        reason: Type.String(),
        /** The permission's state when the server last asked the Mac (not for messages). */
        state: Type.Optional(MacPermissionState),
      },
      {
        description:
          "mac_access: before macOS would prompt mid-task, the user is asked here (Allow / Open Mac Settings / Don't allow / Check again; on the iPhone, Remind me on my Mac); the task waits and resumes once it's on",
      },
    ),
  ),
  setup: Type.Optional(
    Type.Object(
      {
        what: SetupKind,
        reason: Type.String(),
        connections: Type.Optional(
          Type.Array(Type.Union([...CONNECTION_IDS, ...LEGACY_CONNECTION_IDS].map((c) => Type.Literal(c))), {
            minItems: 1,
            description: "connection: what it connects (gmail, google_calendar, google_drive, outlook: older cards only)",
          }),
        ),
        provider: Type.Optional(
          Type.Union(
            MAIL_PROVIDERS.map((p) => Type.Literal(p)),
            { description: "connection to imap: the mail service, so the card shows only its sign-in" },
          ),
        ),
      },
      {
        description:
          "setup: the agent offers a piece of setup; tapping it opens that flow on this device; its state comes from the server's info",
      },
    ),
  ),
  cookies: Type.Optional(
    Type.Object(
      {
        browser: CookieBrowser,
        site: Type.Optional(Type.String({ description: "Absent: all sites" })),
        reason: Type.String(),
        imported: Type.Optional(Type.Integer({ description: "Set when done: how many were imported" })),
      },
      { description: "cookie_import: the agent asks to import cookies from the user's own browser" },
    ),
  ),
  siteLogin: Type.Optional(
    Type.Object(
      {
        site: Type.String({ description: "The site KrewBot's browser is about to open, e.g. amazon.com" }),
        profiles: Type.Optional(
          Type.Array(SiteLoginProfile, {
            maxItems: 50,
            description:
              "The user's profiles signed in to the site, most recently used first: one proposes it, more ask which. Absent: the card asks whether KrewBot may check which profiles are signed in to sites (once)",
          }),
        ),
        borrow: Type.Optional(
          Type.Boolean({
            description:
              "The one-time question which of the user's profiles KrewBot may borrow a bot-protected site's cookies from, for every site (profiles: all of them, those with this site's cookies first)",
          }),
        ),
        borrowed: Type.Optional(
          Type.Array(Type.String(), { maxItems: 50, description: "Set when done, borrow: the ticked profiles' names" }),
        ),
        allowed: Type.Optional(Type.Boolean({ description: "Set when done, the question about checking: the user said yes" })),
        chosen: Type.Optional(Type.String({ description: "Set when done: the profile's name" })),
        always: Type.Optional(Type.Boolean({ description: "Set when done: Always allow (this site from this profile)" })),
        imported: Type.Optional(Type.Integer({ description: "Set when done: how many cookies came over" })),
      },
      {
        description: "site_login: when a login is needed, offer an existing sign-in (Allow, Always allow, or Not now)",
      },
    ),
  ),
  chrome: Type.Optional(
    Type.Object(
      {
        problem: Type.Union([
          Type.Literal("setup"),
          Type.Literal("not-installed"),
          Type.Literal("blocked-by-macos"),
          Type.Literal("debugging-off"),
          Type.Literal("not-allowed"),
          Type.Literal("profile-closed"),
        ]),
        missing: Type.Optional(
          Type.Array(Type.Union([Type.Literal("debugging"), Type.Literal("accessibility")]), {
            description:
              "setup: what the user's Chrome still needs, kept current while the card is open (debugging: Chrome's remote debugging switch; accessibility: KrewBot may click Chrome's Allow)",
          }),
        ),
        /** Set when done: what happened. */
        outcome: Type.Optional(
          Type.Union([Type.Literal("retry"), Type.Literal("use-own"), Type.Literal("ready"), Type.Literal("dismissed")], {
            description:
              "retry: try again; use-own: KrewBot's own browser instead; ready: set up, the task carries on; dismissed: the user moved on",
          }),
        ),
      },
      {
        description:
          "browser_access: the user's own Chrome isn't set up (setup: everything missing, asked together) or can't be used right now; the card says how to fix it",
      },
    ),
  ),
  profile: Type.Optional(
    Type.Object(
      {
        profiles: Type.Array(ChromeProfile),
        use: Type.Optional(
          Type.Boolean({
            description: 'your-chrome: pick the open profile to work in (no copy, no "fresh"); otherwise: import one or start fresh',
          }),
        ),
        pick: Type.Optional(
          Type.Boolean({
            description:
              "your-chrome: tick the profiles KrewBot may use; each site opens in the ticked one signed in to it (read from their cookie lists)",
          }),
        ),
        chosen: Type.Optional(
          Type.String({ description: 'Set when done: the profile\'s name, or "fresh"; with pick: the ticked names, or "none"' }),
        ),
      },
      { description: "browser_profile: before the first browser, import a Chrome profile or start fresh" },
    ),
  ),
  settings: Type.Optional(
    Type.Object(
      {
        changes: Type.Array(
          Type.Object({
            key: Type.String({ description: "Dotted path, e.g. checkIn.startHour" }),
            from: Type.Unknown(),
            to: Type.Unknown(),
          }),
        ),
        previous: Type.Unknown({ description: "The sections as they were (for Undo)" }),
        undoable: Type.Boolean({ description: "false for critical changes (those were approved with the passcode)" }),
      },
      { description: "settings_changed: the agent changed settings" },
    ),
  ),
  secret: Type.Optional(
    Type.Object(
      {
        kind: Type.Union([Type.Literal("model-token"), Type.Literal("tavily-key"), Type.Literal("mail-password")]),
        reason: Type.String(),
        provider: Type.Optional(ProviderId),
        model: Type.Optional(Type.String()),
        email: Type.Optional(Type.String()),
        preset: Type.Optional(Type.Union([Type.Literal("icloud"), Type.Literal("yahoo")])),
        servers: Type.Optional(
          Type.Object({
            imap: Type.Object({ host: Type.String(), port: Type.Integer(), secure: Type.Boolean() }),
            smtp: Type.Object({ host: Type.String(), port: Type.Integer(), secure: Type.Boolean() }),
            caldav: Type.Optional(Type.String()),
          }),
        ),
        previousServers: Type.Optional(
          Type.Object(
            {
              imap: Type.Object({ host: Type.String(), port: Type.Integer(), secure: Type.Boolean() }),
              smtp: Type.Object({ host: Type.String(), port: Type.Integer(), secure: Type.Boolean() }),
              caldav: Type.Optional(Type.String()),
            },
            { description: "mail-password: the account's servers now, when the card would change them (secrets.submit confirmServers)" },
          ),
        ),
        critical: Type.Boolean({ description: "Submitting needs the passcode" }),
        error: Type.Optional(Type.String({ description: "The last try failed (e.g. the provider refused the token)" })),
      },
      { description: "secret_request: a field for a secret the agent never sees" },
    ),
  ),
  notice: Type.Optional(
    Type.Object(
      {
        text: Type.String(),
        level: Type.Union([Type.Literal("info"), Type.Literal("warning")]),
        action: Type.Optional(
          Type.Union([
            Type.Object(
              { kind: Type.Literal("removeDevice"), deviceId: Id },
              { description: "removeDevice: a Remove button for a device just added (devices.remove, with the passcode)" },
            ),
            Type.Object(
              { kind: Type.Literal("keepAwake") },
              { description: "keepAwake: Keep it awake / Not now, on a Mac, while power.keepAwake is off (settings.setPower)" },
            ),
            Type.Object(
              { kind: Type.Literal("showSoul") },
              { description: "showSoul: a button that opens SOUL.md, which the assistant changed (its sheet has Undo)" },
            ),
          ]),
        ),
      },
      {
        description: "notice: a security notice (wrong passcode, a critical change from the host, a new device), or a reminder that fired",
      },
    ),
  ),
  stuck: Type.Optional(
    Type.Object(
      { on: Type.String({ description: 'What it was stuck on: the running tool calls ("Bash: npm install"), or waiting for the model' }) },
      {
        description:
          "stuck: a hosted assistant stopped a task that showed no sign of life for 30 minutes; Retry (cards.retry) has the agent try again",
      },
    ),
  ),
  bugReport: Type.Optional(
    Type.Object(
      {
        problem: Type.String({ description: "The agent's short name for the problem (one report per name)" }),
        summary: Type.String({ description: "What went wrong, in the agent's words, as sent" }),
        reference: Type.Optional(Type.String({ description: "Once sent: the report's reference (R-…), to quote to the team" })),
      },
      {
        description:
          "bug_report: the user agreed to send a bug report to the KrewBot team; Send (bugReport.send, with an optional note) or Not now (cards.decline)",
      },
    ),
  ),
  training: Type.Optional(
    Type.Object(
      {
        provider: Type.String({ description: "The provider the answer counts for" }),
        covers: Type.Array(TrainingCover, { description: "What the answer is about" }),
        title: Type.String(),
        text: Type.String({ description: "What it gets and may do with it, shown as is" }),
      },
      {
        description:
          "training: whether this may go to a provider that may train on it; Allow or Keep off (training.answer). Until then none does. Done and declined: kept off; done and skipped: no longer needed",
      },
    ),
  ),
  done: Type.Optional(
    Type.Boolean({
      description:
        "training (answered) / bug_report (sent or not now) / vault_request / connector_request / browser_login / mac_access / cookie_import / browser_profile / secret_request / stuck (retried): finished; browser: the user handed the browser back",
    }),
  ),
  declined: Type.Optional(Type.Boolean({ description: 'With done: the user said "Not now" (cards.decline)' })),
  skipped: Type.Optional(Type.Boolean({ description: "With done: closed unused, the user sent a new message instead" })),
});

export const Part = Type.Union([TextPart, AttachmentPart, ToolPart, CardPart]);
export type Part = Static<typeof Part>;
export type TextPart = Static<typeof TextPart>;
export type ToolPart = Static<typeof ToolPart>;
export type AttachmentPart = Static<typeof AttachmentPart>;

/** "See what's sent" on a bug report card: the parts of the report that the card doesn't already show. */
export const BugReportContents = Type.Object({
  messages: Type.Array(Type.Object({ author: Type.String(), at: Type.String({ description: "ISO 8601" }), text: Type.String() }), {
    description: "The chat's last messages before the card, oldest first, masked; the oldest may be left out to fit",
  }),
  log: Type.Array(Type.String(), { description: "KrewBot's warnings and errors from the last hour, masked" }),
});
export type BugReportContents = Static<typeof BugReportContents>;

export const MessageStatus = Type.Union([Type.Literal("streaming"), Type.Literal("complete"), Type.Literal("error")]);

export const Message = Type.Object({
  id: Id,
  chatId: Id,
  author: Author,
  createdAt: Type.Integer({ description: "Unix ms" }),
  status: MessageStatus,
  parts: Type.Array(Part),
  error: Type.Optional(Type.String()),
  clientMsgId: Type.Optional(
    Type.String({ description: "A user message: the id its app sent it with (messages.send), so the app's outbox knows it's delivered" }),
  ),
  /** A user message sent by an idea's Let's do it (ideas.start): the apps quote the idea above it. */
  ideaId: Type.Optional(Id),
});
export type Message = Static<typeof Message>;

export const Chat = Type.Object({
  id: Id,
  kind: Type.Union([Type.Literal("main"), Type.Literal("side")]),
  title: Type.String(),
  createdAt: Type.Integer(),
  lastActivityAt: Type.Integer(),
  archived: Type.Boolean(),
  unreadCount: Type.Integer(),
  busy: Type.Boolean(),
  modelWait: Type.Optional(
    Type.Union([Type.Literal("queued"), Type.Literal("recovering"), Type.Literal("prefill"), Type.Literal("summarizing")]),
  ),
  preview: Type.Optional(Type.String({ description: "The last message's text, one line, for chat lists" })),
});
export type Chat = Static<typeof Chat>;

/**
 * A worker: a background agent a chat's agent started, or a scheduled task's run. Its transcript
 * is its own chat's messages (messages.list with its id), shown read-only; it's never in chat lists or search.
 */
export const Worker = Type.Object({
  // Reference the existing control. No browser data or transcript in the worker list.
  question: Type.Optional(
    Type.Object({
      id: Id,
      kind: Type.Union([Type.Literal("card"), Type.Literal("approval"), Type.Literal("page")]),
      expiresAt: Type.Integer(),
    }),
  ),
  id: Id,
  title: Type.String(),
  chatId: Id,
  scheduleId: Type.Optional(Id),
  state: Type.Union([
    Type.Literal("waiting", { description: "Waiting for a free slot: it starts by itself" }),
    Type.Literal("running"),
    Type.Literal("done"),
    Type.Literal("stopped"),
    Type.Literal("failed"),
  ]),
  startedAt: Type.Integer({ description: "Unix ms" }),
  endedAt: Type.Optional(Type.Integer({ description: "Unix ms" })),
  waitingFor: Type.Optional(Type.Literal("browser", { description: "Running, but waiting for a free browser" })),
  doing: Type.Optional(
    Type.String({ description: 'Running: its latest step in words ("Entering Stockholm as the destination"), as its card says' }),
  ),
  result: Type.Optional(Type.String({ description: "A scheduled run's result once it ended (its `Result:` line, stopped, failed)" })),
  dueAt: Type.Optional(Type.Integer({ description: "A scheduled run that came late: when it was due (Unix ms)" })),
  missed: Type.Optional(Type.Integer({ description: "How many more of its times had passed by then, without a run" })),
});
export type Worker = Static<typeof Worker>;

export const ApprovalStatus = Type.Union([
  Type.Literal("pending"),
  Type.Literal("approved"),
  Type.Literal("rejected"),
  Type.Literal("expired"),
  Type.Literal("used"),
]);
export type ApprovalStatus = Static<typeof ApprovalStatus>;

export const Approval = Type.Object({
  id: Type.Integer({ description: "The #N shown to the user and the agent" }),
  chatId: Id,
  parentChatId: Type.Optional(Id),
  tool: Type.String(),
  action: Type.String({ description: "The exact action, as shown on the card" }),
  status: ApprovalStatus,
  createdAt: Type.Integer(),
  expiresAt: Type.Integer(),
  decidedAt: Type.Optional(Type.Integer()),
  critical: Type.Optional(
    Type.Boolean({
      description: "Ask-only (decisions of 2026-11-15): one tap from any device, no Always. The passcode isn't asked any more",
    }),
  ),
  kind: Type.Optional(Type.String({ description: "The kind of action (e.g. push-code), for Always and Settings" })),
  scope: Type.Optional(Type.String({ description: "What Always would cover: a folder, a host, an account… Empty: the whole kind" })),
  kindLabel: Type.Optional(Type.String({ description: "The kind and scope in words: “Delete folders in ~/Downloads”" })),
  offersAlways: Type.Optional(
    Type.Boolean({ description: "The card offers Always allow (approvals.decide always): this kind and scope stop asking" }),
  ),
  alwaysWarning: Type.Optional(
    Type.String({ description: "Always is offered but not recommended: why (sending mail or messages in the user's name)" }),
  ),
  alwaysLabel: Type.Optional(
    Type.String({ description: "The Always button's own words, when “Always allow” would undersell what it covers" }),
  ),
  says: Type.Optional(
    Type.String({
      description: "The assistant's own words on what a button without a label does (Buy cards): shown apart from the action, as its words",
    }),
  ),
  offersDetails: Type.Optional(
    Type.Array(Type.String(), {
      description: "The user's details this form sends: the card offers to let them go to any site (approvals.decide details)",
    }),
  ),
  offersFullAccess: Type.Optional(
    Type.Boolean({ description: "The card can approve it by turning full access on (approvals.decide fullAccess), not just once" }),
  ),
  expiredReason: Type.Optional(
    Type.String({ description: "Why it expired before its time, e.g. its browser page closed. Absent: it timed out" }),
  ),
  offersRetry: Type.Optional(
    Type.Boolean({
      description: "Expired because its page closed: the card offers Try again (approvals.retry), which asks the agent to redo that step",
    }),
  ),
  draft: Type.Optional(
    Type.String({
      description:
        "An editable card: the text approving sends (a drafted answer to a friend). The device may change it: approvals.decide's text",
    }),
  ),
});
export type Approval = Static<typeof Approval>;

/** A kind the user set to Always (decisions of 2026-11-15): listed in Settings → Privacy & Security with "Back to Ask". */
export const AlwaysChoice = Type.Object({
  kind: Type.String(),
  scope: Type.String({ description: "Empty: the whole kind" }),
  label: Type.String({ description: "In words: “Delete folders in ~/Downloads”" }),
  createdAt: Type.Integer(),
});
export type AlwaysChoice = Static<typeof AlwaysChoice>;

export const ScheduleWhen = Type.Union([
  Type.Object({ at: Type.String({ description: "One time, local date-time like 2026-11-08T09:30" }) }),
  Type.Object({
    cron: Type.String({ description: "Recurring, 5-field cron in the schedule's time zone" }),
    skip: Type.Optional(
      Type.Array(Type.String(), {
        maxItems: 100,
        description: "Local dates it doesn't run on: a day (2026-12-24) or an inclusive range (2026-12-21/2027-01-03)",
      }),
    ),
  }),
]);
export type ScheduleWhen = Static<typeof ScheduleWhen>;

export const Schedule = Type.Object({
  id: Id,
  kind: Type.Union([Type.Literal("reminder"), Type.Literal("task")], {
    description: "Reminders notify (clients schedule that locally) and are posted in their chat; tasks run a prompt in their chat",
  }),
  title: Type.String(),
  prompt: Type.Optional(Type.String()),
  chatId: Id,
  timeZone: Type.String(),
  when: ScheduleWhen,
  paused: Type.Boolean(),
  nextRunAt: Type.Optional(Type.Integer()),
  lastRunAt: Type.Optional(Type.Integer()),
  lastResult: Type.Optional(Type.String({ description: "A task's last run in a few words (“no change”, “couldn't sign in”)" })),
  failures: Type.Optional(Type.Integer({ description: "A task's last runs that failed in a row, from the second on" })),
  upcoming: Type.Array(Type.Integer(), { description: "Next fire times, for scheduling local notifications" }),
  createdAt: Type.Integer(),
  agentChange: Type.Optional(
    Type.Union([Type.Literal("created"), Type.Literal("changed")], {
      description:
        "The agent created or changed this task since the user last opened it in Schedules (highlighted there; schedules.markSeen)",
    }),
  ),
});
export type Schedule = Static<typeof Schedule>;

/** A Space (design §16): a self-contained page the agent built, in ~/KrewBot/spaces/<name>/. */
export const Space = Type.Object({
  name: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,47}$" }),
  title: Type.String(),
  pinned: Type.Boolean(),
  /** The page or its saved state last changed. */
  updatedAt: Type.Integer(),
  /** The page itself last changed (clients reload the page when this moves). */
  pageUpdatedAt: Type.Integer(),
  size: Type.Integer({ minimum: 0 }),
});
export type Space = Static<typeof Space>;

/**
 * What one friend's assistant may learn (docs/localmuse/friends.md), as settings.json keeps it. The sources
 * are the hard limit: the session that answers that friend sees nothing else; `rules` narrow it further.
 */
export const FriendSharing = Type.Object(
  {
    mode: Type.Optional(
      Type.Union([Type.Literal("on-request"), Type.Literal("also-proactive")], {
        description: "on-request: contact this friend only when you ask (default); also-proactive: also during check-ins",
      }),
    ),
    calendar: Type.Optional(
      Type.Union([Type.Literal("off"), Type.Literal("free-busy"), Type.Literal("details")], { description: "Default off" }),
    ),
    spaces: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 48 }), { maxItems: 100, description: "Spaces, by name" })),
    note: Type.Optional(Type.String({ maxLength: 4000, description: "What your assistant may tell this friend, in your words" })),
    rules: Type.Optional(Type.String({ maxLength: 4000, description: "Plain-language limits within what's shared" })),
    label: Type.Optional(
      Type.String({
        maxLength: 80,
        description: "Who this entry is for (informational: the friend's name in Friends), for reading the file",
      }),
    ),
  },
  { additionalProperties: false },
);
export type FriendSharing = Static<typeof FriendSharing>;

export const FriendStatus = Type.Union([Type.Literal("invited"), Type.Literal("friends"), Type.Literal("removed")]);
export type FriendStatus = Static<typeof FriendStatus>;

/**
 * Another person's assistant (friends.md). `invited`: you opened their invite and their assistant hasn't been
 * reached yet (it's retried); `friends`: either side may ask. Removed friends aren't listed.
 */
export const Friend = Type.Object({
  id: Type.String(),
  name: Type.String({ description: "Your label for them (the invite's label, or what you renamed them to)" }),
  theirName: Type.String({ description: "The name their side gave (shown small, under the label)" }),
  status: FriendStatus,
  sharing: FriendSharing,
  createdAt: Type.Integer(),
  updatedAt: Type.Integer(),
  /**
   * A quiet line on the friend's row (friends.md, 2026-11-25): the last message either way, and the last 7 days'
   * questions from their assistant and side chats you started. Absent: nothing said yet (older servers too).
   */
  activity: Type.Optional(
    Type.Object({
      lastAt: Type.Integer({ description: "Unix ms of the last message, either way" }),
      askedYou: Type.Integer({ minimum: 0, description: "Questions from their assistant, last 7 days" }),
      youAsked: Type.Integer({ minimum: 0, description: "Side chats you started with them, last 7 days" }),
    }),
  ),
});
export type Friend = Static<typeof Friend>;

export const FriendMessageKind = Type.Union([Type.Literal("ask"), Type.Literal("reply"), Type.Literal("waiting"), Type.Literal("end")]);
export type FriendMessageKind = Static<typeof FriendMessageKind>;

/** One message between your assistant and a friend's, for the friend's log page. */
export const FriendMessage = Type.Object({
  id: Type.String(),
  friendId: Type.String(),
  conversationId: Type.Optional(Type.String()),
  /** in: from their assistant; out: from yours. */
  direction: Type.Union([Type.Literal("in"), Type.Literal("out")]),
  kind: FriendMessageKind,
  text: Type.String(),
  createdAt: Type.Integer(),
  /** out: their assistant has it (false: waiting to be delivered). */
  delivered: Type.Boolean(),
});
export type FriendMessage = Static<typeof FriendMessage>;

/**
 * One exchange with a friend's assistant. `out`: a side chat, started when you asked (its messages are the
 * side chat); `in`: their assistant asking yours.
 */
export const FriendConversation = Type.Object({
  id: Type.String(),
  friendId: Type.String(),
  direction: Type.Union([Type.Literal("in"), Type.Literal("out")]),
  state: Type.Union([Type.Literal("open"), Type.Literal("waiting"), Type.Literal("done")]),
  turns: Type.Integer(),
  request: Type.Optional(Type.String({ description: "out: what you asked your assistant to find out" })),
  result: Type.Optional(Type.String({ description: "out: what it relayed back to your chat when it ended" })),
  createdAt: Type.Integer(),
  updatedAt: Type.Integer(),
});
export type FriendConversation = Static<typeof FriendConversation>;

/** Something a mail says happened on one of the person's accounts. */
export const AccountNotice = Type.Object({
  id: Id,
  what: Type.Union([
    Type.Literal("password"),
    Type.Literal("recovery"),
    Type.Literal("suspicious"),
    Type.Literal("device"),
    Type.Literal("passkey"),
    Type.Literal("code"),
    Type.Literal("app"),
  ]),
  label: Type.String({ description: 'What happened, to show: "New passkey"' }),
  service: Type.Optional(Type.String({ description: "The account's service; absent when the sender doesn't have that name" })),
  sender: Type.Optional(
    Type.String({ description: "The mail's From address, shown as text, never as a link; absent: it couldn't be checked" }),
  ),
  at: Type.Integer({ description: "When the mail came" }),
  answer: Type.Optional(Type.Union([Type.Literal("mine"), Type.Literal("not_mine")])),
});
export type AccountNotice = Static<typeof AccountNotice>;

export const TrackingItem = Type.Object({
  id: Id,
  title: Type.String(),
  status: Type.String({ description: "One-line status" }),
  state: Type.Union([Type.Literal("open"), Type.Literal("done"), Type.Literal("dismissed")]),
  urgent: Type.Boolean(),
  dueDate: Type.Optional(Type.String({ description: "Local date, YYYY-MM-DD" })),
  snoozedUntil: Type.Optional(Type.Integer()),
  sourceRef: Type.Optional(Type.String({ description: "gmail:<thread>, cal:<event> or web:<url>" })),
  sourceUrl: Type.Optional(Type.String()),
  sourceLabel: Type.Optional(Type.String()),
  wikiPage: Type.Optional(Type.String()),
  chatId: Id,
  createdAt: Type.Integer(),
  updatedAt: Type.Integer(),
  closedAt: Type.Optional(Type.Integer()),
  kind: Type.Optional(
    Type.Literal("notices", {
      description:
        'The one question about account notices, "Were these you?": first on the list, without its date (always today\'s, for older apps). Done: all were theirs',
    }),
  ),
  notices: Type.Optional(Type.Array(AccountNotice, { description: "With kind notices, newest first" })),
  addedBy: Type.Optional(Type.Union([Type.Literal("person"), Type.Literal("assistant")])),
});
export type TrackingItem = Static<typeof TrackingItem>;

/** Something the person promised somebody, or was promised, with a day (promises/promises.ts). The owner's only. */
export const NotedPromise = Type.Object({
  id: Id,
  by: Type.Union([Type.Literal("person"), Type.Literal("other")], { description: "Who promised" }),
  who: Type.String({ description: "The other one's name, or address" }),
  what: Type.String({ description: 'A few words, e.g. "Send the quote"' }),
  day: Type.String({ description: "By when, YYYY-MM-DD" }),
  now: Type.Boolean({ description: "Belongs in Now: the person's own, from the day before until two days after" }),
  quote: Type.String({ description: "The sentence it comes from, word for word" }),
  writtenAt: Type.Integer(),
  from: Type.Union([Type.Literal("mail"), Type.Literal("text"), Type.Literal("chat")], {
    description: "chat: the person told the assistant",
  }),
  sourceUrl: Type.Optional(Type.String({ description: "Opens the mail, where it has a link" })),
  state: Type.Union([Type.Literal("open"), Type.Literal("done"), Type.Literal("removed")]),
  keptQuote: Type.Optional(Type.String({ description: "Closed by KrewBot: the sentence that settled it" })),
  maybeDone: Type.Optional(Type.Boolean({ description: 'Open, but a later mail may have settled it: "Is this done?"' })),
  closedAt: Type.Optional(Type.Integer()),
});
export type NotedPromise = Static<typeof NotedPromise>;

/** Old open items to ask about in one go; nothing is closed without an answer (`tracking.answerTidy`). */
export const TrackingTidy = Type.Object({
  kind: Type.Union([Type.Literal("first"), Type.Literal("weekly")], {
    description: "weekly: the assistant added them itself. first, offered once: from before it was kept who added what",
  }),
  itemIds: Type.Array(Id),
});
export type TrackingTidy = Static<typeof TrackingTidy>;

/** friend: a check-in's suggestion to ask a friend (friends.md); its sourceUrl is krewbot://friend-ask?f=<id>&m=<message>. */
export const FeedSourceType = Type.Union([
  Type.Literal("gmail"),
  Type.Literal("calendar"),
  Type.Literal("web"),
  Type.Literal("app"),
  Type.Literal("friend"),
]);
export type FeedSourceType = Static<typeof FeedSourceType>;

/** One Feed card (design §11, feed-design.md): something worth knowing, tied to one real source. */
export const FeedPost = Type.Object({
  id: Id,
  title: Type.String(),
  body: Type.String({ description: "1–2 lines of plain text" }),
  sourceType: FeedSourceType,
  sourceRef: Type.String({ description: "gmail:<thread>, cal:<event> or web:<normalized url>" }),
  sourceUrl: Type.Optional(Type.String({ description: "From the source itself, never from the model; tapping the card opens it" })),
  sourceLabel: Type.Optional(Type.String({ description: "Sender, calendar or site" })),
  status: Type.Union([Type.Literal("active"), Type.Literal("hidden"), Type.Literal("tracked")]),
  feedback: Type.Optional(Type.Literal("less")),
  trackingItemId: Type.Optional(Id),
  searchQuery: Type.Optional(Type.String({ description: "Web posts: the search that found the page (disclosed on the card)" })),
  ownerOnly: Type.Optional(Type.Boolean({ description: "About a topic worked out from the owner's chats: guests don't get it" })),
  createdAt: Type.Integer(),
  updatedAt: Type.Integer({ description: 'Later than createdAt → show an "Updated" chip; also when the source was last checked' }),
});
export type FeedPost = Static<typeof FeedPost>;

/** One line of "What I look for" on top of the Feed. */
export const FeedInterest = Type.Object({
  id: Id,
  text: Type.String(),
  own: Type.Boolean({ description: "The person wrote it (or had it written); false: KrewBot worked it out from their chats" }),
});
export type FeedInterest = Static<typeof FeedInterest>;

/** One thing an idea makes or does (ideas.md): shown under "What's included", each with a tick on the preview. */
export const IdeaPart = Type.Object({
  kind: Type.Union([
    Type.Literal("space"),
    Type.Literal("schedule"),
    Type.Literal("todo"),
    Type.Literal("email"),
    Type.Literal("memory"),
    Type.Literal("task"),
  ]),
  title: Type.String({ maxLength: 60 }),
  detail: Type.String({ maxLength: 120, description: "One line about it" }),
});
export type IdeaPart = Static<typeof IdeaPart>;

export const IdeaFeedback = Type.Union([
  Type.Literal("more"),
  Type.Literal("not_relevant"),
  Type.Literal("repetitive"),
  Type.Literal("too_specific"),
  Type.Literal("dislike"),
  Type.Literal("hide"),
]);
export type IdeaFeedback = Static<typeof IdeaFeedback>;

/**
 * Something the assistant offers to build or do for the user (ideas.md): personal ones written
 * by the daily pass, or one of the server's catalog (id catalog:<slug>). Its instructions never leave the server.
 */
export const Idea = Type.Object({
  id: Id,
  kind: Type.Union([Type.Literal("personal"), Type.Literal("catalog")]),
  section: Type.Optional(Type.String({ description: "Catalog ideas: the section they're listed under" })),
  emoji: Type.String(),
  title: Type.String({ maxLength: 100, description: 'First person: "I can…"' }),
  summary: Type.String({ maxLength: 240, description: "The line under the title" }),
  howItWorks: Type.String({ maxLength: 400 }),
  parts: Type.Array(IdeaPart, { minItems: 1, maxItems: 4 }),
  starter: Type.Optional(
    Type.Integer({ minimum: 0, description: "Catalog ideas for the first chat: the apps show the three lowest that are new" }),
  ),
  state: Type.Union([Type.Literal("new"), Type.Literal("started"), Type.Literal("dismissed"), Type.Literal("retired")], {
    description: "started shows a ✓; dismissed and retired ones aren't listed",
  }),
  feedback: Type.Optional(IdeaFeedback),
  feedbackText: Type.Optional(Type.String({ maxLength: 500 })),
  chatId: Type.Optional(Id),
  startedAt: Type.Optional(Type.Integer()),
  expiresAt: Type.Optional(Type.Integer()),
  createdAt: Type.Optional(Type.Integer({ description: "Absent on a catalog idea nobody acted on yet" })),
  updatedAt: Type.Optional(Type.Integer({ description: "Absent on a catalog idea nobody acted on yet" })),
});
export type Idea = Static<typeof Idea>;

/** The memory pages the user sees and edits (design §7): who the assistant is, who the user is, what it knows, and a page per person or topic. */
export const MemoryPageName = Type.Union(
  [
    Type.Literal("soul"),
    Type.Literal("memory"),
    Type.Literal("user"),
    Type.Literal("now"),
    Type.String({ pattern: "^pages/[a-z0-9]+(-[a-z0-9]+)*\\.md$" }),
  ],
  {
    description:
      "soul: SOUL.md, who the assistant is; user: USER.md, who the user is; memory: MEMORY.md, other lasting facts; now: NOW.md, what's going on now (rewritten nightly); pages/<slug>.md: a person, group or topic (memory.list)",
  },
);
export type MemoryPageName = Static<typeof MemoryPageName>;

export const MemoryPageInfo = Type.Object({
  revision: Type.Optional(Type.String()),
  text: Type.String(),
  changedAt: Type.Optional(Type.Integer({ description: "When the page last changed, by anyone" })),
  lastAgentChange: Type.Optional(
    Type.Object(
      {
        at: Type.Integer(),
        summary: Type.String({ description: "One line describing the assistant's latest edit" }),
        revision: Type.Optional(Type.String({ description: "The edit shown on this card" })),
      },
      { description: "The assistant's latest edit, until the user edits or undoes it: the card's Undo" },
    ),
  ),
});
export type MemoryPageInfo = Static<typeof MemoryPageInfo>;

/** A page of People & topics (design §7), best first. */
export const MemoryPageEntry = Type.Object({
  page: Type.String({ description: "pages/<slug>.md, the name memory.get/set/undo take" }),
  title: Type.String({ description: "Its line 1: `<Name>: <summary>. Also: <other names>`, or the slug" }),
});
export type MemoryPageEntry = Static<typeof MemoryPageEntry>;

/** Library → System files (Mac): a file or folder in the assistant's folder (~/KrewBot). */
export const SystemFile = Type.Object({
  name: Type.String(),
  path: Type.String({ description: "Relative to the assistant's folder, `/`-separated: what files.list/get/set take" }),
  folder: Type.Boolean(),
  modifiedAt: Type.Integer(),
  size: Type.Optional(Type.Integer({ description: "A file's size in bytes" })),
  items: Type.Optional(Type.Integer({ description: "How many files and folders a folder holds (hidden ones left out)" })),
});
export type SystemFile = Static<typeof SystemFile>;

export const SystemFileContent = Type.Object({
  revision: Type.Optional(Type.String({ description: "Opaque revision to return on save" })),
  path: Type.String(),
  size: Type.Integer(),
  modifiedAt: Type.Integer({ description: "Passed back to files.set, which refuses a save over a newer change" }),
  text: Type.Optional(Type.String({ description: "Absent: not a text file, or larger than 1 MB" })),
  editable: Type.Boolean({
    description: "False for a file that isn't text, and INDEX.md (rebuilt by code). A memory page is saved as the user's edit (design §7)",
  }),
});
export type SystemFileContent = Static<typeof SystemFileContent>;

export const Account = Type.Object({
  id: Id,
  /** imap: IMAP/SMTP mail, with CalDAV calendars when the provider has them. */
  provider: Type.Literal("imap"),
  email: Type.String(),
  status: Type.Union([Type.Literal("ok"), Type.Literal("needs_reconnect")]),
  connectedAt: Type.Integer(),
  /** The connections this account is in. */
  services: Type.Optional(Type.Array(ConnectionId)),
});
export type Account = Static<typeof Account>;

/** allow: runs on its own; ask: every use waits for the user's approval; deny: the assistant can't. */
export const PermissionValue = Type.Union([Type.Literal("allow"), Type.Literal("ask"), Type.Literal("deny")]);
export type PermissionValue = Static<typeof PermissionValue>;

/** One thing a connection lets the assistant do, and the user's choice for it (enforced by the server). */
export const ConnectionPermission = Type.Object({
  id: Type.String({ description: "e.g. read_email, send, create_files" }),
  title: Type.String({ description: "Shown in the app, e.g. Send emails" }),
  kind: Type.Union([Type.Literal("read"), Type.Literal("write")]),
  value: PermissionValue,
  /** The values the user can pick. */
  choices: Type.Array(PermissionValue),
  note: Type.Optional(Type.String({ description: "One line on what the choice means here" })),
  warning: Type.Optional(Type.String({ description: "Allow is possible but not recommended: why" })),
});
export type ConnectionPermission = Static<typeof ConnectionPermission>;

/** A built-in connection with its accounts and permissions (Settings → Connections). */
export const Connection = Type.Object({
  id: ConnectionId,
  name: Type.String(),
  group: Type.Union([Type.Literal("device"), Type.Literal("productivity")]),
  summary: Type.String(),
  /** Usable on this server (Apple apps need KrewBot on a Mac). */
  available: Type.Boolean(),
  /** In use: an account is in it, or (Apple apps) it isn't turned off. */
  connected: Type.Boolean(),
  /** Accounts are added to it (otherwise it's on or off). */
  usesAccounts: Type.Boolean(),
  accounts: Type.Array(Account),
  permissions: Type.Array(ConnectionPermission),
});
export type Connection = Static<typeof Connection>;

export const Platform = Type.Union([Type.Literal("mac"), Type.Literal("iphone"), Type.Literal("cli")]);
export type Platform = Static<typeof Platform>;

export const Device = Type.Object({
  id: Id,
  name: Type.String(),
  platform: Platform,
  isHost: Type.Boolean(),
  pairedAt: Type.Integer(),
  lastSeenAt: Type.Optional(Type.Integer()),
  connected: Type.Boolean(),
  /** Its relay key is known, so it can reach the assistant through the relay (away from home). */
  relay: Type.Optional(Type.Literal(true)),
  /**
   * The KrewBot account it came in through (the cloud's protocol): its account hash, and how
   * (`account`: signed in with Apple; `invite`: a hosted assistant's invite redeemed signed in with Apple;
   * `code-grant` and `host`: older records, from before hosted-only accounts and invites).
   */
  account: Type.Optional(Type.String({ minLength: 43, maxLength: 43 })),
  joinedVia: Type.Optional(Type.Union([Type.Literal("account"), Type.Literal("invite"), Type.Literal("code-grant"), Type.Literal("host")])),
  /** A device that came in through an account: its key ID there (Remove files the account's signed removal of it). */
  did: Type.Optional(Type.String({ minLength: 43, maxLength: 43 })),
  /**
   * A hosted assistant's device: the owner's or a guest's. None on a self-hosted assistant, where every
   * paired device is equal. A guest uses everything, but can't add or remove devices (it can leave), rename or
   * erase the assistant.
   */
  role: Type.Optional(Type.Union([Type.Literal("owner"), Type.Literal("guest")])),
  /** A guest device's Apple email, as its Apple sign-in shared it; `emailPrivate`: Apple's private relay. */
  email: Type.Optional(Type.String({ maxLength: 320 })),
  emailPrivate: Type.Optional(Type.Literal(true)),
  /** A guest's device (role `guest`), for apps from before guest roles, which hide Add device on it. */
  shared: Type.Optional(Type.Literal(true)),
});
export type Device = Static<typeof Device>;

/**
 * The relay's cap on devices per assistant, by kind (the relay's protocol): Macs, and
 * iPhones or iPads (`mobile`). Only devices that reach the assistant through the relay count.
 */
export const MaxDevices = Type.Object({ mac: Type.Integer({ minimum: 0 }), mobile: Type.Integer({ minimum: 0 }) });
export type MaxDevices = Static<typeof MaxDevices>;

export const Attachment = Type.Object({
  id: Id,
  name: Type.String(),
  mime: Type.String(),
  size: Type.Integer(),
  kind: Type.Union([Type.Literal("image"), Type.Literal("file")]),
  createdAt: Type.Integer(),
});
export type Attachment = Static<typeof Attachment>;

/** Where the model comes from: the Claude subscription (Claude engine) or an API key (OpenCode engine). */

export const ModelStatus = Type.Union([
  Type.Literal("not_configured"),
  Type.Literal("unknown"),
  Type.Literal("ok"),
  Type.Literal("needs_replacing"),
]);
export type ModelStatus = Static<typeof ModelStatus>;

export const TailscaleState = Type.Object({
  state: Type.Union([
    Type.Literal("off"),
    Type.Literal("starting"),
    Type.Literal("needs_login"),
    Type.Literal("running"),
    Type.Literal("error"),
  ]),
  loginUrl: Type.Optional(Type.String()),
  dnsName: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
  via: Type.Optional(
    Type.Union([Type.Literal("system"), Type.Literal("bundled")], {
      description: "system: the Mac's own Tailscale app carries KrewBot (its 100.x address); bundled: KrewBot's own node",
    }),
  ),
  address: Type.Optional(Type.String({ description: "via system: this machine's Tailscale address" })),
  enabled: Type.Optional(
    Type.Boolean({ description: "settings.json tailscale.enabled: whether the built-in node may run (absent: no built-in node here)" }),
  ),
});
export type TailscaleState = Static<typeof TailscaleState>;

/** The background check-in (design §11): every `everyHours` from `startHour` to `endHour`, local time. */
export const CheckInSettings = Type.Object({
  enabled: Type.Boolean(),
  startHour: Type.Integer({ minimum: 0, maximum: 23, description: "First run of the day; that run is the morning pass" }),
  endHour: Type.Integer({ minimum: 1, maximum: 24, description: "No runs start after this hour" }),
  everyHours: Type.Integer({ minimum: 1, maximum: 12 }),
});
export type CheckInSettings = Static<typeof CheckInSettings>;

/** Messages the assistant sends without being asked (settings.json `proactive`); they follow the check-in's switch too. */
export const ProactiveSettings = Type.Object({
  enabled: Type.Boolean(),
  perDay: Type.Integer({ minimum: 1, maximum: 3, description: "At most this many a day" }),
});
export type ProactiveSettings = Static<typeof ProactiveSettings>;

/** The glows the assistant's face can have in the apps (settings.json `appearance.avatarColor`). */
export const AVATAR_COLORS = ["coral", "ocean", "forest", "sunset", "lilac", "mono"] as const;
export const Appearance = Type.Object({
  theme: Type.Union([Type.Literal("system"), Type.Literal("light"), Type.Literal("dark")]),
  avatarColor: Type.Union(AVATAR_COLORS.map((c) => Type.Literal(c))),
});
export type Appearance = Static<typeof Appearance>;

/** PocketTTS voices offered for calls (design §16); michael is the default. */
export const CALL_VOICES = ["michael", "alba", "george", "mary", "vera"] as const;
export const DEFAULT_CALL_VOICE = "michael" as const;
/** The Kokoro voices calls used before PocketTTS: still accepted in settings.json, so a file naming one keeps loading,
 * and read as the default. */
export const OLD_CALL_VOICES = [
  "af_heart",
  "af_bella",
  "af_nicole",
  "am_michael",
  "am_fenrir",
  "bf_emma",
  "bm_george",
  "bm_fable",
] as const;
/** The voice calls use for what settings.json says: an old or missing voice is the default. */
export function callVoice(v: string | undefined): (typeof CALL_VOICES)[number] {
  return (CALL_VOICES as readonly string[]).includes(v ?? "") ? (v as (typeof CALL_VOICES)[number]) : DEFAULT_CALL_VOICE;
}
/** Voice calls (settings.json `voice`, alpha `voiceCalls`): the voice and how the speech models download. */
export const VoiceSettings = Type.Object({
  voice: Type.Union(CALL_VOICES.map((v) => Type.Literal(v))),
  cellularDownload: Type.Boolean({
    description: "The speech models (about 620 MB) may download over mobile data (default false: Wi-Fi only)",
  }),
});
export type VoiceSettings = Static<typeof VoiceSettings>;

/** What runs the browser pages (settings.json `browser.engine`). */
export const BROWSER_ENGINES = ["chrome", "chromium", "your-chrome"] as const;
export const BrowserSettings = Type.Object({
  engine: Type.Union(BROWSER_ENGINES.map((e) => Type.Literal(e))),
  profile: Type.Optional(
    Type.Union([Type.Literal("fresh"), Type.Literal("imported")], {
      description: "How the browser's profile began (asked before the first browser); absent: not asked yet",
    }),
  ),
  importedFrom: Type.Optional(Type.String({ description: "With profile imported: the Chrome profile's name" })),
  chromeProfile: Type.Optional(
    Type.String({ description: "your-chrome: the Chrome profile folder the assistant works in; absent: the one Chrome opened with" }),
  ),
  syncFromMac: Type.Optional(
    Type.Boolean({ description: "A server's browser takes each site's logins from the user's Mac (default true)" }),
  ),
});
export type BrowserSettings = Static<typeof BrowserSettings>;

/** settings.json `power`, with its defaults: what the Mac running KrewBot does while plugged in. */
export const PowerSettings = Type.Object({
  keepAwake: Type.Boolean({ description: "The Mac doesn't go to sleep while plugged in (default false)" }),
  keepDiskAwake: Type.Boolean({ description: "Its disks don't sleep while plugged in (default false)" }),
});
export type PowerSettings = Static<typeof PowerSettings>;

/**
 * A macOS permission or access KrewBot may ask for in some flow (Settings → Privacy & Security), as the
 * Mac app reads it without asking. The Mac app names and describes each one; the server only relays them.
 */
export const MacPermission = Type.Object({
  id: Type.String({ maxLength: 64, description: 'e.g. "accessibility", "full-disk-access", "automation-notes"' }),
  name: Type.String({ maxLength: 100 }),
  purpose: Type.String({ maxLength: 400, description: "What KrewBot uses it for, in one line" }),
  state: MacPermissionState,
  detail: Type.Optional(Type.String({ maxLength: 400, description: "A note on the state, e.g. why it can't be read now" })),
  howTo: Type.String({
    maxLength: 400,
    description: "How the user turns it on and off (e.g. System Settings → Privacy & Security → Accessibility → KrewBot)",
  }),
  settingsUrl: Type.Optional(Type.String({ maxLength: 300, description: "Where it's changed (a System Settings pane, or Chrome's page)" })),
  canRequest: Type.Optional(Type.Boolean({ description: "Not asked yet, and the Mac app can show macOS's own prompt for it" })),
  canToggle: Type.Optional(Type.Boolean({ description: "KrewBot turns it on and off itself (Start at login): a real switch" })),
});
export type MacPermission = Static<typeof MacPermission>;

/** An alpha feature (docs/localmuse/alpha-features.md): off, and dormant, until the owner turns it on. */
export const AlphaFeature = Type.Object({
  id: Type.String(),
  title: Type.String(),
  description: Type.String(),
  enabled: Type.Boolean({ description: "settings.json alpha.<id>: true" }),
});
export type AlphaFeature = Static<typeof AlphaFeature>;

/** One model of the tested list for "Run on this Mac" (Settings → Model). */
export const LocalModelEntry = Type.Object({
  id: Type.String(),
  name: Type.String(),
  sizeBytes: Type.Integer({ description: "The download's size" }),
  minMemoryGB: Type.Integer({ description: "The smallest Mac (memory) it's picked for" }),
  downloaded: Type.Boolean(),
  fits: Type.Boolean({ description: "Its weights fit this Mac's GPU memory limit; false: it can't be picked" }),
  fitsShortest: Type.Optional(
    Type.Boolean({ description: "It fits at the shortest context length; false: too big for this Mac at any (not listed)" }),
  ),
  advised: Type.Boolean({ description: "This Mac's tier's pick or a smaller one; false: picking it gets a warning" }),
  note: Type.Optional(Type.String()),
});
export type LocalModelEntry = Static<typeof LocalModelEntry>;

/** "Run on this Mac" and "Your model server" (Settings → Model, first run). Absent from older servers. */
export const LocalModelInfo = Type.Object({
  available: Type.Boolean({ description: "This server can run mac-local (an Apple Silicon Mac with enough memory)" }),
  reason: Type.Optional(
    Type.String({ description: "Why this Mac can't, in words for the person (the apps grey the option); none: not shown (no runtime)" }),
  ),
  memoryGB: Type.Integer(),
  recommended: Type.Optional(Type.String({ description: "The model id picked for this Mac; in Recommended, the one it runs" })),
  newRecommended: Type.Optional(
    Type.String({
      description:
        "Servers before Recommended: this Mac's pick changed while it ran its earlier pick, offered with Switch (setModel with no model). Not sent any more: Recommended takes a newer pick itself (`upgrade`)",
    }),
  ),
  mode: Type.Optional(
    Type.Union([Type.Literal("recommended"), Type.Literal("advanced")], {
      description:
        "With Run on this Mac in use: recommended (settings.json model.model empty: KrewBot picks the model, context and thinking from the signed list and keeps them up to date; `recommended` is the model it runs) or advanced (a model named: the person sets each). setModel with no model chooses Recommended, with one Advanced. Absent from older servers",
    }),
  ),
  upgrade: Type.Optional(
    Type.Object(
      {
        modelId: Type.String(),
        received: Type.Integer(),
        total: Type.Integer(),
        downloading: Type.Optional(
          Type.Boolean({ description: "Downloading now (else waiting: received < total, or switched to once the Mac is quiet)" }),
        ),
        problem: Type.Optional(
          Type.String({ description: "Why it waits (no disk room, a damaged download): one status line, never an error card" }),
        ),
      },
      {
        description:
          "Recommended's newer pick, downloaded in the background and switched to once nothing has run for 10 minutes. Never `state` or `download` (the chat's card)",
      },
    ),
  ),
  models: Type.Array(LocalModelEntry),
  state: Type.Union([
    Type.Literal("idle"),
    Type.Literal("downloading"),
    Type.Literal("loading"),
    Type.Literal("ready"),
    Type.Literal("error"),
  ]),
  download: Type.Optional(
    Type.Object({
      modelId: Type.String(),
      received: Type.Integer(),
      total: Type.Integer(),
      etaSeconds: Type.Optional(Type.Integer()),
    }),
  ),
  keepLoaded: Type.Boolean({ description: "settings.json localModel.keepLoaded (default true); false: unloaded after 10 minutes unused" }),
  context: Type.Integer({ description: "settings.json localModel.context: tokens per chat, for this Mac's model or your model server's" }),
  contexts: Type.Array(
    Type.Object({
      tokens: Type.Integer(),
      fits: Type.Boolean({ description: "Leaves room in this Mac's memory for the model in use (false: offered greyed)" }),
    }),
  ),
  summarizing: Type.Optional(Type.Boolean({ description: "A shorter context length waits while the chats longer than it are summarized" })),
  contextError: Type.Optional(Type.String({ description: "Why the last context change didn't apply (the context stayed as it was)" })),
  memoryNote: Type.Optional(
    Type.String({
      description:
        "This Mac can run a model but has less memory than advised (24 GB): one line shown as a caution under Run on this Mac, on the first-run card and in Settings → Model. Absent from older servers and on bigger Macs",
    }),
  ),
  error: Type.Optional(Type.String()),
  server: Type.Optional(
    Type.Object(
      { url: Type.String(), hasKey: Type.Boolean() },
      { description: "Your model server (settings.json localModel.url), when set" },
    ),
  ),
});
export type LocalModelInfo = Static<typeof LocalModelInfo>;

export const ServerInfo = Type.Object({
  serverId: Id,
  assistantName: Type.String(),
  userName: Type.Optional(Type.String({ description: "What the assistant calls the user (settings.json user.name)" })),
  appearance: Appearance,
  voice: Type.Optional(VoiceSettings),
  browser: Type.Optional(BrowserSettings),
  version: Type.String(),
  certFingerprint: Type.String({ description: "SHA-256 of the LAN certificate (DER), hex" }),
  addresses: Type.Array(Type.String()),
  fullAccess: Type.Boolean(),
  shareConversations: Type.Boolean({
    description: "Conversations are shared with the KrewBot team to improve it (settings.json telemetry.shareConversations, default off)",
  }),
  bugReports: Type.Optional(
    Type.Boolean({
      description:
        "The assistant may offer to send a bug report when something goes wrong (settings.json telemetry.bugReports, default on)",
    }),
  ),
  alpha: Type.Optional(
    Type.Array(AlphaFeature, {
      description:
        "Every alpha feature and whether it's on for this assistant (Settings → Alpha features). Absent from older servers: the apps then treat none as alpha",
    }),
  ),
  setupDone: Type.Boolean({ description: "The first-run setup finished (the Mac shows it until then)" }),
  headless: Type.Boolean({ description: "A container: no Mac runs this server, so any paired device sets it up" }),
  macLocked: Type.Optional(
    Type.Boolean({
      description:
        "true while the screen of the Mac that runs the Mac tools is locked: cards that need someone at the Mac say Unlock your Mac to continue, and carry on once it's unlocked",
    }),
  ),
  hosted: Type.Boolean({
    description:
      "A gateway hosts this assistant (settings.json gateway.url): devices sign in with Apple or a paired Mac adds one, through the relay; no Tailscale, no setup on a Mac",
  }),
  size: Type.Optional(
    Type.Union([Type.Literal("base"), Type.Literal("plus"), Type.Literal("pro")], {
      description:
        "Hosted: the Machine's size, as the Machine knows it; every device sees the plan from it, a guest's too. Absent off hosted, from older servers, or when the size isn't known",
    }),
  ),
  gatewayUrl: Type.Optional(
    Type.String({
      description: "Hosted: the gateway's public address (settings.json gateway.publicUrl), for credentials that came without it (g=)",
    }),
  ),
  model: Type.Object({
    provider: Type.Optional(ProviderId),
    model: Type.Optional(Type.String()),
    fastModel: Type.Optional(Type.String()),
    voiceModel: Type.Optional(Type.String({ description: "What answers on a voice call (alpha voiceCalls); none: the chats' model" })),
    status: ModelStatus,
    engineDefault: Type.Optional(
      Type.String({ description: "Claude subscription: the model Claude Code runs on when none is chosen, as it last said" }),
    ),
  }),
  tailscale: TailscaleState,
  checkIn: Type.Composite([
    CheckInSettings,
    Type.Object({ lastRunAt: Type.Optional(Type.Integer({ description: "Last run that called the model" })) }),
  ]),
  /** Messages the assistant sends without being asked. Absent: not offered here, so no switch. */
  proactive: Type.Optional(ProactiveSettings),
  passcode: Type.Object({
    set: Type.Boolean(),
    version: Type.Optional(
      Type.Integer({
        description:
          "Goes up whenever the passcode is set, changed, turned off or reset: an app's offline copy made for another version is stale",
      }),
    ),
    lockedUntil: Type.Optional(Type.Integer({ description: "Too many wrong tries: no tries until then" })),
  }),
  appLock: Type.Object({ afterMinutes: Type.Integer({ description: "Lock the app after this long in the background; 0: every time" }) }),
  power: PowerSettings,
  webSearch: Type.Object({
    service: Type.Optional(
      Type.String({ description: 'Who runs web searches, named in Settings (e.g. "Anthropic web search", "Tavily"); absent: no search' }),
    ),
    tavilyKey: Type.Boolean({ description: "A Tavily key is saved (the fallback service)" }),
  }),
  localModel: Type.Optional(LocalModelInfo),
  apps: Type.Optional(
    Type.Object({
      composioKey: Type.Boolean({ description: "A Composio key is saved: More apps come through Composio (design §15)" }),
      composioSignedIn: Type.Optional(
        Type.Boolean({ description: "Signed in to Composio (no key): More apps come through the person's own Composio account" }),
      ),
    }),
  ),
});
export type ServerInfo = Static<typeof ServerInfo>;

/** A vault entry as Settings lists it (design §15). Values are never sent back after saving. */
export const VaultEntry = Type.Object({
  name: Type.String({ description: "Used as {{vault:name}} (or {{vault:name.username}} / {{vault:name.password}} for a login)" }),
  kind: VaultKind,
  site: Type.Optional(Type.String({ description: "The site or service it's for" })),
  createdAt: Type.Integer(),
  updatedAt: Type.Integer(),
  lastUsedAt: Type.Optional(Type.Integer()),
  readOnly: Type.Optional(Type.Boolean({ description: "A guest's device can't replace or remove it: the owner's, or another guest's" })),
});
export type VaultEntry = Static<typeof VaultEntry>;

/** A skill folder in ~/KrewBot/skills (design §15), listed in Settings with on/off and Remove. */
export const Skill = Type.Object({
  name: Type.String({ description: "The folder name" }),
  description: Type.String({ description: "From SKILL.md's frontmatter" }),
  enabled: Type.Boolean(),
});
export type Skill = Static<typeof Skill>;

export const LibraryItem = Type.Object({
  id: Type.String({ description: "ws:<path in the workspace> or att:<attachment id>" }),
  source: Type.Union([Type.Literal("workspace"), Type.Literal("attachment")]),
  name: Type.String(),
  path: Type.Optional(Type.String({ description: "Relative to the workspace" })),
  mime: Type.String(),
  size: Type.Integer(),
  kind: Type.Union([Type.Literal("image"), Type.Literal("file")]),
  modifiedAt: Type.Integer(),
});
export type LibraryItem = Static<typeof LibraryItem>;

export const ChatSearchHit = Type.Object({
  kind: Type.Literal("chat"),
  chatId: Id,
  chatTitle: Type.String(),
  messageId: Id,
  snippet: Type.String(),
  createdAt: Type.Integer(),
});
export type ChatSearchHit = Static<typeof ChatSearchHit>;

/** One search box over chats, Library file names, Feed posts and Tracking (design §16). */
export const SearchHit = Type.Union([
  ChatSearchHit,
  Type.Object({ kind: Type.Literal("library"), item: LibraryItem }),
  Type.Object({ kind: Type.Literal("feed"), post: FeedPost }),
  Type.Object({ kind: Type.Literal("tracking"), item: TrackingItem }),
]);
export type SearchHit = Static<typeof SearchHit>;

/** Live migration (design §17), as the source server sees it. */
export const MigrationPhase = Type.Union([
  Type.Literal("idle"),
  /** A move to the cloud waits for the cloud's approval. */
  Type.Literal("requested"),
  /** Approved: the Mac starts the move (the approval is kept: "Try again" needs none). */
  Type.Literal("approved"),
  Type.Literal("setting_up"),
  Type.Literal("copying"),
  Type.Literal("checking"),
  Type.Literal("ready"),
  Type.Literal("handing_off"),
  Type.Literal("moved"),
  Type.Literal("failed"),
]);
export const MigrationStatus = Type.Object({
  phase: MigrationPhase,
  target: Type.Optional(Type.String({ description: 'The SSH address, or "KrewBot cloud"' })),
  detail: Type.Optional(Type.String()),
  checks: Type.Array(Type.Object({ name: Type.String(), ok: Type.Boolean(), detail: Type.Optional(Type.String()) })),
  /** Moved to the cloud: when (this Mac's local copy is kept, read-only, 7 days from then). */
  movedAt: Type.Optional(Type.Integer()),
});
export type MigrationStatus = Static<typeof MigrationStatus>;
