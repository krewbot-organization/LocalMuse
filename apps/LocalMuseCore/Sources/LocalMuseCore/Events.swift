// Server → client events (mirrors server/src/protocol/events.ts).
import Foundation

public enum ReminderReason: String, Codable, Sendable, OpenEnum { case fourHours = "four_hours", expiryDay = "expiry_day", unknown }

public enum ServerEvent: Sendable {
    case chatUpserted(Chat)
    case chatDeleted(String)
    case workerUpserted(Worker)
    case workerDeleted(String)
    case messageUpserted(Message)
    case approvalUpserted(Approval)
    /// The user's Always choices changed: the whole list.
    case alwaysChanged([AlwaysChoice])
    case deviceUpserted(Device)
    case deviceRemoved(String)
    case serverUpdated(ServerInfo)
    case scheduleUpserted(Schedule)
    case scheduleDeleted(String)
    case trackingUpserted(TrackingItem)
    case trackingDeleted(String)
    /// The noted promises changed: load them again.
    case promisesChanged
    case accountUpserted(Account)
    case accountRemoved(String)
    case browserUpserted(BrowserInfo)
    case browserClosed(String)
    /// A live view nobody used on a still page for 10 minutes: its stream stopped until the user resumes it.
    case browserPaused(String)
    case browserFrame(String, String, Int, Int)
    case macCall(callId: String, tool: String, args: [String: JSONValue])
    case connectorUpserted(Connector)
    case connectorRemoved(String)
    /// Any built-in connection changed: the whole list.
    case connectionsChanged([ServiceConnection])
    case feedUpserted(FeedPost)
    case feedDeleted(String)
    /// The "New" divider moved (shared across devices).
    case feedSeen(Int64)
    /// A Space was saved; `stateOnly` when only its saved state or pin changed.
    case spaceUpserted(Space, stateOnly: Bool)
    case spaceDeleted(String)
    /// A friend was added or changed (a request, accepted, blocked, removed: friends.md).
    case friendUpserted(Friend)
    /// A message to or from a friend's assistant was logged, or one of ours was delivered.
    case friendMessage(FriendMessage)
    /// A conversation with a friend's assistant started or moved on (a side chat: friends.md).
    case friendConversation(FriendConversation)
    /// An idea was written, started, dismissed or retired (ideas.md).
    case ideaUpserted(Idea)
    /// An idea is gone from the list.
    case ideaDeleted(String)
    /// Text streamed into a reply's part; `offset` is where it goes (the part's UTF-16 length before it).
    case partDelta(chatId: String, messageId: String, partIndex: Int, offset: Int?, text: String)
    case approvalReminder(Approval, ReminderReason)
    /// Library files may have changed; reload the Library if it's showing.
    case libraryChanged
    /// The server moved (live migration, design §17): reconnect at these addresses.
    case serverMoved(addresses: [String], fingerprint: String)
    /// This hosted assistant is being deleted with its KrewBot account: remembered.
    case serverDeleted
    /// A move's progress : the move screens follow it.
    case migrationUpdated(MigrationStatus)
    case vaultChanged
    /// Tell the user now (a local notification), e.g. a scheduled task finished.
    case alert(Alert)
    /// A newer server's event: ignore it (design §3).
    case unknown(String)
}

public struct Alert: Codable, Hashable, Sendable {
    public var chatId: String
    public var messageId: String?
    public var trackingItemId: String?
    /// The assistant needs the user in this browser: tapping opens it, in control.
    public var browserId: String?
    /// A new friend: tapping opens what to share with them (friends.md, 2026-11-27).
    public var friendId: String?
    public var title: String
    public var body: String
}

/// An event plus its sequence number (durable events only).
public struct EventEnvelope: Decodable, Sendable {
    public var seq: Int?
    public var event: ServerEvent

