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
}
