// Client → server JSON-RPC methods: the params the server validates on every request, and the result it
// returns. Together with models.ts and events.ts this is the whole contract between server and apps.
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { EventEnvelope } from "./events.ts";
import { PairRelayRoute, PublicJwk } from "./http.ts";
import {
  BugReportContents,
  MemoryPageEntry,
  SystemFile,
  SystemFileContent,
  MemoryPageInfo,
  MemoryPageName,
  Account,
  Connection,
  ConnectionId,
  PermissionValue,
  DirectoryApp,
  AppField,
  Appearance,
  VoiceSettings,
  BrowserSettings,
  AlwaysChoice,
  Approval,
  Chat,
  Worker,
  CheckInSettings,
  ProactiveSettings,
  Device,
  MaxDevices,
  FeedInterest,
  NotedPromise,
  FeedPost,
  Idea,
  Friend,
  FriendConversation,
  FriendMessage,
  FriendSharing,
  MigrationStatus,
  Id,
  LibraryItem,
  Space,
  Message,
  ProviderId,
  Schedule,
  SearchHit,
  ServerInfo,
  Skill,
  TailscaleState,
  TrackingItem,
  TrainingCover,
  TrainingState,
  TrackingTidy,
  VaultEntry,
  Connector,
  BrowserInfo,
  Cookie,
  SiteLoginProfile,
  CookieBrowser,
  MacAccessKind,
  MacPermission,
  PowerSettings,
} from "./models.ts";

const MailServer = Type.Object({
  host: Type.String({ minLength: 1, maxLength: 253 }),
  port: Type.Integer({ minimum: 1, maximum: 65535 }),
  secure: Type.Boolean({ description: "TLS from the start (993/465); false: STARTTLS, required (no login in the clear)" }),
});
const Empty = Type.Object({});
const JoinedVia = Type.Union([Type.Literal("account"), Type.Literal("invite"), Type.Literal("code-grant"), Type.Literal("host")]);
/** The KrewBot account at this assistant (the cloud's account protocol): hosted only. */
const AccountStatus = Type.Object({
  /** This assistant's public key. */
  publicJwk: PublicJwk,
  owner: Type.Optional(
    Type.Object({
      oh: Type.String(),
      root: Type.Optional(Type.String()),
      setAt: Type.Optional(Type.Integer()),
      hosted: Type.Optional(Type.Literal(true)),
      autoJoin: Type.Boolean(),
    }),
  ),
  /** The Apple accounts of its guest devices, whose logs are read for their sign-outs. */
  guests: Type.Array(Type.Object({ oh: Type.String(), grantedAt: Type.Integer() })),
  devices: Type.Array(
    Type.Object({
      deviceId: Type.String(),
      name: Type.String(),
      oh: Type.String(),
      joinedVia: JoinedVia,
      joinIat: Type.Optional(Type.Integer()),
    }),
  ),
  log: Type.Array(Type.Object({ oh: Type.String(), cursor: Type.Optional(Type.String()), syncedAt: Type.Optional(Type.Integer()) })),
  /** Dated removals kept. */
  removed: Type.Integer({ minimum: 0 }),
});
/** An accounts service's answer as the app got it (the cloud's protocol): its HTTP status and body. */
const AccountAnswer = Type.Object({
  status: Type.Integer({ minimum: 0, maximum: 599, description: "0: the app couldn't reach it" }),
  body: Type.Record(Type.String(), Type.Unknown()),
});
/** The move request this server signed, for the app to send to its accounts service with its token. */
const CloudMoveSend = Type.Object({
  move: Type.String({ description: "The lm-move, signed by this assistant's key" }),
  key: Type.Record(Type.String(), Type.Unknown(), { description: "The one-time public JWK the answer is encrypted to" }),
});
const CloudMoveStep = Type.Object({ status: MigrationStatus, send: Type.Optional(CloudMoveSend) });
/** The server's passcode, for critical actions (design §17). The CLI on the host may leave it out. */
const Pass = Type.Optional(Type.String({ pattern: "^[0-9]{4}$", description: "The 4-digit passcode (critical actions)" }));
const Ok = Type.Object({ ok: Type.Literal(true) });
const ModelUsage = Type.Object({
  engine: Type.String(),
  model: Type.String(),
  /** The model's name, where KrewBot knows it ("Claude Opus 5.5"). */
  name: Type.Optional(Type.String()),
  input: Type.Integer({ minimum: 0 }),
  output: Type.Integer({ minimum: 0 }),
  cacheRead: Type.Integer({ minimum: 0 }),
  cacheWrite: Type.Integer({ minimum: 0 }),
});
/** What friend sessions used over a period: tokens and how many runs (no models: a summary line). */
const FriendsUsage = Type.Object({
  input: Type.Integer({ minimum: 0 }),
  output: Type.Integer({ minimum: 0 }),
  cacheRead: Type.Integer({ minimum: 0 }),
  cacheWrite: Type.Integer({ minimum: 0 }),
  runs: Type.Integer({ minimum: 0 }),
});

/** This assistant and the relay (relay.*): its ID there, and how it was registered. */
const RelayStatus = Type.Object({
  url: Type.Optional(Type.String()),
  aid: Type.String({ minLength: 43, maxLength: 43 }),
  /** The KrewBot accounts service this server uses (settings.json cloud.url): the apps sign in there. */
  cloudUrl: Type.Optional(Type.String()),
  /** Registered by the Mac app's DeviceCheck token (design §4, "Device attestation"). */
  registeredBy: Type.Optional(Type.Literal("device")),
  /** The link to the relay: off (no relay set), connecting, ready, or error (with why; it retries). */
  link: Type.Union([Type.Literal("off"), Type.Literal("connecting"), Type.Literal("ready"), Type.Literal("error")]),
  linkError: Type.Optional(Type.String()),
  /** A gateway hosts this assistant and registered it on the relay. */
  hosted: Type.Optional(Type.Boolean()),
  /** Not joined yet: the published Mac app running it joins it by itself; no join step unless that fails. */
  byDevice: Type.Optional(Type.Boolean()),
  /** The assistant's lm-attest: its kind and expiry (seconds). */
  attest: Type.Optional(
    Type.Object({
      kind: Type.Union([Type.Literal("devicecheck"), Type.Literal("email"), Type.Literal("gateway")]),
      exp: Type.Integer(),
    }),
  ),
  /**
   * Waiting after a failed join or attestation: until when (seconds) and why (the relay's code; `device_banned`:
   * this Mac is banned and may not join by email; `apple_unavailable` / `identity_pool_full`: it finishes by
   * itself).
   */
  retry: Type.Optional(Type.Object({ at: Type.Integer(), error: Type.String() })),
  /**
   * The relay's device cap, as it said when the assistant last linked: the apps stop before pairing a
   * device of a kind that's full. Absent: the relay keeps no cap (or this assistant isn't on one).
   */
  maxDevices: Type.Optional(MaxDevices),
});
const Info = Type.Object({ info: ServerInfo });

const SignInProvider = Type.Union([Type.Literal("claude-subscription"), Type.Literal("chatgpt-subscription")]);
/** Where a subscription sign-in is (runtime/sign-in.ts). The token itself never leaves the server. */
const SignInState = Type.Union([
  Type.Object({
    phase: Type.Literal("waiting"),
    url: Type.String({ description: "The page to sign in on (already open in the browser on the server's Mac)" }),
    userCode: Type.Optional(Type.String({ description: "A code to type on that page (ChatGPT, from another device)" })),
    canPasteCode: Type.Boolean({ description: "The page shows a code to paste back (settings.signIn.code)" }),
  }),
  Type.Object({ phase: Type.Literal("done"), provider: SignInProvider, model: Type.Optional(Type.String()) }),
  Type.Object({ phase: Type.Literal("failed"), error: Type.String() }),
]);
const PromiseList = Type.Object({
  promises: Type.Array(NotedPromise),
  mail: Type.Optional(
    Type.Boolean({ description: "Found in mail; absent where there's no such switch (a guest's device, or not on this KrewBot)" }),
  ),
  texts: Type.Optional(
    Type.Boolean({ description: "Found in the owner's texts; absent where there's no such switch, and while others use the assistant" }),
  ),
  textsLookedAt: Type.Optional(Type.Integer({ description: "When a look last saw all there was (ms); absent before the first one" })),
});
const one = <K extends string, T extends TSchema>(key: K, schema: T) => Type.Object({ [key]: schema } as { [P in K]: T });
const list = <K extends string, T extends TSchema>(key: K, schema: T) =>
  Type.Object({ [key]: Type.Array(schema) } as { [P in K]: ReturnType<typeof Type.Array<T>> });