    private enum Keys: String, CodingKey {
        case type, seq, chat, chatId, message, approval, device, deviceId, info, messageId, partIndex, offset, text, reason
        case schedule, scheduleId, item, itemId, account, accountId, post, postId, lastSeenAt, connector, connectorId
        case browser, browserId, data, width, height, callId, tool, args, addresses, fingerprint, space, stateOnly, name
        case connections, always, status, asks, worker, workerId, friend, conversation, idea, ideaId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        seq = try c.decodeIfPresent(Int.self, forKey: .seq)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "chat.upserted": event = .chatUpserted(try c.decode(Chat.self, forKey: .chat))
        case "chat.deleted": event = .chatDeleted(try c.decode(String.self, forKey: .chatId))
        case "worker.upserted": event = .workerUpserted(try c.decode(Worker.self, forKey: .worker))
        case "worker.deleted": event = .workerDeleted(try c.decode(String.self, forKey: .workerId))
        case "message.upserted": event = .messageUpserted(try c.decode(Message.self, forKey: .message))
        case "approval.upserted": event = .approvalUpserted(try c.decode(Approval.self, forKey: .approval))
        case "always.changed": event = .alwaysChanged(try c.decode([AlwaysChoice].self, forKey: .always))
        case "device.upserted": event = .deviceUpserted(try c.decode(Device.self, forKey: .device))
        case "device.removed": event = .deviceRemoved(try c.decode(String.self, forKey: .deviceId))
        case "server.updated": event = .serverUpdated(try c.decode(ServerInfo.self, forKey: .info))
        case "schedule.upserted": event = .scheduleUpserted(try c.decode(Schedule.self, forKey: .schedule))
        case "schedule.deleted": event = .scheduleDeleted(try c.decode(String.self, forKey: .scheduleId))
        case "tracking.upserted": event = .trackingUpserted(try c.decode(TrackingItem.self, forKey: .item))
        case "tracking.deleted": event = .trackingDeleted(try c.decode(String.self, forKey: .itemId))
        case "account.upserted": event = .accountUpserted(try c.decode(Account.self, forKey: .account))
        case "account.removed": event = .accountRemoved(try c.decode(String.self, forKey: .accountId))
        case "browser.upserted": event = .browserUpserted(try c.decode(BrowserInfo.self, forKey: .browser))
        case "browser.closed": event = .browserClosed(try c.decode(String.self, forKey: .browserId))
        case "browser.paused": event = .browserPaused(try c.decode(String.self, forKey: .browserId))
        case "browser.frame":
            event = .browserFrame(
                try c.decode(String.self, forKey: .browserId), try c.decode(String.self, forKey: .data),
                try c.decode(Int.self, forKey: .width), try c.decode(Int.self, forKey: .height))
        case "mac.call":
            event = .macCall(
                callId: try c.decode(String.self, forKey: .callId), tool: try c.decode(String.self, forKey: .tool),
                args: try c.decode([String: JSONValue].self, forKey: .args))
        case "connector.upserted": event = .connectorUpserted(try c.decode(Connector.self, forKey: .connector))
        case "connector.removed": event = .connectorRemoved(try c.decode(String.self, forKey: .connectorId))
        case "promises.changed": event = .promisesChanged
        case "connections.changed": event = .connectionsChanged(try c.decode([ServiceConnection].self, forKey: .connections))
        case "feed.upserted": event = .feedUpserted(try c.decode(FeedPost.self, forKey: .post))
        case "feed.deleted": event = .feedDeleted(try c.decode(String.self, forKey: .postId))
        case "feed.seen": event = .feedSeen(try c.decode(Int64.self, forKey: .lastSeenAt))
        case "space.upserted": event = .spaceUpserted(try c.decode(Space.self, forKey: .space), stateOnly: try c.decodeIfPresent(Bool.self, forKey: .stateOnly) ?? false)
        case "space.deleted": event = .spaceDeleted(try c.decode(String.self, forKey: .name))
        case "friend.upserted": event = .friendUpserted(try c.decode(Friend.self, forKey: .friend))
        case "friend.message": event = .friendMessage(try c.decode(FriendMessage.self, forKey: .message))
        case "friend.conversation": event = .friendConversation(try c.decode(FriendConversation.self, forKey: .conversation))
        case "idea.upserted": event = .ideaUpserted(try c.decode(Idea.self, forKey: .idea))
        case "idea.deleted": event = .ideaDeleted(try c.decode(String.self, forKey: .ideaId))
        case "library.changed": event = .libraryChanged
        case "server.moved": event = .serverMoved(addresses: try c.decode([String].self, forKey: .addresses), fingerprint: try c.decode(String.self, forKey: .fingerprint))
        case "server.deleted": event = .serverDeleted
        case "migration.updated": event = .migrationUpdated(try c.decode(MigrationStatus.self, forKey: .status))
        case "vault.changed": event = .vaultChanged
        case "alert": event = .alert(try Alert(from: decoder))
        case "part.delta":
            event = .partDelta(
                chatId: try c.decode(String.self, forKey: .chatId),
                messageId: try c.decode(String.self, forKey: .messageId),
                partIndex: try c.decode(Int.self, forKey: .partIndex),
                offset: try c.decodeIfPresent(Int.self, forKey: .offset),
                text: try c.decode(String.self, forKey: .text))
        case "approval.reminder":
            event = .approvalReminder(try c.decode(Approval.self, forKey: .approval), try c.decode(ReminderReason.self, forKey: .reason))
        default: event = .unknown(type)
        }
    }
}
