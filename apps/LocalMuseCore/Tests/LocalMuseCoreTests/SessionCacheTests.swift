// The offline cache shows the last chats at launch, before the assistant answers.
import XCTest
@testable import LocalMuseCore

@MainActor
final class SessionCacheTests: XCTestCase {
    /// A chat saved mid-reply came back busy: the stop button and typing dots showed until the server said
    /// otherwise, or for as long as a hosted assistant dozed (2026-12-01). Busy is the server's to say.
    func testAChatSavedMidReplyIsNotBusyAtLaunch() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("cache-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let chat = Chat(id: "c1", kind: .main, title: "Main", createdAt: 0, lastActivityAt: 0, archived: false, unreadCount: 0, busy: true)
        SessionCache(directory: dir, serverId: "s1").save(.init(chats: [chat], messages: [:], approvals: [], info: nil))
        let creds = ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: [], fingerprint: "f", deviceId: "d1")
        let s = Session(credentials: creds, cacheDirectory: dir)
        XCTAssertEqual(s.chats.map(\.id), ["c1"])
        XCTAssertEqual(s.chats.first?.busy, false)
    }
}