const ActivityAddress = Type.Optional(
  Type.Object({
    token: Type.String({ pattern: "^[0-9a-f]{32,400}$" }),
    topic: Type.String({ minLength: 1, maxLength: 200 }),
    environment: Type.Union([Type.Literal("sandbox"), Type.Literal("production")]),
    grant: Type.Optional(Type.String({ maxLength: 8192 })),
  }),
);

export const Methods = {
  "server.info": { params: Empty, result: ServerInfo },
  /** Erase everything (design §17): wipes all the server's data, then it starts again empty. Critical. */
  "server.erase": {
    params: Type.Object({
      passcode: Pass,
      confirm: Type.Optional(
        Type.String({ maxLength: 50, description: 'The word the user typed to confirm: only "erase" erases (decision 12)' }),
      ),
    }),
    result: Ok,
  },
  "sync.since": {
    params: Type.Object({ seq: Type.Integer({ minimum: 0 }) }),
    result: Type.Object({ events: Type.Array(EventEnvelope), resync: Type.Boolean(), seq: Type.Integer({ minimum: 0 }) }),
  },

  "chats.list": { params: Type.Object({ includeArchived: Type.Optional(Type.Boolean()) }), result: list("chats", Chat) },
  "chats.create": { params: Type.Object({ title: Type.Optional(Type.String({ maxLength: 200 })) }), result: one("chat", Chat) },
  "chats.rename": { params: Type.Object({ chatId: Id, title: Type.String({ minLength: 1, maxLength: 200 }) }), result: one("chat", Chat) },
  "chats.archive": { params: Type.Object({ chatId: Id, archived: Type.Boolean() }), result: one("chat", Chat) },
  "chats.delete": { params: Type.Object({ chatId: Id }), result: Ok },
  "chats.markRead": { params: Type.Object({ chatId: Id, through: Type.Optional(Id) }), result: one("chat", Chat) },
  /**
   * Start fresh in the main chat: its reply under way stops, and its next turn starts a new engine session with
   * nothing carried over (no summary). A started_fresh divider marks the place; the messages stay, in search too.
   * Memory, workers and schedules are untouched. Refused while the chat's workers run (they report to its session).
   */
  "chats.startFresh": { params: Empty, result: Ok },
  /** The workers list (the apps show running ones in their chat): running workers, then those that ended in the last day; newest first. */
  "workers.list": { params: Empty, result: list("workers", Worker) },
  /** Stop on a worker's row: ends that worker only. */
  "workers.stop": { params: Type.Object({ id: Id }), result: Ok },
  "workers.watch": {
    params: Type.Object(
      { id: Type.Optional(Id) },
      { description: "The worker whose transcript this connection has open: its live typing comes only there; none: closed" },
    ),
    result: Ok,
  },
  /** "Not now" on a request card: it's done and declined on every device, and the agent is told. */
  "cards.decline": { params: Type.Object({ messageId: Id }), result: one("message", Message) },
  /** Retry on a stuck card: the card is done, and the agent is asked to try the stopped task again. */
  "cards.retry": { params: Type.Object({ messageId: Id }), result: one("message", Message) },
  "bugReport.send": {
    params: Type.Object({
      messageId: Id,
      note: Type.Optional(Type.String({ maxLength: 2000, description: "The user's own words, sent with the report" })),
    }),
    result: one("message", Message),
  },
  /** "See what's sent" on an open bug report card: what Send would send now, masked (the note aside). */
  "bugReport.preview": { params: Type.Object({ messageId: Id }), result: one("report", BugReportContents) },

  "messages.list": {
    params: Type.Object({
      chatId: Id,
      before: Type.Optional(Id),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    }),
    result: Type.Object({ messages: Type.Array(Message), hasMore: Type.Boolean() }),
  },
  "messages.send": {
    params: Type.Object({
      chatId: Id,
      text: Type.String({ maxLength: 100_000 }),
      attachmentIds: Type.Optional(Type.Array(Id, { maxItems: 20 })),
      timeZone: Type.Optional(Type.String({ maxLength: 64 })),
      /** The app's own ID for this message: sending again with the same one returns the first, adds nothing. */
      clientMsgId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      /** "call": said on a voice call (alpha voiceCalls; ignored while it's off), so the reply is spoken. */
      via: Type.Optional(Type.Literal("call")),
    }),
    result: one("message", Message),
  },
  "session.ongoingWork": {
    params: Type.Object({ address: ActivityAddress }),
    result: Type.Object({ chatId: Type.Optional(Id) }),
  },
  /** The person opened the app from this message's notification: one it sent without being asked counts as noticed. */
  "messages.tapped": { params: Type.Object({ messageId: Id }), result: Ok },
  /**
   * For the app's daily usage counts, where the person shares them: how many messages went out unasked since `since`
   * (when this device began sharing), and how many were answered or opened. Each is handed out once.
   */
  "messages.takeUnaskedCounts": {
    params: Type.Object({ since: Type.Number() }),
    result: Type.Object({ delivered: Type.Integer({ minimum: 0 }), noticed: Type.Integer({ minimum: 0 }) }),
  },
  "messages.activity": {
    params: Type.Object({
      messageId: Id,
      address: ActivityAddress,
    }),
    result: Type.Object({
      phase: Type.Union([Type.Literal("working"), Type.Literal("tools"), Type.Literal("writing"), Type.Literal("inactive")]),
    }),
  },
  "turn.cancel": { params: Type.Object({ chatId: Id }), result: Type.Object({ cancelled: Type.Boolean() }) },

  "search.query": { params: Type.Object({ q: Type.String({ minLength: 1, maxLength: 500 }) }), result: list("hits", SearchHit) },

  "approvals.list": { params: Type.Object({ status: Type.Optional(Type.Literal("pending")) }), result: list("approvals", Approval) },
  "approvals.decide": {
    params: Type.Object({
      id: Type.Integer(),
      decision: Type.Union([Type.Literal("approve"), Type.Literal("reject")]),
      passcode: Pass,
      fullAccess: Type.Optional(
        Type.Boolean({ description: "Approve by turning full access on (only where the approval offersFullAccess)" }),
      ),
      always: Type.Optional(
        Type.Boolean({ description: "Always allow: this kind and scope stop asking (only where the approval offersAlways)" }),
      ),
      text: Type.Optional(Type.String({ minLength: 1, maxLength: 4000, description: "An editable card (draft): what to send instead" })),
      details: Type.Optional(
        Type.Boolean({ description: "Approve and let this form's details go to any site (only where the approval offersDetails)" }),
      ),
      answerId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 64,
          description: "The device's own ID for this answer, so it can be withdrawn (approvals.withdraw) if it's slow to arrive",
        }),
      ),
    }),
    result: one("approval", Approval),
  },
  /**
   * Withdraw an answer sent with answerId that the device stopped waiting for (a voice call gives up after 15 s): an
   * approvals.decide carrying it that arrives from now on is refused, so it never takes effect. The approval as it
   * stands: still pending means the answer didn't and won't count; decided means it (or another) already did.
   */
  "approvals.withdraw": {
    params: Type.Object({ id: Type.Integer(), answerId: Type.String({ minLength: 1, maxLength: 64 }) }),
    result: one("approval", Approval),
  },
  /**
   * Try again on a card that expired because its page closed (offersRetry): the agent is asked to redo that step,
   * which opens a fresh page and asks for a new approval. Once per card.
   */
  "approvals.retry": { params: Type.Object({ id: Type.Integer() }), result: one("approval", Approval) },
  /** The user's Always choices (Settings → Privacy & Security, "Set to Always by you"). */
  "always.list": { params: Empty, result: list("always", AlwaysChoice) },
  /** "Back to Ask": only the user, from Settings; no tool can. */
  "always.backToAsk": { params: Type.Object({ kind: Type.String(), scope: Type.String() }), result: list("always", AlwaysChoice) },

  "schedules.list": { params: Empty, result: list("schedules", Schedule) },
  /** A task's runs, one going now too, newest first; `before`: the last run of the page before. */
  "schedules.runs": {
    params: Type.Object({ id: Id, before: Type.Optional(Id), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }),
    result: Type.Object({ runs: Type.Array(Worker), hasMore: Type.Boolean() }),
  },
  "schedules.setPaused": { params: Type.Object({ id: Id, paused: Type.Boolean() }), result: one("schedule", Schedule) },
  "schedules.delete": { params: Type.Object({ id: Id }), result: Ok },
  "schedules.runNow": { params: Type.Object({ id: Id }), result: Ok },
  "schedules.markSeen": { params: Type.Object({ id: Id }), result: one("schedule", Schedule) },

  "tracking.list": {
    params: Empty,
    result: Type.Object({
      items: Type.Array(TrackingItem),
      tidy: Type.Optional(TrackingTidy),
      groups: Type.Optional(Type.Boolean({ description: "Always true from a server with the account notices, tidying and closed items" })),
    }),
  },
  /** Closed in the last 30 days, newest first; `tracking.setDone` with done false brings one back. */
  "tracking.closed": { params: Empty, result: list("items", TrackingItem) },
  "tracking.answerNotice": {
    params: Type.Object({ id: Id, noticeId: Id, mine: Type.Boolean() }),
    result: one("item", TrackingItem),
  },
  /** `close`: those to close. `keep`: the others of the question, as the person saw it; they aren't asked about again. */
  "tracking.answerTidy": {
    params: Type.Object({ kind: TrackingTidy.properties.kind, close: Type.Array(Id), keep: Type.Array(Id) }),
    result: list("items", TrackingItem),
  },
  "tracking.setDone": { params: Type.Object({ id: Id, done: Type.Boolean() }), result: one("item", TrackingItem) },
  "tracking.snooze": { params: Type.Object({ id: Id, until: Type.Integer() }), result: one("item", TrackingItem) },
  "tracking.dismiss": { params: Type.Object({ id: Id }), result: one("item", TrackingItem) },

  /** The owner's only: a guest's device gets none. Open ones by day, then those closed in the last 30 days. */
  "promises.list": { params: Empty, result: PromiseList },
  /** Whether they're found in mail (settings.json promises.mail). The owner's only; off, the ones from mail go. */
  "promises.setFinding": {
    params: Type.Object({ mail: Type.Optional(Type.Boolean()), texts: Type.Optional(Type.Boolean()) }),
    result: PromiseList,
  },
  /** The answer to a training card, kept for its provider (settings.json training). The owner's only. */
  "training.answer": { params: Type.Object({ messageId: Id, allow: Type.Boolean() }), result: one("message", Message) },
  /**
   * What the switch in Settings shows. The owner's only. An app asks once it's connected: from the first time on, mail, calendars and
   * Drive files are held back from a provider that may train on them until the card is answered.
   */
  "training.state": { params: Empty, result: TrainingState },
  /** One answer for what the switch named when it was shown (`covers`): something connected since isn't in it. */
  "training.set": { params: Type.Object({ allow: Type.Boolean(), covers: Type.Array(TrainingCover) }), result: TrainingState },
  /** `done` false brings a closed one back. */
  "promises.setDone": { params: Type.Object({ id: Id, done: Type.Boolean() }), result: one("promise", NotedPromise) },
  "promises.remove": { params: Type.Object({ id: Id }), result: one("promise", NotedPromise) },

  "feed.list": {
    params: Empty,
    result: Type.Object({
      posts: Type.Array(FeedPost, { description: "Active posts, newest first" }),
      lastSeenAt: Type.Optional(Type.Integer({ description: 'Where the "New" divider goes' })),
    }),
  },
  "feed.markSeen": { params: Empty, result: Type.Object({ lastSeenAt: Type.Integer() }) },
  "feed.hide": { params: Type.Object({ id: Id }), result: one("post", FeedPost) },
  "feed.lessLikeThis": { params: Type.Object({ id: Id }), result: one("post", FeedPost) },
  "feed.track": { params: Type.Object({ id: Id }), result: Type.Object({ post: FeedPost, item: TrackingItem }) },

  /** "What I look for" on top of the Feed: what the daily news searches for. Each answers with the list as it is now. */
  "feed.interests": { params: Empty, result: list("interests", FeedInterest) },
  "feed.addInterest": {
    params: Type.Object({ text: Type.String({ minLength: 1, maxLength: 200 }) }),
    result: list("interests", FeedInterest),
  },
  "feed.removeInterest": { params: Type.Object({ id: Id }), result: list("interests", FeedInterest) },

  /** Ideas (ideas.md). */
  "ideas.list": {
    params: Empty,
    result: Type.Object({
      ideas: Type.Array(Idea, {
        description:
          "Live personal ideas (newest first), then the catalog in its order, without dismissed ones or ones that need what isn't set up",
      }),
    }),
  },
  /** Let's do it: "Let's do it: <title>" in the main chat (with ideaId); the turn gets the idea's instructions. */
  "ideas.start": {
    params: Type.Object({
      id: Id,
      skipParts: Type.Optional(
        Type.Array(Type.Integer({ minimum: 0, maximum: 3 }), { maxItems: 4, description: "Parts the user unticked, by index" }),
      ),
    }),
    result: Type.Object({ idea: Idea, chatId: Id, message: Message }),
  },
  "ideas.feedback": { params: Type.Object({ id: Id, feedback: Type.Literal("more") }), result: one("idea", Idea) },
  /** Not interested; called again with a reason or a few words, it only records them. */
  "ideas.dismiss": {
    params: Type.Object({
      id: Id,
      reason: Type.Optional(
        Type.Union([
          Type.Literal("not_relevant"),
          Type.Literal("repetitive"),
          Type.Literal("too_specific"),
          Type.Literal("dislike"),
          Type.Literal("hide"),
        ]),
      ),
      text: Type.Optional(Type.String({ maxLength: 500 })),
    }),
    result: one("idea", Idea),
  },

  "accounts.list": { params: Empty, result: Type.Object({ accounts: Type.Array(Account) }) },
  "accounts.remove": { params: Type.Object({ id: Id, passcode: Pass }), result: Ok },
  /** Mail (and calendars) over IMAP/SMTP and CalDAV with an app-specific password (decisions of 2026-11-08). */
  "accounts.connectMail": {
    params: Type.Object({
      email: Type.String({ minLength: 3, maxLength: 320 }),
      password: Type.String({ minLength: 1, maxLength: 500, description: "An app-specific password" }),
      preset: Type.Optional(Type.Union([Type.Literal("icloud"), Type.Literal("yahoo")])),
      /** "Other": the servers, when there's no preset. */
      servers: Type.Optional(
        Type.Object({
          imap: MailServer,
          smtp: MailServer,
          caldav: Type.Optional(Type.String({ maxLength: 500, description: "CalDAV server URL; absent: mail only" })),
        }),
      ),
      username: Type.Optional(Type.String({ maxLength: 320, description: "Default: the email address" })),
    }),
    result: one("account", Account),
  },

  "library.list": { params: Empty, result: list("items", LibraryItem) },
  /** Spaces (design §16, decisions of 2026-11-08). */
  "spaces.list": { params: Empty, result: list("spaces", Space) },
  "spaces.get": {
    params: Type.Object({ name: Type.String({ maxLength: 48 }) }),
    result: Type.Object({
      space: Space,
      html: Type.String(),
      state: Type.Union([Type.String(), Type.Null()], { description: "What the page saved (JSON text), or null" }),
    }),
  },
  "spaces.saveState": {
    params: Type.Object({
      name: Type.String({ maxLength: 48 }),
      state: Type.String({ maxLength: 262144, description: "JSON text from window.krewbot.save" }),
    }),
    result: one("space", Space),
  },
  "spaces.setPinned": {
    params: Type.Object({ name: Type.String({ maxLength: 48 }), pinned: Type.Boolean() }),
    result: one("space", Space),
  },
  "spaces.delete": { params: Type.Object({ name: Type.String({ maxLength: 48 }) }), result: Ok },
  /** Friends: other people's assistants (docs/localmuse/friends.md). */
  "friends.list": { params: Empty, result: list("friends", Friend) },
  "friends.createInvite": {
    params: Type.Object({ label: Type.String({ minLength: 1, maxLength: 80, description: "Who it's for: they're listed under this" }) }),
    result: Type.Object({
      link: Type.String({ description: "krewbot://friend?…, for a QR code or a message" }),
      expiresAt: Type.Integer(),
    }),
  },
  "friends.useInvite": { params: Type.Object({ link: Type.String({ maxLength: 4096 }) }), result: Type.Object({ friend: Friend }) },
  "friends.invites": {
    params: Empty,
    result: list(
      "invites",
      Type.Object(
        { id: Type.String(), label: Type.String(), createdAt: Type.Integer(), expiresAt: Type.Integer() },
        { description: "An invite of yours nobody has opened yet (friends.md, 2026-11-27); id: to cancel it" },
      ),
    ),
  },
  "friends.cancelInvite": {
    params: Type.Object({ id: Type.String({ maxLength: 128 }) }),
    result: Ok,
  },
  "friends.rename": {
    params: Type.Object({ friendId: Type.String({ maxLength: 64 }), name: Type.String({ minLength: 1, maxLength: 80 }) }),
    result: Type.Object({ friend: Friend }),
  },
  "friends.remove": { params: Type.Object({ friendId: Type.String({ maxLength: 64 }) }), result: Ok },
  "friends.setSharing": {
    params: Type.Object({
      friendId: Type.String({ maxLength: 64 }),
      sharing: FriendSharing,
    }),
    result: Type.Object({ friend: Friend }),
  },
  "friends.ask": {
    params: Type.Object({
      friendId: Type.String({ maxLength: 64 }),
      message: Type.String({ minLength: 1, maxLength: 4000, description: "What to find out (e.g. from a Feed suggestion, edited)" }),
    }),
    result: Type.Object({ conversation: FriendConversation }),
  },
  "friends.conversations": {
    params: Type.Object({ friendId: Type.String({ maxLength: 64 }) }),
    result: list("conversations", FriendConversation),
  },
  "friends.messages": {
    params: Type.Object({
      friendId: Type.String({ maxLength: 64 }),
      conversationId: Type.Optional(Type.String({ maxLength: 64, description: "Only this conversation (a side chat)" })),
      before: Type.Optional(Type.Integer({ description: "Older than this time (ms): the next page back" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
    }),
    result: list("messages", FriendMessage),
  },
  "skills.list": { params: Empty, result: list("skills", Skill) },
  "skills.setEnabled": {
    params: Type.Object({ name: Type.String({ minLength: 1, maxLength: 64 }), enabled: Type.Boolean() }),
    result: list("skills", Skill),
  },
  "skills.remove": { params: Type.Object({ name: Type.String({ minLength: 1, maxLength: 64 }) }), result: list("skills", Skill) },
  "skills.undo": {
    params: Type.Object({ messageId: Id }),
    result: Type.Object({ message: Message }),
  },
  "vault.list": { params: Empty, result: list("entries", VaultEntry) },
  "vault.set": {
    params: Type.Object({
      name: Type.String({ minLength: 1, maxLength: 64 }),
      kind: Type.Union([Type.Literal("login"), Type.Literal("secret")]),
      site: Type.Optional(Type.String({ maxLength: 200 })),
      value: Type.Optional(Type.String({ maxLength: 10_000, description: "secret" })),
      username: Type.Optional(Type.String({ maxLength: 500, description: "login" })),
      password: Type.Optional(Type.String({ maxLength: 10_000, description: "login" })),
      messageId: Type.Optional(Type.String({ description: "Saved from the agent's request card in a chat: marks that card done" })),
    }),
    result: list("entries", VaultEntry),
  },
  "vault.remove": { params: Type.Object({ name: Type.String({ minLength: 1, maxLength: 64 }) }), result: list("entries", VaultEntry) },
  /** The built-in connections (Settings → Connections): Apple apps on the Mac and the accounts' services. */
  "connections.list": { params: Empty, result: list("connections", Connection) },
  "connections.setPermission": {
    params: Type.Object({ id: ConnectionId, permission: Type.String({ minLength: 1, maxLength: 40 }), value: PermissionValue }),
    result: one("connection", Connection),
  },
  /** Apple apps: on or off (macOS's own permission is asked on the Mac). */
  "connections.setEnabled": { params: Type.Object({ id: ConnectionId, enabled: Type.Boolean() }), result: one("connection", Connection) },
  /** Takes an account out of one connection; an account left in none is disconnected (its tokens deleted). */
  "connections.removeAccount": {
    params: Type.Object({ id: ConnectionId, accountId: Id, passcode: Pass }),
    result: one("connection", Connection),
  },
  /** Takes every account out (Apple apps: turns it off). */
  "connections.disconnect": { params: Type.Object({ id: ConnectionId, passcode: Pass }), result: one("connection", Connection) },
  "connectors.list": { params: Empty, result: list("connectors", Connector) },
  "connectors.add": {
    params: Type.Object({
      url: Type.String({ minLength: 8, maxLength: 2000 }),
      name: Type.Optional(Type.String({ maxLength: 40 })),
      clientId: Type.Optional(Type.String({ maxLength: 500, description: "For servers without dynamic client registration" })),
      clientSecret: Type.Optional(Type.String({ maxLength: 2000 })),
      messageId: Type.Optional(Type.String({ description: "Added from the agent's request card: marks that card done" })),
      untested: Type.Optional(Type.Boolean({ description: "From a registry search (design §15): all its tools start at Ask" })),
    }),
    result: Type.Object({
      connector: Connector,
      authUrl: Type.Optional(Type.String({ description: "Open this to sign in; it returns to krewbot://oauth/callback" })),
    }),
  },
  "connectors.signIn": {
    params: Type.Object({ id: Id }),
    result: Type.Object({ connector: Connector, authUrl: Type.Optional(Type.String()) }),
  },
  /** Another account of a connected app: signs in to it; the app's accounts list it. */
  "connectors.addAccount": {
    params: Type.Object({
      id: Id,
      values: Type.Optional(
        Type.Record(Type.String(), Type.String({ maxLength: 4000 }), {
          description: "A key-based app through Composio: its form's fields",
        }),
      ),
      messageId: Type.Optional(Type.String({ description: "From the agent's addAccount card: done once the new account works" })),
    }),
    result: Type.Object({
      connector: Type.Optional(Connector),
      authUrl: Type.Optional(Type.String({ description: "Open this to sign in to the new account" })),
      fields: Type.Optional(Type.Array(AppField, { description: "A key-based app: ask for these, then call again with values" })),
    }),
  },
  "connectors.completeSignIn": {
    params: Type.Object({
      callbackUrl: Type.String({
        minLength: 10,
        maxLength: 8000,
        description: "The krewbot://oauth/callback?… URL the sign-in page returned to",
      }),
    }),
    result: one("connector", Connector),
  },
  "connectors.setEnabled": { params: Type.Object({ id: Id, enabled: Type.Boolean() }), result: one("connector", Connector) },
  "connectors.setToolAllowed": {
    params: Type.Object({ id: Id, tool: Type.String({ minLength: 1, maxLength: 200 }), allowed: Type.Boolean() }),
    result: one("connector", Connector),
  },
  "connectors.setPermission": {
    params: Type.Object({
      id: Id,
      tool: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Absent: the whole connector" })),
      permission: Type.Union([PermissionValue, Type.Null()], { description: "null: back to the default" }),
    }),
    result: one("connector", Connector),
  },
  /**
   * An MCP server that runs on the calling Mac (design §15), approved there: only its name and tools come here, never
   * its command. With `id`, its tools as they are now. Its calls go to that Mac as mac.call `mac_mcp`.
   */
  "connectors.setMac": {
    params: Type.Object({
      id: Type.Optional(Id),
      name: Type.String({ minLength: 1, maxLength: 40 }),
      tools: Type.Array(
        Type.Object({
          name: Type.String({ minLength: 1, maxLength: 200 }),
          title: Type.Optional(Type.String({ maxLength: 200 })),
          description: Type.Optional(Type.String({ maxLength: 20_000 })),
          inputSchema: Type.Record(Type.String(), Type.Unknown()),
          readOnly: Type.Optional(Type.Boolean()),
        }),
        { maxItems: 300 },
      ),
    }),
    result: one("connector", Connector),
  },
  /** An app, or one of its accounts (removing the app's own account keeps the others). */
  "connectors.remove": { params: Type.Object({ id: Id }), result: Ok },
  "apps.directory": {
    params: Type.Object({ query: Type.Optional(Type.String({ maxLength: 100, description: "Filters by name and description" })) }),
    result: list("apps", DirectoryApp),
  },
  "apps.connect": {
    params: Type.Object({
      id: Type.String({ minLength: 1, maxLength: 100, description: "A composio app's id from apps.directory (its toolkit)" }),
      values: Type.Optional(
        Type.Record(Type.String(), Type.String({ maxLength: 4000 }), { description: "The fields it asked for (a key the person holds)" }),
      ),
      messageId: Type.Optional(Type.String({ description: "Added from the agent's request card: marks that card done" })),
    }),
    result: Type.Object({
      connector: Type.Optional(Connector),
      authUrl: Type.Optional(
        Type.String({ description: "Open this to sign in; it returns to krewbot://composio/callback (connectors.completeSignIn)" }),
      ),
      fields: Type.Optional(Type.Array(AppField, { description: "Ask for these, then call again with values" })),
    }),
  },
  "apps.setComposioKey": {
    params: Type.Object({ key: Type.Optional(Type.String({ minLength: 10, maxLength: 500, description: "Absent: remove the key" })) }),
    result: Info,
  },
  "apps.setUpComposio": {
    params: Type.Object({}),
    result: Type.Object({
      authUrl: Type.Optional(Type.String({ description: "Composio's sign-in page; absent when already signed in" })),
    }),
  },
  "apps.signOutComposio": {
    params: Type.Object({}),
    result: Info,
  },
  "apps.logo": {
    params: Type.Object({ key: Type.String({ pattern: "^[a-f0-9]{32}$" }) }),
    result: Type.Object({ mime: Type.String(), data: Type.String({ description: "base64" }) }),
  },
  "browsers.list": { params: Empty, result: list("browsers", BrowserInfo) },
  "browser.watch": {
    params: Type.Object({
      id: Type.String(),
      video: Type.Optional(
        Type.Object(
          {
            width: Type.Integer({
              minimum: 1,
              maximum: 4096,
              description: "The live view's width in pixels: the picture is at most this wide (and 1280)",
            }),
          },
          {
            description:
              "This app plays the connection's video track: the server sends the page on it when it can (absent: JPEG browser.frame events)",
          },
        ),
      ),
      pausable: Type.Optional(
        Type.Boolean({
          description:
            "This app shows a paused live view (browser.paused, BrowserInfo.paused): a quiet view pauses only when every app watching it can (absent: it keeps streaming)",
        }),
      ),
    }),
    result: Type.Object({
      ok: Type.Literal(true),
      video: Type.Optional(
        Type.Object(
          { width: Type.Integer(), height: Type.Integer() },
          {
            description:
              "The page comes on the video track, at this size in CSS pixels (what browser.input takes); absent: as browser.frame events",
          },
        ),
      ),
    }),
  },
  "browser.unwatch": { params: Type.Object({ id: Type.String() }), result: Ok },
  "browser.takeOver": { params: Type.Object({ id: Type.String() }), result: one("browser", BrowserInfo) },
  "browser.handBack": { params: Type.Object({ id: Type.String() }), result: one("browser", BrowserInfo) },
  "browser.input": {
    params: Type.Object({
      id: Type.String(),
      kind: Type.Union([
        Type.Literal("click"),
        Type.Literal("down"),
        Type.Literal("move"),
        Type.Literal("up"),
        Type.Literal("scroll"),
        Type.Literal("key"),
        Type.Literal("text"),
        Type.Literal("copy"),
        Type.Literal("cut"),
        Type.Literal("paste"),
        Type.Literal("selectAll"),
        Type.Literal("word"),
      ]),
      x: Type.Optional(
        Type.Number({
          description:
            "click, down, move, up, word: page pixels (the frame's width/height). down…up is a press and hold (or a drag with moves); word selects the word there if it's text (a long press)",
        }),
      ),
      y: Type.Optional(Type.Number()),
      clicks: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 3, description: "click, down, up: 2 for a double click (selects a word), 3 a triple" }),
      ),
      deltaY: Type.Optional(Type.Number({ description: "scroll" })),
      key: Type.Optional(Type.String({ maxLength: 40, description: "key: e.g. Enter, Backspace, Tab" })),
      text: Type.Optional(Type.String({ maxLength: 5000, description: "text: typed as is; paste: the clipboard's text" })),
    }),
    result: Type.Object({
      ok: Type.Literal(true),
      typing: Type.Optional(
        Type.Boolean({ description: "click, up: whether what has focus now takes typing (the iPhone shows its keyboard)" }),
      ),
      selected: Type.Optional(Type.Boolean({ description: "click, up, word, selectAll: whether text is selected (the Copy menu)" })),
      copied: Type.Optional(
        Type.String({
          description: "What the page copied (the user's Copy or Cut, or the site's copy button): for the device's clipboard",
        }),
      ),
    }),
  },
  "browser.close": { params: Type.Object({ id: Type.String() }), result: Ok },
  "browser.login": {
    params: Type.Object({
      messageId: Id,
      useSaved: Type.Optional(Type.Boolean({ description: "Use the vault login the card names" })),
      username: Type.Optional(Type.String({ maxLength: 500 })),
      password: Type.Optional(Type.String({ maxLength: 10_000, description: "The password; on a new-password card, the current one" })),
      saveAs: Type.Optional(Type.String({ maxLength: 64, description: "Also save it in the vault under this name (Save for this site)" })),
      newPassword: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 10_000,
          description: "A new-password card: the new password (saved in the vault once the site takes it)",
        }),
      ),
    }),
    result: one("message", Message),
  },
  "browser.access": {
    params: Type.Object({
      messageId: Id,
      action: Type.Union([Type.Literal("open-settings"), Type.Literal("retry"), Type.Literal("use-own")], {
        description:
          "open-settings: open what's missing (setup: each missing item in turn, moving on by itself as each is granted; otherwise chrome://inspect/#remote-debugging); the card stays. retry: the agent tries again. use-own: Don't approve, KrewBot's own browser instead",
      }),
    }),
    result: one("message", Message),
  },
  "browser.chooseProfile": {
    params: Type.Object({
      messageId: Id,
      profile: Type.Optional(Type.String({ maxLength: 200, description: "The Chrome profile's folder to import; absent: start fresh" })),
      profiles: Type.Optional(
        Type.Array(Type.String({ maxLength: 200 }), {
          maxItems: 100,
          description: "A pick card: the profile folders the user ticked; [] declines (one profile, no cookie lists read)",
        }),
      ),
    }),
    result: one("message", Message),
  },
  "browser.answerSiteLogin": {
    params: Type.Object(
      {
        messageId: Id,
        browser: Type.Optional(SiteLoginProfile.properties.browser),
        profile: Type.Optional(Type.String({ maxLength: 200, description: "The chosen profile's folder (dir)" })),
        always: Type.Optional(Type.Boolean({ description: "Always allow this site from this profile" })),
        borrow: Type.Optional(
          Type.Array(Type.Object({ browser: SiteLoginProfile.properties.browser, profile: Type.String({ maxLength: 200 }) }), {
            maxItems: 50,
            description: "The borrow card: the profiles ticked ([]: none)",
          }),
        ),
      },
      {
        description:
          "A site_login card: allow (the question about checking: no profile), the profile to sign in from, or the profiles to borrow from",
      },
    ),
    result: one("message", Message),
  },
  "browser.importCookies": {
    params: Type.Object({
      messageId: Type.Optional(Id),
      browser: CookieBrowser,
      site: Type.Optional(Type.String({ maxLength: 253, description: "Absent: all sites" })),
      cookies: Type.Array(Cookie, { maxItems: 20_000 }),
    }),
    result: Type.Object({ imported: Type.Integer(), message: Type.Optional(Message) }),
  },
  "cua.control": {
    params: Type.Object({
      action: Type.Union(["status", "choose", "stop", "resume", "preview", "focus"].map((x) => Type.Literal(x))),
      deviceId: Type.Optional(Id),
      task: Type.Optional(Id),
    }),
    result: Type.Object({
      macs: Type.Array(
        Type.Object({
          id: Id,
          name: Type.String(),
          online: Type.Boolean(),
          paused: Type.Boolean(),
          task: Type.Optional(Id),
          step: Type.String(),
          app: Type.String(),
          queue: Type.Array(Type.String()),
          focus: Type.Boolean(),
        }),
      ),
      choices: Type.Array(Type.Object({ task: Id, label: Type.String() })),
      preview: Type.Optional(Type.String()),
    }),
  },
  "mac.register": {
    params: Type.Object(
      {
        tools: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 100, description: "The Mac tools this Mac can run now" }),
        messageId: Type.Optional(Id),
      },
      { description: "messageId: a mac_access card this registration answers (the access it asked for is now on)" },
    ),
    result: Ok,
  },
  /**
   * The macOS permissions KrewBot may ask for, and their states on the Mac that runs its tools (Settings →
   * Privacy & Security), read by the Mac app without asking. connected false: no Mac app is connected now.
   */
  /**
   * The Mac app's screen locked or unlocked (com.apple.screenIsLocked / screenIsUnlocked), from the connection
   * that registered the Mac tools. ServerInfo.macLocked says so to the other devices.
   */
  "mac.setLocked": { params: Type.Object({ locked: Type.Boolean() }), result: Ok },
  "mac.permissions": {
    params: Empty,
    result: Type.Object({ connected: Type.Boolean(), permissions: Type.Array(MacPermission) }),
  },
  "mac.result": {
    params: Type.Object({
      callId: Type.String({ maxLength: 64 }),
      text: Type.String({ maxLength: 1_000_000 }),
      isError: Type.Optional(Type.Boolean()),
      image: Type.Optional(Type.Object({ data: Type.String({ maxLength: 20_000_000 }), mimeType: Type.String({ maxLength: 50 }) })),
      images: Type.Optional(
        Type.Array(Type.Object({ data: Type.String({ maxLength: 20000000 }), mimeType: Type.String({ maxLength: 50 }) }), { maxItems: 32 }),
      ),
      // The tool didn't run: macOS hasn't granted this yet, so the user is asked with a mac_access card first.
      needs: Type.Optional(MacAccessKind),
    }),
    result: Ok,
  },
  /**
   * A mac_access card's buttons that go through the server (design §13): check (Check again, or after Allow
   * on the Mac: done once the Mac says it's on) and remind (from the iPhone: a notification on the Mac).
   */
  "mac.access": {
    params: Type.Object({ messageId: Id, action: Type.Union([Type.Literal("check"), Type.Literal("remind")]) }),
    result: one("message", Message),
  },
  "library.delete": { params: Type.Object({ id: Type.String({ minLength: 1, maxLength: 1024 }) }), result: Ok },

  "devices.list": { params: Empty, result: list("devices", Device) },
  /** The app came to the front: one call each time. A hosted assistant counts it as use (parking). */
  "devices.opened": { params: Empty, result: Ok },
  /** The calling device's push address (design §16), from the iPhone app; absent token: stop pushing to it. */
  "devices.setPushToken": {
    params: Type.Object({
      token: Type.Optional(Type.String({ pattern: "^[0-9a-f]{32,400}$", description: "The APNs device token, hex" })),
      environment: Type.Union([Type.Literal("sandbox"), Type.Literal("production")], {
        description: "sandbox for Xcode builds, production for TestFlight and the App Store",
      }),
      topic: Type.String({ minLength: 1, maxLength: 200, description: "The app's bundle ID" }),
      grant: Type.Optional(
        Type.String({
          maxLength: 8192,
          description:
            "The device's lm-pushgrant for this token (the relay's push protocol): alerts then go through the relay, sealed to its push key. Absent: direct APNs only",
        }),
      ),
    }),
    result: Ok,
  },
  "devices.remove": { params: Type.Object({ deviceId: Id, passcode: Pass }), result: Ok },
  "pairing.create": {
    params: Type.Object({
      passcode: Pass,
      /**
       * How long the code (and its relay ticket) lasts, in ms, instead of 5 minutes: `krewbot pair --valid`, on
       * the server itself only (its host device), at most MAX_PAIRING_VALID_MS. For a QR left with someone who
       * pairs later (an App Review). It still works once.
       */
      validMs: Type.Optional(Type.Integer({ minimum: 60_000 })),
    }),
    result: Type.Object({
      code: Type.String(),
      expiresAt: Type.Integer(),
      link: Type.String({ description: "krewbot://pair?… for the QR" }),
    }),
  },

  "settings.setModel": {
    params: Type.Object({
      provider: ProviderId,
      // Not for a keyless provider (OpenCode's free models).
      token: Type.Optional(Type.String({ minLength: 10, maxLength: 2000 })),
      model: Type.Optional(Type.String({ maxLength: 200 })),
      fastModel: Type.Optional(Type.String({ maxLength: 100 })),
      /** What answers on a voice call (alpha voiceCalls); none: the chats' model. */
      voiceModel: Type.Optional(Type.String({ maxLength: 200 })),
      passcode: Pass,
    }),
    result: Info,
  },
  /**
   * "Sign in with Claude" / "Sign in with ChatGPT" (runtime/sign-in.ts): connects a subscription without copying
   * a token. `here`: the person is at the Mac running KrewBot, whose browser opens; otherwise they finish on
   * their own device with `url` (and `userCode`, or a code to paste back with settings.signIn.code). Poll
   * settings.signIn.status until `done` (the model is then set) or `failed`.
   */
  "settings.signIn.start": {
    params: Type.Object({ provider: SignInProvider, here: Type.Boolean(), passcode: Pass }),
    result: Type.Object({ id: Type.String(), state: SignInState }),
  },
  "settings.signIn.status": {
    params: Type.Object({ id: Type.String({ maxLength: 64 }) }),
    result: Type.Object({ state: SignInState }),
  },
  /** The code the sign-in page showed (Claude), when the browser couldn't come back to this Mac. */
  "settings.signIn.code": {
    params: Type.Object({ id: Type.String({ maxLength: 64 }), code: Type.String({ minLength: 4, maxLength: 4000 }) }),
    result: Type.Object({ state: SignInState }),
  },
  "settings.signIn.cancel": { params: Type.Object({ id: Type.String({ maxLength: 64 }) }), result: Ok },
  /**
   * What the first run says under Claude and ChatGPT (runtime/detect-sign-ins.ts): the plans KrewBot is already signed
   * in to, and on the Mac running KrewBot, whether Claude Code or Codex is signed in there. Read-only.
   */
  "settings.signIn.detect": {
    params: Empty,
    result: Type.Object({
      claudeCode: Type.Optional(Type.Object({ email: Type.Optional(Type.String()), plan: Type.Optional(Type.String()) })),
      codex: Type.Optional(Type.Boolean()),
      connected: Type.Array(SignInProvider),
    }),
  },
  /**
   * The models a provider lists, for the model picker: OpenRouter's, OpenCode's free ones, Anthropic's, and a ChatGPT
   * plan's once signed in. None: type the model's ID.
   */
  "settings.listModels": {
    params: Type.Object({
      provider: ProviderId,
      // Your model server: these instead of the saved ones (Connect tests them before Save); the saved key goes
      // only to the saved address.
      url: Type.Optional(Type.String({ maxLength: 500 })),
      key: Type.Optional(Type.String({ maxLength: 2000 })),
    }),
    result: Type.Object({
      models: Type.Array(
        Type.Object({
          id: Type.String(),
          name: Type.String(),
          free: Type.Boolean(),
          privacy: Type.Optional(Type.Object({ keepsData: Type.Boolean(), note: Type.Optional(Type.String()) })),
          /** Where it runs, when the list says: ISO 3166 country codes, or "EU". */
          hostedIn: Type.Optional(Type.Array(Type.String())),
        }),
      ),
    }),
  },
  /**
   * Where a listed model may run (OpenRouter: every country of the hosts it may send a request to), for the
   * flags in the model picker. No `hosting` when it can't be told.
   */
  "settings.modelHosting": {
    params: Type.Object({ provider: ProviderId, model: Type.String({ maxLength: 200 }) }),
    result: Type.Object({
      hosting: Type.Optional(
        Type.Object({
          countries: Type.Array(Type.String()),
          hosts: Type.Array(Type.Object({ name: Type.String(), countries: Type.Array(Type.String()) })),
        }),
      ),
    }),
  },
  /** "Run on this Mac": deletes a downloaded model (not the one in use). */
  "localModel.delete": { params: Type.Object({ id: Type.String({ maxLength: 100 }) }), result: Info },
  /** settings.json localModel.keepLoaded: false unloads the model after 10 minutes without model calls. */
  "localModel.setKeepLoaded": { params: Type.Object({ on: Type.Boolean() }), result: Info },
  /** Tokens per chat for this Mac's model or your model server (settings.json localModel.context). */
  "localModel.setContext": {
    params: Type.Object({ tokens: Type.Union([Type.Literal(32_768), Type.Literal(49_152), Type.Literal(65_536), Type.Literal(131_072)]) }),
    result: Info,
  },
  /**
   * "Your model server": its address (http only to this machine or a private network, https otherwise) and an optional
   * key. Refused on a hosted assistant. An empty url forgets it.
   */
  "localModel.setServer": {
    params: Type.Object({ url: Type.String({ maxLength: 500 }), key: Type.Optional(Type.String({ maxLength: 2000 })) }),
    result: Info,
  },
  "settings.setAssistantName": { params: Type.Object({ name: Type.String({ minLength: 1, maxLength: 60 }) }), result: Info },
  /**
   * A generated name to offer ("Another name" in setup), not saved. `avoid`: the names of the device's other
   * assistants (its switcher, the account's), and the one shown now, never suggested.
   */
  "settings.suggestAssistantName": {
    params: Type.Object({ avoid: Type.Optional(Type.Array(Type.String({ maxLength: 64 }), { maxItems: 200 })) }),
    result: Type.Object({ name: Type.String() }),
  },
  /** What the assistant calls the user; empty: no name. */
  "settings.setUserName": { params: Type.Object({ name: Type.String({ maxLength: 60 }) }), result: Info },
  /** The apps' look (settings.json `appearance`): only the given keys change. */
  "settings.setAppearance": { params: Type.Partial(Appearance), result: Info },
  /** Voice calls' settings (settings.json `voice`; alpha `voiceCalls`, refused while it's off): only the given keys change. */
  "settings.setVoice": { params: Type.Partial(VoiceSettings), result: Info },
  /** What runs the browser pages (settings.json `browser.engine`). */
  "settings.setBrowser": { params: BrowserSettings, result: Info },
  "settings.setFullAccess": { params: Type.Object({ enabled: Type.Boolean(), passcode: Pass }), result: Info },
  "settings.setShareConversations": { params: Type.Object({ enabled: Type.Boolean() }), result: Info },
  "settings.setBugReports": { params: Type.Object({ enabled: Type.Boolean() }), result: Info },
  // An alpha feature on or off (docs/localmuse/alpha-features.md): from the apps it just happens (turning one on is
  // announced to every device); the assistant can only ask for it through settings_update (an Ask-only card).
  "settings.setAlpha": { params: Type.Object({ id: Type.String({ maxLength: 40 }), enabled: Type.Boolean() }), result: Info },
  /**
   * The host Mac's app: the Mac is going to sleep (running replies pause, the other devices are told) or woke
   * (paused replies carry on, and keep awake is offered while it's off). Decisions of 2026-11-15.
   */
  "system.willSleep": { params: Type.Object({}), result: Ok },
  "system.didWake": { params: Type.Object({}), result: Ok },
  /** settings.json `power`: what the Mac running KrewBot does while plugged in (its app holds it). */
  "settings.setPower": { params: Type.Partial(PowerSettings), result: Info },
  /** The passcode (design §17): set or change it (current: the old one), turn it off, check it to unlock an app. */
  "passcode.set": { params: Type.Object({ code: Type.String({ pattern: "^[0-9]{4}$" }), current: Pass }), result: Info },
  "passcode.clear": { params: Type.Object({ current: Type.String({ pattern: "^[0-9]{4}$" }) }), result: Info },
  "passcode.verify": { params: Type.Object({ code: Type.String({ pattern: "^[0-9]{4}$" }) }), result: Ok },
  /** The host only (`krewbot passcode reset`): forget a forgotten passcode. */
  "passcode.reset": { params: Empty, result: Info },
  /** Undo a change the agent made (a settings_changed card). */
  "settings.undo": { params: Type.Object({ messageId: Id }), result: Info },
  /** What the user typed into a secret_request card; goes straight to where it belongs, never to the agent. */
  "secrets.submit": {
    params: Type.Object({
      messageId: Id,
      value: Type.String({ minLength: 1, maxLength: 20_000, description: "The token, key or app password" }),
      confirmServers: Type.Optional(
        Type.Boolean({
          description: "mail-password: the user confirmed the card's “Servers changed” (from previousServers to the new ones)",
        }),
      ),
      passcode: Pass,
    }),
    result: Type.Object({ message: Message }),
  },
  "setup.finish": { params: Empty, result: Info },
  /** Live migration (design §17): where it stands. */
  "migration.status": { params: Empty, result: MigrationStatus },
  /**
   * Move to the cloud, from the Mac running the assistant only: the pre-checks with the account's
   * device cap from its status, then the move request this server signed (`send`), which the app sends to its
   * accounts service itself with its token (the token never leaves the app)
   * and hands the answer back with migration.cloud.answer. No `send`: nothing to ask (a check failed, or a request
   * already waits). The first waits for an admin (`requested`, then `approved`); once approved, calling it again
   * starts the move (also "Try again").
   */
  "migration.cloud.start": {
    params: Type.Object({
      maxDevices: MaxDevices,
      oh: Type.Optional(
        Type.String({
          pattern: "^[A-Za-z0-9_-]{43}$",
          description: "The Mac app's KrewBot account hash: the account the moved assistant goes on; none when signed out",
        }),
      ),
      storageQuotaBytes: Type.Optional(
        Type.Integer({
          minimum: 0,
          description:
            "The plan's storage, bytes (its tier's, from the account status; Base without a subscription): a storage folder past it stops the move. Absent (older apps): not checked",
        }),
      ),
    }),
    result: CloudMoveStep,
  },
  /**
   * Stops a move to the cloud before the switch: the cloud's target goes; an approval stays. A running attempt comes
   * back with its signed abort to `send` the same way (its answer only logged).
   */
  "migration.cloud.cancel": { params: Empty, result: CloudMoveStep },
  /**
   * The accounts service's answer to the request migration.cloud.start or .cancel gave to send, as the app got it
   * (`status` 0 and `{error: "network"}` when it couldn't reach it): opened with this server's one-time key.
   */
  "migration.cloud.answer": { params: AccountAnswer, result: CloudMoveStep },
  /**
   * The host Mac after a handoff: a pairing link (krewbot://pair, with the relay half) for its own device on
   * the new server, which it pairs with through the relay and then uses in Connect mode. While the move's SSH
   * access lasts, each call gets a fresh one from the new server (its `krewbot pair`, made relay only), so
   * a retry has a new ticket; without it, the one minted before the final copy, for its 10 minutes.
   * Moved to the cloud: no link but `join`, where the Mac joins the moved assistant through its owner's KrewBot
   * account (lm-join on its relay connect, its own Apple sign-in and chain in the hello).
   */
  "migration.connectCredentials": {
    params: Empty,
    result: Type.Object({
      serverId: Type.String(),
      name: Type.String(),
      link: Type.Optional(Type.String({ description: "krewbot://pair link with the relay route and a ticket; no direct addresses" })),
      join: Type.Optional(
        Type.Object({
          aid: Type.String({ description: "The moved assistant's key ID" }),
          key: PublicJwk,
          relayUrl: Type.String(),
          oh: Type.String({ description: "The owner's account hash (the lm-join's oh)" }),
        }),
      ),
    }),
  },
  /** Settings → Usage (design §21): tokens used today and this month by model, and each chat's context now. */
  "usage.get": {
    params: Type.Object({}),
    result: Type.Object({
      today: Type.Array(ModelUsage),
      month: Type.Array(ModelUsage),
      chats: Type.Array(
        Type.Object({
          chatId: Type.String(),
          title: Type.String(),
          engine: Type.String(),
          model: Type.String(),
          /** Tokens in the chat's context after its last model call. */
          tokens: Type.Integer({ minimum: 0 }),
          /** Times the engine compacted it (metrics; the apps don't show it). */
          compactions: Type.Integer({ minimum: 0 }),
          /** Where its engine compacts it; absent: not known yet (use compactAt). */
          compactAt: Type.Optional(Type.Integer({ minimum: 0 })),
          updatedAt: Type.Integer({ description: "Unix ms" }),
        }),
      ),
      /**
       * What friend sessions used (answering friends, side chats, drafts; friends.md, 2026-11-25): already part of
       * today and month, shown on its own line. Absent: none this month.
       */
      friends: Type.Optional(Type.Object({ today: FriendsUsage, month: FriendsUsage })),
      /** The most context an engine keeps before compacting: for a chat whose own point isn't known. */
      compactAt: Type.Integer(),
      /** The host usage metrics are pushed to (settings.json telemetry.metrics.url); absent: not sent. */
      metricsHost: Type.Optional(Type.String()),
    }),
  },
  /** The metrics endpoint's bearer token (`krewbot secret set metrics-token`); absent: removed. */
  "settings.setMetricsToken": {
    params: Type.Object({ token: Type.Optional(Type.String({ minLength: 8, maxLength: 4000 })) }),
    result: Ok,
  },
  /** The APNs key for push (design §16): stored encrypted, its IDs in settings.json. Absent key: push off. */
  "push.setKey": {
    params: Type.Object({
      keyId: Type.String({ pattern: "^[A-Z0-9]{10}$" }),
      teamId: Type.String({ pattern: "^[A-Z0-9]{10}$" }),
      key: Type.Optional(Type.String({ minLength: 100, maxLength: 4000, description: "The .p8 file's contents" })),
    }),
    result: Ok,
  },
  /**
   * A hosted assistant's account: its owner, its guest devices' accounts, devices that came in through an account, the
   * logs' cursors (krewbot account status). Self-hosted: none of it. Host only.
   */
  "account.status": { params: Empty, result: AccountStatus },
  /** Authorization only. The client keeps the usage key, nonce and daily totals private. */
  "relay.usagePass": {
    params: Type.Object({ digest: Type.String({ pattern: "^[a-f0-9]{64}$", maxLength: 64 }) }, { additionalProperties: false }),
    result: Type.Object({ pass: Type.String({ pattern: "^[0-9]{10}[.][a-f0-9]{64}$" }) }),
  },
  "relay.status": {
    params: Empty,
    result: RelayStatus,
  },
  /**
   * A device paired before this server joined the relay gives its relay key over its direct connection, and
   * gets the relay route and a pass (as /pair gives a device that sent its key). Refused when the server
   * isn't registered with a relay. Called again by an enrolled device (any connection), it renews the pass.
   */
  "relay.enroll": {
    params: Type.Object({
      publicJwk: PublicJwk,
      proof: Type.String({
        maxLength: 8192,
        description: 'An lm-proof signed by publicJwk: claims {did, aid, nonce, iat}, nonce = "enroll:" + the calling device\'s id',
      }),
    }),
    result: PairRelayRoute,
  },
  /**
   * The Mac running the server joins the relay: its app makes a DeviceCheck token and the server registers with it
   * (design §4, "Device attestation"). Host only. Refused with the relay's code in the error's data; `device_limit`
   * and `bad_token` with ErrorCodes.DeviceLimit, `device_banned` with ErrorCodes.DeviceBanned (home network only),
   * `apple_unavailable` / `identity_pool_full` / `rate_limited` with ErrorCodes.TryLater (try again later).
   * Past the month's limit, `voucher`: the KrewBot account the Mac app is signed in to vouches for this aid.
   */
  "relay.registerDevice": {
    params: Type.Object({
      deviceCheck: Type.String({ minLength: 1, maxLength: 8192, description: "A DeviceCheck token, base64" }),
      voucher: Type.Optional(
        Type.String({ minLength: 1, maxLength: 8192, description: "The account's lm-gwvoucher for this aid, past the month's limit" }),
      ),
    }),
    result: RelayStatus,
  },
  "push.test": {
    params: Empty,
    result: Type.Object({ sent: Type.Integer(), errors: Type.Array(Type.String()) }),
  },
  "settings.setSearchKey": {
    params: Type.Object({
      service: Type.Literal("tavily"),
      key: Type.Optional(Type.String({ minLength: 10, maxLength: 500, description: "Absent: remove the key" })),
    }),
    result: Info,
  },
  "settings.setCheckIn": { params: Type.Partial(CheckInSettings), result: Info },
  // Messages the assistant sends without being asked: the switch beside the check-in's (server.info `proactive`).
  "settings.setProactive": { params: Type.Partial(ProactiveSettings), result: Info },
  // SOUL.md and MEMORY.md, the cards at the end of Settings → KrewBot (decided 2026-11-30).
  "memory.get": { params: Type.Object({ page: MemoryPageName }), result: MemoryPageInfo },
  "memory.set": {
    params: Type.Object({
      page: MemoryPageName,
      revision: Type.Optional(Type.String({ maxLength: 64 })),
      text: Type.String({ maxLength: 50_000 }),
    }),
    result: MemoryPageInfo,
  },
  "memory.undo": {
    params: Type.Object({ page: MemoryPageName, revision: Type.Optional(Type.String({ maxLength: 64 })) }),
    result: MemoryPageInfo,
  },
  "memory.list": { params: Type.Object({}), result: Type.Object({ pages: Type.Array(MemoryPageEntry) }) },
  // Library → System files on the Mac (decided 2026-12-02): the assistant's folder, a level at a time.
  "files.list": {
    params: Type.Object({ path: Type.String({ maxLength: 1024, description: 'A folder; "" for the assistant\'s folder itself' }) }),
    result: Type.Object({ files: Type.Array(SystemFile) }),
  },
  "files.get": { params: Type.Object({ path: Type.String({ minLength: 1, maxLength: 1024 }) }), result: SystemFileContent },
  "files.set": {
    params: Type.Object({
      revision: Type.Optional(Type.String({ maxLength: 64 })),
      path: Type.String({ minLength: 1, maxLength: 1024 }),
      text: Type.String({ maxLength: 1_000_000 }),
      modifiedAt: Type.Optional(Type.Integer({ description: "From files.get: a change made since then refuses the save" })),
    }),
    result: SystemFileContent,
  },
  /** Deletes a file (not a folder, nor a memory page: those are the assistant's to forget). Any file
   * downloads with `GET /files/<path>` (or a relay file channel's `file` op). */
  "files.delete": { params: Type.Object({ path: Type.String({ minLength: 1, maxLength: 1024 }) }), result: Ok },

  "tailscale.status": { params: Empty, result: TailscaleState },
  "tailscale.login": { params: Type.Object({ authKey: Type.Optional(Type.String({ maxLength: 500 })) }), result: TailscaleState },
  /** Turns the built-in Tailscale node on or off (settings.json tailscale.enabled). */
  "tailscale.setEnabled": { params: Type.Object({ enabled: Type.Boolean() }), result: TailscaleState },
} satisfies Record<string, { params: TSchema; result: TSchema }>;

