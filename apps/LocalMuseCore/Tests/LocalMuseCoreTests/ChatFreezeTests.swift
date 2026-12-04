// F-10 (QA of 0.11.0): the iPhone froze at 100% CPU in a chat with a worker and its approval. The bottom marker
// crossing the screen's edge re-ran the whole chat, each row re-checked the whole conversation, and the new
// layout moved the marker back across the edge: without end. Hosted off screen (nothing is shown).
#if os(macOS)
import AppKit
import SwiftUI
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

@MainActor
final class ChatFreezeTests: XCTestCase {
    func testTheEndMarkerCrossingTheEdgeDoesNotRunTheWholeChatAgain() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("chat-freeze-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let chat = Chat(id: "c1", kind: .main, title: "Main", createdAt: 0, lastActivityAt: 0, archived: false, unreadCount: 0, busy: false)
        let messages = (0..<200).map { (i: Int) -> Message in
            let text = "Message \(i): " + String(repeating: "words to wrap ", count: i % 7 + 1)
            return Message(id: String(format: "m%04d", i), chatId: "c1", author: i % 2 == 0 ? .user : .agent, createdAt: Int64(i) * 1000,
                           status: .complete, parts: [.text(TextPart(text: text))], error: nil)
        }
        // A worker of this chat waiting on its approval (shown in the chat and in the tray).
        let approval = try JSONDecoder().decode(Approval.self, from: Data("""
            {"id": 1, "chatId": "w1", "parentChatId": "c1", "tool": "Bash", "action": "git push", "status": "pending", "createdAt": 0, "expiresAt": 0}
            """.utf8))
        SessionCache(directory: dir, serverId: "s1").save(.init(chats: [chat], messages: ["c1": messages], approvals: [approval], info: nil))
        let s = Session(credentials: ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: [], fingerprint: "f", deviceId: "d1"),
                        cacheDirectory: dir)
        s.apply(try JSONDecoder().decode(EventEnvelope.self, from: Data("""
            {"type": "worker.upserted", "worker": {"id": "w1", "title": "Ship it", "chatId": "c1", "state": "running", "startedAt": 0}}
            """.utf8)))

        let window = NSWindow(contentRect: NSRect(x: -10_000, y: -10_000, width: 400, height: 700), styleMask: .borderless,
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: ChatView(session: s, chat: chat))
        window.orderFrontRegardless()
        defer { window.close() }
        RunLoop.main.run(until: Date().addingTimeInterval(1.5)) // laid out, at the end
        let scroll = try XCTUnwrap(Self.scrollView(in: try XCTUnwrap(window.contentView)))

        // The end marker at the edge: each layout pass moves it just in view, then just out of it, for about a second.
        ChatView.bodyRuns = 0
        let clip = scroll.contentView
        let end = (scroll.documentView?.frame.height ?? 0) - clip.bounds.height
        for k in 0..<40 {
            clip.scroll(to: NSPoint(x: 0, y: end - (k % 2 == 0 ? 0 : 60)))
            scroll.reflectScrolledClipView(clip)
            RunLoop.main.run(until: Date().addingTimeInterval(0.025))
        }
        XCTAssertLessThanOrEqual(ChatView.bodyRuns, 20, "the chat ran again on each crossing")
    }

    private static func scrollView(in view: NSView) -> NSScrollView? {
        if let s = view as? NSScrollView { return s }
        return view.subviews.lazy.compactMap { scrollView(in: $0) }.first
    }
}
#endif
