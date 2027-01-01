// Server → client notifications. Durable events carry a `seq` and are replayed on reconnect
// (`sync.since`); ephemeral ones (streaming deltas) have no seq and are only sent live.
import { Type, type Static, type TInteger, type TObject, type TProperties } from "@sinclair/typebox";
import {
  Account,
  AlwaysChoice,
  Approval,
  BrowserInfo,
  Chat,
  Connection,
  Connector,
  Device,
  FeedPost,
  Friend,
  FriendConversation,
  FriendMessage,
  Id,
  Idea,
  Message,
  MigrationStatus,
  Schedule,
  ServerInfo,
  Space,
  TrackingItem,
  Worker,
} from "./models.ts";

const ev = <T extends string, P extends Parameters<typeof Type.Object>[0]>(type: T, props: P) =>
  Type.Object({ type: Type.Literal(type), ...props });

export const DURABLE_EVENTS = [
  ev("chat.upserted", { chat: Chat }),
  ev("chat.deleted", { chatId: Id }),
  ev("worker.upserted", { worker: Worker }),
  ev("worker.deleted", { workerId: Id }),
  ev("message.upserted", { message: Message }),
  ev("approval.upserted", { approval: Approval }),
  /** The user's Always choices changed (Always allow on a card, or Back to Ask): the whole list. */
  ev("always.changed", { always: Type.Array(AlwaysChoice) }),
  ev("device.upserted", { device: Device }),
  ev("device.removed", { deviceId: Id }),
  ev("server.updated", { info: ServerInfo }),
  ev("schedule.upserted", { schedule: Schedule }),
  ev("schedule.deleted", { scheduleId: Id }),
  ev("tracking.upserted", { item: TrackingItem }),
  ev("tracking.deleted", { itemId: Id }),
  /** Ask for the list again: it says nothing of what's on it, as every device gets this. */
  ev("promises.changed", {}),
  ev("account.upserted", { account: Account }),
  ev("account.removed", { accountId: Id }),
  ev("connector.upserted", { connector: Connector }),
  ev("connector.removed", { connectorId: Id }),
  /** Any built-in connection changed (an account, a permission, the Mac coming or going): the whole list. */
  ev("connections.changed", { connections: Type.Array(Connection) }),
  ev("feed.upserted", { post: FeedPost }),
  ev("feed.deleted", { postId: Id }),
  /** Any state: the apps list only new and started ones (ideas.md). */
  ev("idea.upserted", { idea: Idea }),
  /** It left the list (retired). */
  ev("idea.deleted", { ideaId: Id }),
  /** The "New" divider moved (shared across devices). */
  ev("feed.seen", { lastSeenAt: Type.Integer() }),
  /** A Space was saved; `stateOnly` when only its saved state or pin changed (open pages keep running). */
  ev("space.upserted", { space: Space, stateOnly: Type.Optional(Type.Boolean()) }),
  ev("space.deleted", { name: Type.String() }),
  ev("friend.upserted", { friend: Friend }),
  ev("friend.message", { message: FriendMessage }),
  ev("friend.conversation", { conversation: FriendConversation }),
] as const;

export const EPHEMERAL_EVENTS = [
  /**
   * Text streamed into a reply's part. `offset` is where it goes: the part's length (UTF-16 code units)
   * before it, so a client that also loaded the message (messages.list) skips text it already has.
   */
  ev("part.delta", {
    chatId: Id,
    messageId: Id,
    partIndex: Type.Integer({ minimum: 0 }),
    offset: Type.Integer({ minimum: 0 }),
    text: Type.String(),
  }),
  ev("approval.reminder", { approval: Approval, reason: Type.Union([Type.Literal("four_hours"), Type.Literal("expiry_day")]) }),
  /** Files in the Library may have changed (after an agent turn); clients reload it if shown. */
  ev("library.changed", {}),
  /**
   * This server's data moved to another one (live migration, design §17): reconnect there. Same identity
   * (the relay routes the aid to the new server), device tokens and passes; only sent live, never stored (the
   * database it would be stored in moved). `addresses`: the new server's direct ones, which replace this
   * server's; none since moves go through the relay (2026-11-12): devices reconnect through it, and learn
   * direct addresses from the new server as usual.
   */
  ev("server.moved", { addresses: Type.Array(Type.String()), fingerprint: Type.String() }),
  /**
   * This hosted assistant is being deleted with its KrewBot account: sent live with the
   * goodbye. Each app remembers it and says so from then on, instead of trying to reach an assistant that's gone.
   */
  ev("server.deleted", {}),
  /** A move's progress: the Mac's and the iPhone's move screens follow it. */
  ev("migration.updated", { status: MigrationStatus }),
  ev("vault.changed", {}),
  /** Live browsers (design §14): opened, navigated, taken over or closed. */
  ev("browser.upserted", { browser: BrowserInfo }),
  ev("browser.closed", { browserId: Type.String() }),
  /**
   * A live view paused (design §14): nobody did anything in it and its page didn't change for 10 minutes, so its
   * stream stopped. The apps watching it say "Paused, tap to resume"; a tap watches it again (browser.watch).
   */
  ev("browser.paused", { browserId: Type.String() }),
  /** A screencast frame, sent only to the connection watching that browser. */
  ev("browser.frame", {
    browserId: Type.String(),
    data: Type.String({ description: "JPEG, base64" }),
    width: Type.Integer(),
    height: Type.Integer(),
  }),
  /** A Mac tool call for the Mac app to run (design §13), sent only to the Mac that registered. It answers with mac.result. */
  ev("mac.call", { callId: Type.String(), tool: Type.String(), args: Type.Record(Type.String(), Type.Unknown()) }),
  /** Something the user should be told about now, e.g. a scheduled task finished. Clients notify. */
  ev("alert", {
    chatId: Id,
    messageId: Type.Optional(Id),
    trackingItemId: Type.Optional(Id),
    browserId: Type.Optional(Type.String({ description: "The assistant needs the user in this browser: tapping opens it, in control" })),
    friendId: Type.Optional(Type.String({ description: "A new friend: tapping opens what to share with them (friends.md)" })),
    title: Type.String(),
    body: Type.String(),
  }),
] as const;

export const DurableEvent = Type.Union([...DURABLE_EVENTS]);
export type DurableEvent = Static<typeof DurableEvent>;
export const EphemeralEvent = Type.Union([...EPHEMERAL_EVENTS]);
export type EphemeralEvent = Static<typeof EphemeralEvent>;
export type ServerEvent = DurableEvent | EphemeralEvent;

const Seq = Type.Integer({ minimum: 1 });
type WithSeq<T extends readonly TObject[]> = {
  [K in keyof T]: T[K] extends TObject<infer P extends TProperties> ? TObject<P & { seq: TInteger }> : never;
};
const withSeq = <T extends readonly TObject[]>(events: T) =>
  events.map((e) => Type.Object({ ...e.properties, seq: Seq })) as unknown as WithSeq<T>;

/** What goes over the wire as the params of the `event` notification: durable events carry their seq. */
export const EventEnvelope = Type.Union([...withSeq(DURABLE_EVENTS), ...EPHEMERAL_EVENTS]);
export type EventEnvelope = Static<typeof EventEnvelope>;

const typeOf = (e: TObject) => (e.properties.type as unknown as { const: string }).const;
export const DURABLE_TYPES: ReadonlySet<string> = new Set(DURABLE_EVENTS.map(typeOf));
export const EVENT_TYPES: readonly string[] = [...DURABLE_EVENTS, ...EPHEMERAL_EVENTS].map(typeOf);
