import ActivityKit
import Foundation

struct ReplyAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        let phase: String
    }
    let serverId: String
    let chatId: String
    let messageId: String
    let started: Date
    // Immutable for this activity, even when another assistant comes to the front.
    // Optional so an activity started by the previous build still decodes.
    let assistantName: String?
    let avatarColor: String?
}
