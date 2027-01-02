// settings.json (decisions of 2026-11-08): every preference the user chooses, in one file in the data
// folder that a person or an AI agent can read and edit. The server watches it and applies an edit right
// away; an edit that doesn't fit the schema is refused (logged, `krewbot settings check` explains) and the
// last good settings stay in effect. The apps' settings screens write the same file. Secrets never go here
// (they stay in the encrypted secret store); state the server keeps for itself stays in the database.
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { existsSync, mkdirSync, readFileSync, renameSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";
import { logger } from "../core/log.ts";
import { isValidTimeZone } from "../schedules/recurrence.ts";
import {
  CheckInSettings,
  type ProactiveSettings,
  ConnectionId,
  FriendSharing,
  AVATAR_COLORS,
  CALL_VOICES,
  OLD_CALL_VOICES,
  PermissionValue,
  PROVIDER_IDS,
} from "../protocol/models.ts";

const Hour = (description: string, minimum = 0, maximum = 23) => Type.Integer({ minimum, maximum, description });

export type FriendSharingData = FriendSharing;

export const SettingsSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String()),
    assistantName: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 60,
        description:
          "What the assistant is called, everywhere (the apps, the account page, notifications, friends); the user can rename it. A new assistant gets a generated name",
      }),
    ),
    user: Type.Optional(
      Type.Object(
        {
          name: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 60,
              description:
                "What the assistant calls the user; the apps greet them with it. Set it when they say their name or what to call them",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    appearance: Type.Optional(
      Type.Object(
        {
          theme: Type.Optional(
            Type.Union([Type.Literal("system"), Type.Literal("light"), Type.Literal("dark")], {
              description: "The apps' light or dark look; system follows the device (default)",
            }),
          ),
          avatarColor: Type.Optional(
            Type.Union(
              AVATAR_COLORS.map((c) => Type.Literal(c)),
              { description: "The glow of the assistant's face in the apps (default coral)" },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    model: Type.Optional(
      Type.Object(
        {
          provider: Type.Optional(
            Type.Union(
              PROVIDER_IDS.map((p) => Type.Literal(p)),
              {
                description:
                  "A Claude or ChatGPT plan connects with its Sign in in Settings → Model (a ChatGPT plan has no token); an API key is a secret: request_secret (kind model-token); opencode-free (OpenCode's free models) needs no account or token",
              },
            ),
          ),
          model: Type.Optional(
            Type.String({
              description:
                "The main model; empty = the provider's default. Run on this Mac (mac-local): empty is Recommended (KrewBot picks the model, context and thinking for this Mac from its signed list, and keeps them up to date: it may download a newer model and delete the one it replaced); a model id is Advanced (that model, nothing changed or downloaded on its own)",
            }),
          ),
          fastModel: Type.Optional(
            Type.String({
              description: "The quick model for small jobs (check-ins, titles, the news pass); empty = the provider's default",
            }),
          ),
          voiceModel: Type.Optional(
            Type.String({
              description:
                "Voice calls (alpha voiceCalls): the model that answers what's said on a call, same provider; empty = the chats' model",
            }),
          ),
          stableContext: Type.Optional(
            Type.Boolean({
              description:
                "Stable model context (on by default; false keeps the original layout): new chats keep the same start for every chat and day, so prompt caches keep hitting (a model the person runs answers sooner, cloud costs less). With Keep Loaded, oMLX reads the shared start and current memory ahead when idle. Each chat keeps its own memory snapshot (changes come as notes), a fixed tool list with find_tools/run_tool for the rest, and is summarized only at its compaction point or when the person starts fresh. Chats started before keep the old layout",
            }),
          ),
          contextTools: Type.Optional(
            Type.Object(
              {
                local: Type.Optional(Type.Union([Type.Literal("core"), Type.Literal("all")])),
                cloud: Type.Optional(Type.Union([Type.Literal("core"), Type.Literal("all")])),
              },
              {
                additionalProperties: false,
                description:
                  'Stable context: which of KrewBot\'s own tools a chat lists, for models the person runs (local, default "core") and cloud models (cloud, default "all"): "core" lists the most used and finds the rest with find_tools; apps\' tools are always found with find_tools',
              },
            ),
          ),
          keepOpenMinutes: Type.Optional(
            Type.Integer({
              minimum: 0,
              maximum: 60,
              description:
                "Claude engine: how long a chat's engine stays open after its last reply, so the next one starts warm (default 5; 0: closes at once). An open engine uses memory, and keeps a hosted machine up until it closes",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    localModel: Type.Optional(
      Type.Object(
        {
          url: Type.Optional(
            Type.String({
              maxLength: 500,
              description:
                'Your model server (provider model-server): an OpenAI-compatible server the user runs, e.g. "http://ollama:11434" (http:// only to this machine or a private network, https:// otherwise). Its key, if it needs one, is a secret: `krewbot secret set model-server-key`. Only the user changes this',
            }),
          ),
          context: Type.Optional(
            Type.Union([Type.Literal(32_768), Type.Literal(49_152), Type.Literal(65_536), Type.Literal(131_072)], {
              description:
                "Run on this Mac or your model server: tokens of a chat the model keeps before summarizing it (default 65536; 32768 for a Mac with little memory, where KrewBot lists fewer of its tools at once and finds the rest when needed). Longer uses more memory on this Mac and slows each reply. Run on this Mac in Recommended (model.model empty) sets it itself: name a model to choose it",
            }),
          ),
          keepLoaded: Type.Optional(
            Type.Boolean({
              description:
                "Run on this Mac (provider mac-local): keep the model in memory (default true); false unloads it after 10 minutes without model calls, and the next reply waits while it loads",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    fullAccess: Type.Optional(Type.Boolean({ description: "The assistant works outside its sandbox (manual: access)" })),
    timeZone: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 64,
        description:
          "The user's time zone (IANA, e.g. Europe/Rome), for the check-ins, the news pass and the assistant's sense of now in turns no message started (schedules, approvals). Absent: the one the owner's apps last sent with a message, else the server's (a hosted machine runs on UTC). Set it when the user says where they live or check-ins come at the wrong hours",
      }),
    ),
    checkIn: Type.Optional(
      Type.Object(
        {
          enabled: Type.Optional(Type.Boolean({ description: "The background check-in runs (default true)" })),
          startHour: Type.Optional(
            Hour("First run of the day, in the user's time zone; that run is the morning pass. Before endHour (default 7)"),
          ),
          endHour: Type.Optional(Hour("No runs start after this hour (default 22)", 1, 24)),
          everyHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 12, description: "Hours between runs (default 2)" })),
        },
        { additionalProperties: false },
      ),
    ),
    feed: Type.Optional(
      Type.Object(
        {
          weekAhead: Type.Optional(
            Type.Boolean({
              description:
                "Alpha `proactive`. On Sunday afternoon a Feed post says what's special in the week ahead: overlapping events, invitations to answer, To-do items due, busy evenings (default true). It reads the calendars of mail accounts (iCloud and other CalDAV) only: events of a Google Calendar or Outlook connected as an app aren't in it, and with no other calendar there's no post. \"Less like this\" on it turns it off",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    training: Type.Optional(
      Type.Record(
        Type.String({ maxLength: 60 }),
        Type.Object(
          {
            mail: Type.Optional(Type.Boolean()),
            calendar: Type.Optional(Type.Boolean()),
            drive: Type.Optional(Type.Boolean()),
            messages: Type.Optional(Type.Boolean()),
            texts: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
        {
          description:
            'What may go to a provider that may train on what it gets, by provider: {"openrouter": {"mail": true, "calendar": true, "messages": true, "drive": true, "texts": true}}: the mail, calendars, text messages and Google Drive files read for the user, and (`texts`) the texts looked through for promises; `messages` false keeps those off too. The owner is asked once in the chat for each provider; until there\'s a yes, nothing of it goes there. Only the owner sets a yes, never the assistant',
        },
      ),
    ),
    promises: Type.Optional(
      Type.Object(
        {
          mail: Type.Optional(
            Type.Boolean({
              description:
                "Alpha `proactive`. Finds promises in mail, sent mail too: who promised what by when, kept for the owner only. The assistant says in the chat when one is due or hasn't come. Mails that name a day or time go to the model (default true). Off: nothing is looked for, and the noted ones go",
            }),
          ),
          texts: Type.Optional(
            Type.Boolean({
              description:
                "Alpha `proactive`. The same in texts, where Messages is on for the owner's Mac: the Mac looks through new ones itself, and only those that name a day or time, or are in a chat with an open promise, go to the model with two around each (default true). Not while guests use the assistant, and to a provider that may train on them only after a yes (training). Off: nothing is looked for, and the noted ones go",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    proactive: Type.Optional(
      Type.Object(
        {
          enabled: Type.Optional(
            Type.Boolean({ description: "The assistant may message the person first with something useful it found (default true)" }),
          ),
          perDay: Type.Optional(
            Type.Integer({ minimum: 1, maximum: 3, description: "At most this many such messages a day (default 3, the most there is)" }),
          ),
        },
        {
          additionalProperties: false,
          description: "Messages the person didn't ask for, sent after a check-in: off when the check-in is. Alpha `proactive`",
        },
      ),
    ),
    logs: Type.Optional(
      Type.Object(
        {
          mask: Type.Optional(
            Type.Boolean({
              description:
                "The server's printed log (stdout/stderr, which a hosted assistant's provider keeps) has secrets and personal data masked: card numbers, email addresses, phone numbers, IBANs, street addresses, ID numbers, dates of birth and the names the assistant knows (default true). false prints them as they are, for debugging your own server; only the user turns it off",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    skills: Type.Optional(
      Type.Object(
        { disabled: Type.Optional(Type.Array(Type.String(), { description: "Skill folder names turned off" })) },
        { additionalProperties: false },
      ),
    ),
    push: Type.Optional(
      Type.Object(
        {
          keyId: Type.String({
            pattern: "^[A-Z0-9]{10}$",
            description: "The APNs key's Key ID (10 characters, from Apple's developer site)",
          }),
          teamId: Type.String({ pattern: "^[A-Z0-9]{10}$", description: "The Apple developer Team ID the app is signed with" }),
        },
        {
          additionalProperties: false,
          description:
            "Push notifications to a self-built iPhone app through Apple (design §16). Set only on the server's machine with `krewbot push set-key`, which stores the key itself, encrypted; don't change them.",
        },
      ),
    ),
    telemetry: Type.Optional(
      Type.Object(
        {
          shareConversations: Type.Optional(
            Type.Boolean({
              description:
                "Share chats and KrewBot's background work with the KrewBot team to improve KrewBot (design §21), including parts of memory, mail and calendar, through the telemetry ingestor to Langfuse: passwords and card numbers are filtered out on this machine first, and contact details where KrewBot recognizes them; the install is its assistant's ID (default false; the first run's checkbox, or Settings → Privacy & Security)",
            }),
          ),
          bugReports: Type.Optional(
            Type.Boolean({
              description:
                "The assistant may offer to send a bug report to the KrewBot team when something goes wrong; each report is sent only once the user says yes (default true; Settings → Privacy & Security). Off, you never offer, but a report the user asks for still opens",
            }),
          ),
          nameModel: Type.Optional(
            Type.Boolean({
              description:
                "Where no Mac app runs the server (a container), people's names in what's shared are also found by a small on-device model before it's sent (design §21, \"Redaction\"). Off: only the patterns and the names KrewBot knows mask them (default true)",
            }),
          ),
          url: Type.Optional(
            Type.String({
              pattern: "^(|https://[^\\s]+|http://(localhost|127\\.0\\.0\\.1|\\[::1\\])(:[0-9]+)?(/[^\\s]*)?)$",
              description:
                'The telemetry ingestor (https://…; http:// only to localhost). Absent: KrewBot\'s (DEFAULT_TELEMETRY_URL); "": nothing is sent',
            }),
          ),
          metrics: Type.Optional(
            Type.Object(
              {
                url: Type.Optional(
                  Type.String({
                    pattern: "^(|https://[^\\s]+|http://(localhost|127\\.0\\.0\\.1|\\[::1\\])(:[0-9]+)?(/[^\\s]*)?)$",
                    description:
                      "Push usage metrics every minute over OTLP/HTTP to this endpoint, e.g. Prometheus's OTLP receiver at https://…/api/v1/otlp/v1/metrics (https://…; http:// only to localhost). Numbers only: tokens by engine and model, each recently used chat's context (by chat id, never its title), compactions and turns. Absent or \"\": off. A bearer token, if the endpoint needs one, is a secret: `krewbot secret set metrics-token`. Settings → Usage shows what's used and where metrics go",
                  }),
                ),
              },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    appLock: Type.Optional(
      Type.Object(
        {
          afterMinutes: Type.Optional(
            Type.Integer({
              minimum: 0,
              maximum: 1440,
              description:
                "Lock the apps after this many minutes in the background; 0: every time they open (default 5). Face ID or Touch ID unlocks them, the passcode is the fallback",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    workers: Type.Optional(
      Type.Object(
        {
          max: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: 10,
              description:
                "At most this many workers (background agents) run at once, across chats; one slot is kept for scheduled tasks, so chats' workers get the rest (at least one). One more waits its turn, and you're told when a slot frees (default 4)",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    power: Type.Optional(
      Type.Object(
        {
          keepAwake: Type.Optional(
            Type.Boolean({
              description:
                "The Mac running KrewBot doesn't sleep when idle while it's plugged in, so the iPhone can reach the assistant and schedules run on time (default false). The screen still turns off; closing a laptop's lid still sleeps it (unless an external display is connected); on battery it sleeps as usual. The Mac app holds it (a macOS power assertion, no admin rights), so only while KrewBot runs on that Mac. Also in Settings → Privacy & Security and the Mac's menu bar",
            }),
          ),
          keepDiskAwake: Type.Optional(
            Type.Boolean({
              description:
                "That Mac's disks don't spin down or sleep when idle while it's plugged in, e.g. for an external drive (default false); same rules as keepAwake",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    browser: Type.Optional(
      Type.Object(
        {
          engine: Type.Optional(
            Type.Union([Type.Literal("your-chrome"), Type.Literal("chrome"), Type.Literal("chromium")], {
              description:
                "your-chrome (only when set): the user's own Chrome, in windows of the assistant's own (manual: features); chrome (the default on a Mac): a real Chrome on KrewBot's own profile, with a debugging port on this machine only, kept hidden until the user is needed, never touching the user's Chrome; chromium: a downloaded Chromium with a real window, never headless (the default without a Mac, e.g. a container). A change applies at once (open browsers close). No automatic fallback: with chrome and no Chrome installed, install it or set KREWBOT_CHROME to its path; without a Mac you can also switch to chromium (the Mac app can't download it)",
            }),
          ),
          profile: Type.Optional(
            Type.Union([Type.Literal("fresh"), Type.Literal("imported")], {
              description:
                "No longer asked: KrewBot's own Chrome starts fresh. imported (a whole Chrome profile copied before 2026-11-20) is cleared once at startup",
            }),
          ),
          importedFrom: Type.Optional(Type.String({ description: "With profile imported: the Chrome profile's name" })),
          syncFromMac: Type.Optional(
            Type.Boolean({
              description:
                "A server's browser (not on the Mac itself): before opening a site, take its cookies from the user's Chrome on their connected Mac, so it's signed in like them (default true). Needs KrewBot open on that Mac; the first time macOS asks to let KrewBot read Chrome's keychain item. false keeps the server's logins separate",
            }),
          ),
          chromeProfile: Type.Optional(
            Type.String({
              description:
                "your-chrome: the Chrome profile folder the assistant works in (e.g. Profile 10); absent: the one Chrome opened with",
            }),
          ),
          autoProfile: Type.Optional(
            Type.Boolean({
              description:
                "your-chrome with several Chrome profiles: open each site in the ticked profile signed in to it, read from which sites each profile has cookies for (names and times, never their contents). Set when the user answers the profile card (false: they chose one profile, nothing is read); absent: not asked yet",
            }),
          ),
          profiles: Type.Optional(
            Type.Array(Type.String(), {
              description: "your-chrome with autoProfile: the Chrome profile folders the user ticked, the only ones read and used",
            }),
          ),
          discovery: Type.Optional(
            Type.Boolean({
              description:
                "chrome on a Mac: when a login is needed, check which of the user's Chrome, Brave, Edge and Arc profiles are signed in to it (cookie names only, never values) and offer to sign in from there with a card (one profile proposed, or several to pick from). Set when the user answers the one-time card (false: they declined, nothing is read); absent: not asked yet",
            }),
          ),
          siteLogins: Type.Optional(
            Type.Record(Type.String(), Type.Object({ browser: Type.String(), profile: Type.String() }, { additionalProperties: false }), {
              description:
                'KrewBot\'s own browser: sites the user always allows signing in from one of their profiles (e.g. {"amazon.com": {"browser": "chrome", "profile": "Profile 4"}}): all the site\'s cookies are imported again, without a card, whenever it\'s signed out. Remove an entry to be asked again',
            }),
          ),
          borrowFrom: Type.Optional(
            Type.Array(Type.Object({ browser: Type.String(), profile: Type.String() }, { additionalProperties: false }), {
              description:
                'KrewBot\'s own browser: the user\'s profiles it may borrow a bot-protected site\'s cookies from when none is signed in to it (e.g. [{"browser": "chrome", "profile": "Profile 1"}]). Borrowed before a site opens where one passed its bot check, or after a captcha (the page then loads again), from the allowed profile that used the site last, and again only once the user has used the site since; a line in the chat says so, once per site per chat. Never a login. Set when the user answers the one-time card listing every profile ([]: none); absent: not asked yet',
            }),
          ),
          siteProfiles: Type.Optional(
            Type.Record(Type.String(), Type.String(), {
              description:
                'your-chrome: the Chrome profile folder each site opens in, chosen by the user with browser_open\'s profile (e.g. {"linkedin.com": "Profile 3"}); it wins over the choice from cookies. Remove an entry to let it choose again',
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    connectors: Type.Optional(
      Type.Object(
        {
          disabled: Type.Optional(
            Type.Array(Type.String(), {
              description: "Connector slugs turned off: the tools disappear, the sign-in is kept (krewbot_status lists them)",
            }),
          ),
          permissions: Type.Optional(
            Type.Record(Type.String(), Type.Record(Type.String(), PermissionValue), {
              description:
                'Per connector slug, per tool name ("*": all its tools; a tool\'s own level wins), e.g. {"linear": {"*": "ask", "list_issues": "allow"}}. Missing: reads and ordinary changes (creating, editing, labelling, moving) run; deleting, sending or messaging, posting, sharing or inviting, paying and deploying or merging ask. Denied tools disappear',
            }),
          ),
          feed: Type.Optional(
            Type.Record(Type.String(), Type.Boolean(), {
              description:
                "Per connector slug: whether background check-ins may read it for the To-do list and the Feed (read tools only). Missing: on for mail and calendar apps (Gmail, Google Calendar, Outlook) and the tested apps, off for others",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    apps: Type.Optional(
      Type.Object(
        {
          askEveryChange: Type.Optional(
            Type.Boolean({
              description:
                "Ask before every change, not only deleting, sending, posting, sharing, paying and deploying: apps (connectors, Composio), and mail moved or flagged, contacts added and KrewBot's own notes edited (default false)",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    connections: Type.Optional(
      Type.Object(
        {
          off: Type.Optional(
            Type.Array(ConnectionId, {
              description:
                "Apple apps turned off in Settings → Connections (apple_calendar, apple_reminders, apple_contacts): their tools disappear",
            }),
          ),
          permissions: Type.Optional(
            Type.Record(Type.String(), Type.Record(Type.String(), PermissionValue), {
              description:
                'Per connection (imap, apple_calendar…), per permission (send, create_events…), e.g. {"imap": {"drafts": "ask"}}. Missing: the default (reading, drafts and new events allowed; sending asks). The tools check it: a denied use fails saying so (don\'t get round it), and a tool whose every use is denied isn\'t offered. With allow, inviting other people to events, or changing events they\'re in, still asks',
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    relay: Type.Optional(
      Type.Object(
        {
          url: Type.Optional(
            Type.String({
              // wss only: device connects pass through it. Plain ws just to this machine (a local relay, tests).
              pattern: "^(|wss://[^\\s]+|ws://(localhost|127\\.0\\.0\\.1|\\[::1\\])(:[0-9]+)?(/[^\\s]*)?)$",
              description:
                'The relay devices reach this assistant through (wss://…; ws:// only to localhost). Absent: the KrewBot relay (wss://localmuse-relay.threenineosevenllc.workers.dev); "": off. Only the KrewBot Mac app\'s assistant (it joins by itself) and hosted ones link to it',
            }),
          ),
        },
        {
          additionalProperties: false,
          description:
            "The relay: phones and Macs reach this assistant through it from anywhere, without Tailscale. Its identity key is in the secrets store.",
        },
      ),
    ),
    cloud: Type.Optional(
      Type.Object(
        {
          url: Type.Optional(
            Type.String({
              pattern: "^(https://[^\\s]+|http://(localhost|127\\.0\\.0\\.1|\\[::1\\])(:[0-9]+)?(/[^\\s]*)?)$",
              description:
                "The KrewBot accounts service (https://…; http:// only to localhost): the apps sign in with Apple there (they read this setting from the server they're paired with), and this assistant reads its account log (removals, Forget, automatic join) from it before a device joins through the account. Absent: KrewBot's (https://krewbot-accounts.fly.dev)",
            }),
          ),
          moveKeyIds: Type.Optional(
            Type.Array(Type.String({ pattern: "^[A-Za-z0-9_-]{43}$" }), {
              minItems: 1,
              maxItems: 8,
              uniqueItems: true,
              description:
                "The key IDs of the cloud's move-ticket signing key: a move to the cloud goes ahead only on a ticket one of them signed (the cloud's protocol). More than one while the key rotates: the new one is shipped before the old one retires. Absent: none, so moves to the cloud are off",
            }),
          ),
        },
        { additionalProperties: false, description: "The KrewBot cloud: its accounts service. Staging sets it" },
      ),
    ),
    account: Type.Optional(
      Type.Object(
        {
          appleKeysUrl: Type.Optional(
            Type.String({
              pattern: "^(https://[^\\s]+|http://(localhost|127\\.0\\.0\\.1|\\[::1\\])(:[0-9]+)?(/[^\\s]*)?)$",
              description:
                "Where Apple's Sign in with Apple keys are fetched from, by this server itself (https://…; http:// only to localhost). Absent: https://appleid.apple.com/auth/keys",
            }),
          ),
          audiences: Type.Optional(
            Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
              minItems: 1,
              maxItems: 8,
              uniqueItems: true,
              description:
                "The app bundle IDs an Apple identity token may be for (its aud), and the Services ID the Mac signs in with on Apple's web page. Absent: the published apps' (com.krewbot.ios, com.krewbot.mac, com.krewbot.web.signin)",
            }),
          ),
          tokenMaxAgeSeconds: Type.Optional(
            Type.Integer({
              minimum: 60,
              maximum: 3600,
              description: "How old an Apple identity token may be (since Apple issued it) when a device joins with it (default 600)",
            }),
          ),
          pendingJoinMinutes: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: 1440,
              description:
                "How long a device waiting for approval on the account's other devices may join with the token it asked with (default 60)",
            }),
          ),
          logMaxAgeSeconds: Type.Optional(
            Type.Integer({
              minimum: 5,
              maximum: 3600,
              description:
                "How recent the account log must be before a device joins through the account; older, it's synced first, and the join is refused if it can't be (default 60)",
            }),
          ),
          ownerHash: Type.Optional(
            Type.String({
              pattern: "^[A-Za-z0-9_-]{43}$",
              description:
                "Hosted only: the owner's account hash; set by the gateway's policy file (a self-hosted assistant is on no account)",
            }),
          ),
          root: Type.Optional(
            Type.String({
              pattern: "^[A-Za-z0-9_-]{43}$",
              description: "Hosted only: the owner's account's first device (its approval chain's root); set by the gateway's policy file",
            }),
          ),
          purchase: Type.Optional(
            Type.Boolean({
              description: "No longer read (purchase-made accounts were removed): accepted only so a policy written before still loads",
            }),
          ),
          adminKey: Type.Optional(
            Type.String({
              pattern: "^[A-Za-z0-9_-]{43}$",
              description:
                "Hosted only: the key ID whose approvals (lm-approve) an admin signs to add a device for someone who lost all theirs; set by the gateway's policy file",
            }),
          ),
        },
        {
          additionalProperties: false,
          description:
            "The KrewBot account (Sign in with Apple): how this assistant checks the devices that join it through their account; for staging and tests. Its owner isn't a setting: the host Mac sets it and the database keeps it, so editing settings can't change it (krewbot account status shows it)",
        },
      ),
    ),
    gateway: Type.Optional(
      Type.Object(
        {
          url: Type.Optional(
            Type.String({
              pattern: "^https?://[^\\s]+$",
              description: "The gateway's private address; set by the gateway that hosts this assistant (policy file)",
            }),
          ),
          publicUrl: Type.Optional(
            Type.String({
              pattern: "^https?://[^\\s]+$",
              description:
                "The gateway's public address (its PUBLIC_URL), which devices reach: given to the apps for hosted credentials that lack it; set by the gateway (policy file)",
            }),
          ),
          keyId: Type.Optional(
            Type.String({
              pattern: "^[A-Za-z0-9_-]{43}$",
              description: "The gateway's key ID; set by the gateway (policy file)",
            }),
          ),
          idleMinutes: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: 1440,
              description: "Minutes with nothing running before the machine asks the gateway to suspend it (default 15)",
            }),
          ),
        },
        {
          additionalProperties: false,
          description:
            "Hosting: this assistant runs on a machine a gateway manages. It tells the gateway it's up (a heartbeat a minute), its device list (so the gateway wakes it only for its own devices) and when it's idle.",
        },
      ),
    ),
    network: Type.Optional(
      Type.Object(
        {
          lanBind: Type.Optional(
            Type.Union([Type.Literal("private"), Type.Literal("all"), Type.Literal("off")], {
              description: "private: loopback and private-range addresses; all: every interface; off: Tailscale only",
            }),
          ),
          lanPort: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535, description: "Applied at the next start" })),
          tailnetPort: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535, description: "Applied at the next start" })),
        },
        { additionalProperties: false },
      ),
    ),
    pairing: Type.Optional(
      Type.Object(
        {
          localOnly: Type.Optional(
            Type.Boolean({
              description:
                "For development and tests: let this server make pairing codes that work on the home network only, before it has joined the relay or a tailnet (default false: a code always comes with a way to reach it away from home)",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    tailscale: Type.Optional(
      Type.Object(
        {
          enabled: Type.Optional(
            Type.Boolean({
              description:
                "The server's built-in Tailscale node, to reach it over the user's own tailnet (default false: devices reach it away from home through the relay). Signing in (tailscale_sign_in, or the Settings card) turns it on; installs already signed in keep it on",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    voice: Type.Optional(
      Type.Object(
        {
          voice: Type.Optional(
            Type.Union(
              [...CALL_VOICES, ...OLD_CALL_VOICES].map((v) => Type.Literal(v)),
              {
                description:
                  "The voice the assistant speaks with on calls: michael, alba, george, mary or vera (default michael; older Kokoro names read as michael)",
              },
            ),
          ),
          cellularDownload: Type.Optional(
            Type.Boolean({
              description: "The call speech models (about 620 MB) may download over mobile data (default false: Wi-Fi only)",
            }),
          ),
        },
        {
          additionalProperties: false,
          description: "Voice calls (alpha voiceCalls): speech is recognised and spoken on the devices; only these choices are kept here",
        },
      ),
    ),
    alpha: Type.Optional(
      Type.Record(Type.String({ pattern: "^[a-z][a-z0-9-]{0,40}$" }), Type.Boolean(), {
        description:
          "Alpha features turned on for this assistant, by id (friends: Friends; Settings → Alpha features lists them): off unless true. Off, a feature is dormant: nothing of it shows or runs, its data is kept. Unknown ids are ignored",
      }),
    ),
    friends: Type.Optional(
      Type.Object(
        {
          maxTurns: Type.Optional(
            Type.Integer({ minimum: 1, maximum: 100, description: "Exchanges per request between two assistants (default 20)" }),
          ),
          maxInboundPerHour: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: 1000,
              description: "Questions one friend's assistant may ask per hour; answers run on your model (default 30)",
            }),
          ),
          maxConcurrentAnswers: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: 10,
              description:
                "Friends' questions answered at once, across all friends, alongside the user's own chats and workers; past the caps friends hear \"busy\" (default 2)",
            }),
          ),
          maxAnswersPerHour: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: 1000,
              description: "Friends' questions answered per hour, across all friends (default 60)",
            }),
          ),
          maxOutboundPerHour: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: 1000,
              description: "Conversations your assistant may start with friends per hour, across all friends (default 20)",
            }),
          ),
          sharing: Type.Optional(
            Type.Record(Type.String({ pattern: "^[A-Za-z0-9_-]{1,64}$" }), FriendSharing, {
              description:
                "Per friend (by the id in `krewbot friends list`): what their assistant may learn; it limits both what answers them and what a side chat asking them may say. A new friend starts with nothing shared. Narrowing applies at once; widening is announced from the apps",
            }),
          ),
        },
        { additionalProperties: false, description: "Friends: other people's assistants yours talks to (docs/localmuse/friends.md)" },
      ),
    ),
  },
  { additionalProperties: false },
);
export type SettingsData = Static<typeof SettingsSchema>;

/**
 * Settings that are gone (2026-11-15: KrewBot's own Google and Microsoft sign-ins): taken out of the
 * file once, so it still loads. Gmail, Google Calendar/Drive and Outlook connect through Composio now.
 */
const RETIRED_KEYS = ["google", "microsoft"];
const RETIRED_CONNECTIONS = ["gmail", "google_calendar", "google_drive", "outlook"];
/**
 * What a friend could be shared and no longer can (2026-11-30): wiki pages (the memory is SOUL.md and
 * MEMORY.md now, never shared) and Library items. A friend is shared Spaces, a calendar level, a note and rules.
 */
const RETIRED_FRIEND_SHARING = ["wikiPages", "library"];

function retire(path: string, text: string): string {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return text;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return text;
  let changed = false;
  for (const k of RETIRED_KEYS)
    if (k in data) {
      delete data[k];
      changed = true;
    }
  const perms = (data.connections as { permissions?: Record<string, unknown> } | undefined)?.permissions;
  if (perms && typeof perms === "object")
    for (const k of RETIRED_CONNECTIONS)
      if (k in perms) {
        delete perms[k];
        changed = true;
      }
  const sharing = (data.friends as { sharing?: Record<string, unknown> } | undefined)?.sharing;
  if (sharing && typeof sharing === "object")
    for (const entry of Object.values(sharing))
      if (entry && typeof entry === "object")
        for (const k of RETIRED_FRIEND_SHARING)
          if (k in entry) {
            delete (entry as Record<string, unknown>)[k];
            changed = true;
          }
  if (!changed) return text;
  const next = `${JSON.stringify(data, null, 2)}\n`;
  const tmp = join(dirname(path), `.${basename(path)}.tmp`);
  writeFileSync(tmp, next, { mode: 0o600 });
  renameSync(tmp, path);
  return next;
}

/** The KrewBot relay: where relay.url points when settings.json doesn't say (design §4). */
export const DEFAULT_RELAY_URL = "wss://localmuse-relay.threenineosevenllc.workers.dev";

/** The KrewBot accounts service: where cloud.url points when settings.json doesn't say. */
export const DEFAULT_CLOUD_URL = "https://krewbot-accounts.fly.dev";

/**
 * The key IDs of the cloud's move-ticket signing key. A ticket signed by any of them is accepted, so a rotation ships
 * the new ID here beside the old one, and drops the old one once the cloud signs with the new key and the old app
 * versions are gone. Empty: moves to the cloud are off, so a move needs settings.json's cloud.moveKeyIds (a staging
 * server sets its cloud's key ID there) and, without it, is refused before the cloud is asked (migration.ts NO_MOVE_KEY).
 */
export const DEFAULT_MOVE_KEY_IDS: readonly string[] = [];

/** settings.json's cloud.moveKeyIds, or the pinned ones; empty when there are none. */
export function moveKeyIdsOf(data: SettingsData): readonly string[] {
  return data.cloud?.moveKeyIds ?? DEFAULT_MOVE_KEY_IDS;
}

/**
 * The policy's account (owner hash, root, admin key), read only from what the policy enforces on a hosted machine
 *: the same keys in settings.json, or on a machine that isn't hosted, count for nothing.
 */
export function hostedAccountOf(
  enforced: Record<string, unknown> | undefined,
): { ownerHash?: string; root?: string; adminKey?: string } | undefined {
  const gateway = enforced?.gateway as { url?: string } | undefined;
  if (!gateway?.url) return undefined;
  const a = (enforced?.account ?? {}) as { ownerHash?: string; root?: string; adminKey?: string };
  return {
    ...(a.ownerHash ? { ownerHash: a.ownerHash } : {}),
    ...(a.root ? { root: a.root } : {}),
    ...(a.adminKey ? { adminKey: a.adminKey } : {}),
  };
}

/** settings.json's cloud.url, or the default. */
export function cloudUrlOf(data: SettingsData): string {
  return data.cloud?.url ?? DEFAULT_CLOUD_URL;
}

/** Where traces go when settings.json doesn't say (KrewBot's telemetry service, apart from the relay: design §21). */
export const DEFAULT_TELEMETRY_URL = "https://localmuse-telemetry.threenineosevenllc.workers.dev";

/** settings.json's telemetry.url, or the default; undefined when it's "" (or there's no default: tests). */
export function telemetryUrlOf(data: SettingsData, fallback: string | null = DEFAULT_TELEMETRY_URL): string | undefined {
  const url = data.telemetry?.url ?? fallback ?? "";
  return url || undefined;
}

/** The relay in effect: settings.json's relay.url, the default when absent, none when "" (off). */
export function relayUrlOf(data: SettingsData, fallback: string | null = DEFAULT_RELAY_URL): string | undefined {
  const url = data.relay?.url;
  return url === undefined ? (fallback ?? undefined) : url || undefined;
}

export const CHECK_IN_DEFAULTS: CheckInSettings = { enabled: true, startHour: 7, endHour: 22, everyHours: 2 };
export const PROACTIVE_DEFAULTS: ProactiveSettings = { enabled: true, perDay: 3 };

/** What's wrong with a settings.json text, or [] when it's fine. */
export function checkSettings(text: string): string[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return [`not JSON: ${(err as Error).message}`];
  }
  const errors = [...Value.Errors(SettingsSchema, data)].map((e) => `${e.path || "/"}: ${e.message}`);
  if (errors.length) return errors;
  const c = { ...CHECK_IN_DEFAULTS, ...(data as SettingsData).checkIn };
  if (c.startHour >= c.endHour) return ["/checkIn: startHour has to be before endHour"];
  const tz = (data as SettingsData).timeZone;
  if (tz !== undefined && !isValidTimeZone(tz)) return [`/timeZone: "${tz}" isn't a time zone (IANA, e.g. Europe/Rome)`];
  return [];
}

const log = logger("settings");

/**
 * Where a gateway (or an organization's admin) delivers its policy: `defaults` are starting
 * values the person can change, `enforced` are locked. Same shape as settings.json, any subset. `test`
 * (staging only) is the test mode the cloud's `place` writes in a staging run.
 */
export const POLICY_FILE = "/run/krewbot/policy.json";

const Seconds = (description: string) => Type.Integer({ minimum: 1, maximum: 86_400, description });

/**
 * Test mode: never in settings.json, only in a policy whose gateway.url is staging's or
 * local (testModeRefusal). Each duration replaces the production one; absent ones stay as in production.
 */
export const PolicyTestSchema = Type.Object(
  {
    scriptedModel: Type.Optional(
      Type.Boolean({
        description:
          "Chat turns go to the scripted model on this machine, through the real key proxy and engine; a message's <krewbot-test-replies>[…]</krewbot-test-replies> are its replies (Reply objects, one per model call)",
      }),
    ),
    idleSeconds: Type.Optional(Seconds("Replaces gateway.idleMinutes: nothing running this long, the machine asks to be suspended")),
    heartbeatSeconds: Type.Optional(Seconds("Replaces the 60 s heartbeat")),
    procStatFile: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 512,
        description: "Reads the CPU times (steal: the browser machine's throttle signal) from this file instead of /proc/stat",
      }),
    ),
    upReportRetrySeconds: Type.Optional(
      Seconds("Replaces the device list's (up report's) first retry, 30 s; it doubles up to 20 times this"),
    ),
    checkInEveryMinutes: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 720,
        description:
          "Check-in slots every this many minutes within the day window instead of checkIn.everyHours, with no hosted spread; the day's first is still the morning pass, the news pass still follows it",
      }),
    ),
  },
  { additionalProperties: false },
);
export type PolicyTest = Static<typeof PolicyTestSchema>;

interface Policy {
  defaults?: Record<string, unknown>;
  enforced?: Record<string, unknown>;
  test?: PolicyTest;
}

/**
 * Why a policy's test mode is refused, or undefined when it's allowed: only a machine whose gateway is
 * staging's (its host names staging) or on this machine, so a production machine never runs in test mode.
 */
export function testModeRefusal(gatewayUrl: string | undefined): string | undefined {
  let host: string;
  try {
    host = new URL(gatewayUrl ?? "").hostname;
  } catch {
    return "test mode needs the policy's gateway.url";
  }
  if (host.includes("staging") || ["localhost", "127.0.0.1", "[::1]"].includes(host)) return undefined;
  return `test mode is only for staging: gateway.url's host (${host}) isn't staging's or local`;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** `over` laid over `base`: objects merge key by key, anything else replaces. */
function overlay(base: unknown, over: unknown): unknown {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : structuredClone(over);
  const out: Obj = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = overlay(base[k], v);
  return out;
}

/** The dotted paths of `enforced` whose values differ in `data` ("relay.url"). */
function changedEnforced(data: unknown, enforced: unknown, path = ""): string[] {
  if (!isObj(enforced)) return JSON.stringify(data) === JSON.stringify(enforced) ? [] : [path];
  return Object.entries(enforced).flatMap(([k, v]) => changedEnforced(isObj(data) ? data[k] : undefined, v, path ? `${path}.${k}` : k));
}

/** `data` without the enforced paths: they're never written to settings.json. */
function withoutEnforced(data: unknown, enforced: unknown): unknown {
  if (!isObj(data) || !isObj(enforced)) return data;
  const out: Obj = { ...data };
  for (const [k, v] of Object.entries(enforced)) {
    if (!isObj(v)) delete out[k];
    else {
      const rest = withoutEnforced(out[k], v);
      if (isObj(rest) && Object.keys(rest).length === 0) delete out[k];
      else out[k] = rest;
    }
  }
  return out;
}

/** `edited`: the change came from outside the server (a person or an agent editing the file). */
type Listener = (next: SettingsData, previous: SettingsData, edited: boolean) => void;

export class SettingsFile {
  private data: SettingsData = {};
  private text = "";
  private readonly policy: Policy;
  /** The policy's test mode (staging only, checked at start); undefined in production. */
  readonly test?: PolicyTest;
  private watcher?: FSWatcher;
  private timer?: ReturnType<typeof setTimeout>;
  private listeners = new Set<Listener>();

  /** `policyPath`: the policy file, if one is there; its values are applied around the person's. */
  constructor(
    readonly path: string,
    policyPath = POLICY_FILE,
  ) {
    this.policy = readPolicy(policyPath);
    this.data = this.effective({});
    this.test = this.policy.test;
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const text = retire(path, readFileSync(path, "utf8"));
      const errors = this.check(text);
      // A broken file at start: run on defaults rather than not at all, and say what's wrong.
      if (errors.length) log.error("settings.json is invalid; using defaults until it's fixed", { path, errors });
      else this.accept(text);
    }
  }

  /** No settings.json yet, or the one there was accepted (false: it was invalid at start, defaults are in effect). */
  get usable(): boolean {
    return !existsSync(this.path) || this.text !== "";
  }

  /** The settings in effect: policy defaults, then settings.json, then what the policy enforces. */
  get value(): SettingsData {
    return this.data;
  }

  /** What the policy enforces, as it gives it. */
  get enforced(): Record<string, unknown> | undefined {
    return this.policy.enforced;
  }

  /** The dotted paths the policy locks ("relay.url"): shown as managed, refused when written. */
  get enforcedPaths(): string[] {
    return changedEnforced(undefined, this.policy.enforced ?? {});
  }

  /** Changes the settings and writes the file (atomically: a reader never sees half a file). */
  update(change: (draft: SettingsData) => void): void {
    const draft = structuredClone(this.data);
    change(draft);
    const locked = changedEnforced(draft, this.policy.enforced ?? {});
    if (locked.length) throw new Error(`${locked.join(", ")}: managed by the policy, can't be changed here`);
    const text = `${JSON.stringify(withoutEnforced(draft, this.policy.enforced ?? {}), null, 2)}\n`;
    const errors = checkSettings(JSON.stringify(this.effective(JSON.parse(text))));
    if (errors.length) throw new Error(errors.join("; "));
    const tmp = join(dirname(this.path), `.${basename(this.path)}.tmp`);
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, this.path);
    this.apply(text, false);
  }

  /** Follows edits made by hand or by an agent. Watches the folder: editors replace the file. */
  watch(): void {
    if (this.watcher) return;
    this.watcher = watch(dirname(this.path), (_event, name) => {
      if (name !== basename(this.path)) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.reload(), 100);
    });
  }

  /** Reads the file again; a bad edit is refused and the last good settings stay. */
  reload(): void {
    if (!existsSync(this.path)) return;
    const text = readFileSync(this.path, "utf8");
    if (text === this.text) return;
    const errors = this.check(text);
    if (errors.length) {
      log.error("settings.json edit refused; the last good settings stay in effect", { errors });
      return;
    }
    this.apply(text, true);
    log.info("settings.json changed");
  }

  onChange(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.watcher?.close();
    this.watcher = undefined;
  }

  /** A settings.json text checked with the policy around it. */
  private check(text: string): string[] {
    const own = checkSettings(text);
    if (own.length) return own;
    return checkSettings(JSON.stringify(this.effective(JSON.parse(text))));
  }

  private effective(own: unknown): SettingsData {
    return overlay(overlay(this.policy.defaults ?? {}, own), this.policy.enforced ?? {}) as SettingsData;
  }

  private accept(text: string) {
    this.text = text;
    this.data = this.effective(JSON.parse(text));
  }

  private apply(text: string, edited: boolean) {
    if (text === this.text) return;
    const previous = this.data;
    this.accept(text);
    for (const l of this.listeners) l(this.data, previous, edited);
  }
}

function readPolicy(path: string): Policy {
  if (!existsSync(path)) return {};
  try {
    const p = JSON.parse(readFileSync(path, "utf8")) as Policy;
    if (!isObj(p) || (p.defaults !== undefined && !isObj(p.defaults)) || (p.enforced !== undefined && !isObj(p.enforced)))
      throw new Error("expected {defaults?, enforced?, test?}");
    for (const part of [p.defaults, p.enforced]) {
      const errors = part ? checkSettings(JSON.stringify(part)) : [];
      if (errors.length) throw new Error(errors.join("; "));
    }
    if (p.test !== undefined) {
      const errors = [...Value.Errors(PolicyTestSchema, p.test)].map((e) => `/test${e.path}: ${e.message}`);
      if (errors.length) throw new Error(errors.join("; "));
      const refused = testModeRefusal((p.enforced?.gateway as { url?: string } | undefined)?.url);
      if (refused) throw new Error(refused);
    }
    return p;
  } catch (err) {
    // A policy that can't be applied is a broken deployment, not something to run past.
    throw new Error(`The policy file ${path} is invalid: ${(err as Error).message}`, { cause: err });
  }
}