export type MethodName = keyof typeof Methods;
export type ParamsOf<M extends MethodName> = Static<(typeof Methods)[M]["params"]>;
export type ResultOf<M extends MethodName> = Static<(typeof Methods)[M]["result"]>;
export type Results = { [M in MethodName]: ResultOf<M> };

/** JSON-RPC error codes. -32xxx are JSON-RPC's own; 1xxx are KrewBot's. */
export const ErrorCodes = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  Internal: -32603,
  NotFound: 1001,
  Forbidden: 1003,
  Conflict: 1009,
  ModelNotConfigured: 1100,
  /** A critical action without the passcode (design §17, passcode). */
  PasscodeRequired: 1201,
  PasscodeWrong: 1202,
  /** Too many wrong tries: data.retryAt says when the next try is allowed. */
  PasscodeLocked: 1203,
  /** Set up, but no passcode yet: set one first. */
  PasscodeNotSet: 1204,
  /**
   * A relay key's proof doesn't check out (relay.enroll; /pair answers 400 {error:"bad_proof"}): most often the
   * device's clock is off. data: {error:"bad_proof"}.
   */
  BadProof: 1301,
  /**
   * A relay connection made with a pass that has expired (within its 180-day grace): every method but
   * relay.enroll is refused with this until the pass is renewed on it. data: {error:"pass_expired"}.
   */
  PassExpired: 1302,
  /**
   * relay.registerDevice: this Mac already made its new relay identity this month (DeviceCheck, design §4), or
   * Apple didn't vouch for it. data: {error:"device_limit" | "bad_token"}.
   */
  DeviceLimit: 1303,
  /**
   * relay.registerDevice: this Mac is banned from the relay (`device_banned`, design §4): it works on the home
   * network only. data: {error:"device_banned"}.
   */
  DeviceBanned: 1304,
  /**
   * relay.registerDevice: Apple couldn't be reached, or the relay's pool of new identities is full for today
   * (`apple_unavailable`, `identity_pool_full`): try again later.
   * data: {error, retryAfter?} (seconds).
   */
  TryLater: 1305,
  /**
   * account.*: Apple's token or the approval chain doesn't check out, or the assistant isn't on that account (the
   * cloud's account protocol). data: {error} with the join refusal codes (bad_token, not_fresh,
   * wrong_account, approval_needed, account_off).
   */
  AccountRefused: 1401,
} as const;
