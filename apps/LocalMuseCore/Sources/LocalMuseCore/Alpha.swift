// Alpha features (docs/localmuse/alpha-features.md, decisions of 2026-11-27): a feature we pick starts alpha, off for
// every assistant until its owner turns it on in Settings → Alpha features (settings.json `alpha.<id>`). While it's
// off the apps show nothing of it anywhere. Friends is the first: FriendsGate says, for each place Friends can
// surface, whether it shows, so every screen asks the same thing and one test can go through them all.
import Foundation

public enum AlphaFeatures {
    public static let friends = "friends"
    public static let ideas = "ideas"

    /// Whether a feature is on for this assistant. Before its info is known: off (nothing flashes in, then out). A
    /// server that lists no alpha features (older ones) or doesn't list this one: it isn't alpha there, so it's on.
    public static func isOn(_ id: String, in info: ServerInfo?) -> Bool {
        guard let info else { return false }
        guard let feature = info.alpha?.first(where: { $0.id == id }) else { return true }
        return feature.enabled
    }

    /// For a feature newer than alpha features themselves (Ideas, 2026-12-06): on only when the server lists it and it's
    /// on. A server that doesn't list it is older than the feature and has none of its methods.
    public static func isListedOn(_ id: String, in info: ServerInfo?) -> Bool {
        info?.alpha?.first(where: { $0.id == id })?.enabled == true
    }

    /// Said wherever an alpha feature that's off is asked for (a link, a notification), with a button to Settings.
    public static func offMessage(_ title: String) -> String {
        "\(title) is an alpha feature: turn it on in Settings → Alpha features."
    }

    public static let openSettingsButton = "Open Alpha features"
}

/// Every place Friends can surface, on the Mac, iPad and iPhone, and whether it shows (`on`: Friends is on here).
public struct FriendsGate: Equatable, Sendable {
    public let on: Bool

    public init(on: Bool) { self.on = on }
    public init(info: ServerInfo?) { on = AlphaFeatures.isOn(AlphaFeatures.friends, in: info) }

    public static let offMessage = AlphaFeatures.offMessage("Friends")

    /// The surfaces, by name, for the UI-logic test that goes through them with Friends off.
    public enum Surface: String, CaseIterable, Sendable {
        /// The People → Friends row in the sidebar / the iPhone's list (the Mac footer and the gear menu had it once).
        case friendsRow
        /// The count of new friends to set up, on that row.
        case badge
        /// The "choose what to share with <label>" sheet for a new friend.
        case newFriendSheet
        /// A notification about a friend (`friendId`), and tapping one.
        case friendNotification
        /// A Feed suggestion to ask a friend (sourceType friend, a check-in's).
        case feedAskFriend
        /// Friends' cards: a drafted answer, a suggestion, "always share".
        case friendCards
        /// A friend's answer in a chat (the quoted bubble), and the note it came as.
        case friendNotes
        /// "Shared with friends" on calendar connections, calendar apps and Privacy & Security.
        case calendarShared
        /// The Usage "Friends" line.
        case usageLine
        /// Opening a krewbot://friend or krewbot://friend-ask link: off, it says how to turn Friends on instead.
        case links
    }

    /// The Friends row (People in the sidebar and the iPhone's list) and its page.
    public var showsFriendsRow: Bool { on }

    /// The sheet that opens by itself for a new friend.
    public var showsNewFriendSheet: Bool { on }

    public func badge(_ toSetUp: Int) -> Int { on ? toSetUp : 0 }

    public func showsFeedPost(_ p: FeedPost) -> Bool { on || p.sourceType != .friend }

    /// Friends' cards are the tools named friend_… (the server's isFriendCard).
    public func showsApproval(_ a: Approval) -> Bool { on || !a.tool.hasPrefix("friend_") }

    /// A friend's words in a chat: a note from a friend (`from: "friend"`) or a finished ask's bubble.
    public func showsText(_ t: TextPart) -> Bool { on || (t.friend == nil && t.from != "friend") }

    /// A chat message: one that's only a friend's words isn't shown while Friends is off (its other parts are).
    /// One with no parts yet isn't a friend's: a reply that failed before its first word shows its error.
    public func showsMessage(_ m: Message) -> Bool {
        on || m.parts.isEmpty || m.parts.contains { if case .text(let t) = $0 { showsText(t) } else { true } }
    }

    /// A notification: one about a friend isn't shown while Friends is off.
    public func showsAlert(_ a: Alert) -> Bool { on || a.friendId == nil }

    public func calendarLine(_ line: String?) -> String? { on ? line : nil }

    public func usage(_ f: UsageInfo.FriendsTotals?) -> UsageInfo.FriendsTotals? { on ? f : nil }

    /// A krewbot:// link opened: whether it's Friends' (friend, friend-ask), which off is answered by offMessage.
    public static func isFriendsLink(_ url: URL) -> Bool {
        url.scheme == "krewbot" && (url.host == "friend" || url.host == "friend-ask")
    }
}

/// Every place Ideas (docs/localmuse/ideas.md, alpha since 2026-12-06) can surface on the Mac, iPad and iPhone, and
/// whether it shows. Unlike Friends, a server that doesn't list `ideas` among its alpha features doesn't have it: off.
public struct IdeasGate: Equatable, Sendable {
    public let on: Bool

    public init(on: Bool) { self.on = on }
    public init(info: ServerInfo?) { on = AlphaFeatures.isListedOn(AlphaFeatures.ideas, in: info) }

    public static let offMessage = AlphaFeatures.offMessage("Ideas")

    /// The surfaces, by name, for the test that goes through them with Ideas off and on.
    public enum Surface: String, CaseIterable, Sendable {
        /// The Ideas icon on the Mac's rail, the iPad's sidebar row and the iPhone's drawer row.
        case ideasRow
        /// The Ideas page itself: left open while it's turned off (from another device) it says Ideas is off.
        case ideasPage
        /// The ideas the session knows (Session.ideas): loaded on connect only while on, none shown while off.
        case ideasList
        /// The quoted idea above "Let's do it: <title>" in a chat (a message's `ideaId`).
        case ideaQuote
    }

    /// The Ideas row (rail, sidebar, drawer).
    public var showsIdeasRow: Bool { on }

    /// The Ideas page; off, the page shows IdeasOffView.
    public var showsIdeasPage: Bool { on }

    /// The quoted idea above a user message that started one.
    public func showsQuote(_ m: Message) -> Bool { on && m.ideaId != nil }
}
