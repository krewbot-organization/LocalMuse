// Friends is an alpha feature (docs/localmuse/alpha-features.md): while it's off for an assistant, nothing of it
// shows on the Mac, iPad or iPhone. Every surface (FriendsGate.Surface) is gone through with Friends off, then on,
// on a real Session fed the server's own frames; a new surface added to the enum fails to compile here until it's
// checked too. Opening a Friends link while it's off says how to turn it on instead of adding anyone.
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

@MainActor
final class FriendsAlphaTests: XCTestCase {
    private var creds: ServerCredentials {
        ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: ["wss://192.0.2.1:47111"], fingerprint: "f", deviceId: "d1")
    }

    private func frame(_ json: [String: Any]) throws -> EventEnvelope {
        try JSONDecoder().decode(EventEnvelope.self, from: JSONSerialization.data(withJSONObject: json))
    }

    private func info(friends: Bool?) throws -> [String: Any] {
        var i = try JSONSerialization.jsonObject(with: Data(contentsOf: FixtureTests.dir.appendingPathComponent("server-info.json"))) as! [String: Any]
        if let friends {
            i["alpha"] = [["id": "friends", "title": "Friends", "description": "d", "enabled": friends]]
        } else {
            i.removeValue(forKey: "alpha")
        }
        return i
    }

    /// A session that knows a friend sharing the calendar, a new friend to set up, a friend's card and a mail card,
    /// an "ask a friend" Feed suggestion and a mail one, and a chat with a friend's answer and an ordinary note.
    private func session(friends on: Bool) throws -> (Session, [Alert]) {
        let s = Session(credentials: creds)
        var alerts: [Alert] = []
        s.onAlert = { alerts.append($0) }
        s.apply(try frame(["type": "server.updated", "info": try info(friends: true)]))
        s.apply(try frame(["type": "friend.upserted", "seq": 1, "friend": [
            "id": "3f2a9c", "name": "Marco", "theirName": "Marco R", "status": "friends", "createdAt": 0, "updatedAt": 0,
            "sharing": ["mode": "on-request", "calendar": "free-busy", "label": "Marco"],
        ]]))
        s.apply(try frame(["type": "friend.upserted", "seq": 2, "friend": [
            "id": "9d", "name": "Ana", "theirName": "Ana", "status": "friends", "createdAt": 0, "updatedAt": 0, "sharing": [:],
        ]]))
        for (id, tool) in [(1, "friend_draft"), (2, "mail")] {
            s.apply(try frame(["type": "approval.upserted", "seq": 2 + id, "approval": [
                "id": id, "chatId": "c1", "tool": tool, "action": "Send", "status": "pending", "createdAt": 0, "expiresAt": 0,
            ]]))
        }
        for (seq, (id, type)) in [("p1", "friend"), ("p2", "gmail")].enumerated() {
            s.apply(try frame(["type": "feed.upserted", "seq": 5 + seq, "post": [
                "id": id, "title": "t", "body": "b", "sourceType": type, "sourceRef": "\(type):x", "status": "active",
                "createdAt": 1, "updatedAt": 1,
            ]]))
        }
        s.apply(try frame(["type": "server.updated", "info": try info(friends: on)]))
        s.apply(try frame(["type": "alert", "chatId": "c1", "friendId": "3f2a9c", "title": "Marco is now your friend", "body": "b"]))
        s.apply(try frame(["type": "alert", "chatId": "c1", "title": "Morning", "body": "b"]))
        return (s, alerts)
    }

    private func message(_ parts: [[String: Any]]) throws -> Message {
        try JSONDecoder().decode(Message.self, from: JSONSerialization.data(withJSONObject: [
            "id": "m1", "chatId": "c1", "author": "system", "status": "complete", "createdAt": 0, "parts": parts,
        ]))
    }

    private func check(_ surface: FriendsGate.Surface, on: Bool) throws {
        let (s, alerts) = try session(friends: on)
        let gate = s.friendsGate
        XCTAssertEqual(gate.on, on)
        let friendNote = try message([["type": "text", "text": "Marco's assistant: free Thursday", "from": "friend",
                                       "friend": ["label": "Marco", "outcome": "answer", "answer": "Free Thursday"]]])
        let both = try message([["type": "text", "text": "From Marco", "from": "friend"], ["type": "text", "text": "Saved."]])
        switch surface {
        case .friendsRow:
            XCTAssertEqual(gate.showsFriendsRow, on, "People → Friends in the list (Mac, iPad, iPhone)")
        case .badge:
            XCTAssertEqual(gate.badge(s.friendsToSetUp.count), on ? 1 : 0)
            XCTAssertEqual(s.friendsToSetUp.isEmpty, !on)
        case .newFriendSheet:
            XCTAssertEqual(gate.showsNewFriendSheet, on)
        case .friendNotification:
            XCTAssertEqual(alerts.map(\.title), on ? ["Marco is now your friend", "Morning"] : ["Morning"])
            // A tap on one from before it was turned off: just the main chat.
            XCTAssertEqual(PendingStep.next(.openFriend("3f2a9c"), mainChat: "main", state: .connected, browsers: [], friendsOn: on),
                           on ? .openFriend("3f2a9c") : .openChat("main"))
        case .feedAskFriend:
            XCTAssertEqual(s.feedPosts.map(\.id).sorted(), on ? ["p1", "p2"] : ["p2"])
        case .friendCards:
            XCTAssertEqual(s.approvals.map(\.tool).sorted(), on ? ["friend_draft", "mail"] : ["mail"])
            XCTAssertEqual(s.pendingApprovals.count, on ? 2 : 1, "Needs you, and the Mac's approval notifications")
        case .friendNotes:
            XCTAssertEqual(gate.showsMessage(friendNote), on)
            XCTAssertTrue(gate.showsMessage(both), "a message with something else in it stays")
            // Seen 2026-12-11: replies that failed before their first word (an error, no parts) were hidden.
            let failed = try JSONDecoder().decode(Message.self, from: JSONSerialization.data(withJSONObject: [
                "id": "m2", "chatId": "c1", "author": "agent", "status": "error", "createdAt": 0, "parts": [],
                "error": "The model stopped",
            ]))
            XCTAssertTrue(gate.showsMessage(failed), "a failed reply with no words still shows its error")
            if case .text(let t) = friendNote.parts[0] { XCTAssertEqual(gate.showsText(t), on) } else { XCTFail() }
        case .calendarShared:
            // Connections, calendar apps and Privacy & Security all show Session.calendarSharedWithFriends.
            XCTAssertEqual(s.calendarSharedWithFriends != nil, on)
        case .usageLine:
            let usage = try JSONDecoder().decode(UsageInfo.FriendsTotals.self, from: Data(#"""
            {"today":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"runs":1},"month":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"runs":1}}
            """#.utf8))
            XCTAssertEqual(gate.usage(usage) != nil, on)
        case .links:
            for action in [AppAction.addFriend("krewbot://friend?x"), .addFriendHere("krewbot://friend?x"), .askFriend("krewbot://friend-ask?f=1&m=hi")] {
                let step = PendingStep.next(action, mainChat: "main", state: .connected, browsers: [], friendsOn: on)
                if on { XCTAssertNotEqual(step, .friendsOff) } else { XCTAssertEqual(step, .friendsOff, "\(action): never added silently") }
            }
            XCTAssertTrue(FriendsGate.isFriendsLink(URL(string: "krewbot://friend?x")!))
            XCTAssertTrue(FriendsGate.isFriendsLink(URL(string: "krewbot://friend-ask?f=1")!))
            XCTAssertFalse(FriendsGate.isFriendsLink(URL(string: "krewbot://pair?x")!))
        }
    }

    func testWithFriendsOffNothingOfItShowsAnywhere() throws {
        for surface in FriendsGate.Surface.allCases { try check(surface, on: false) }
    }

    func testWithFriendsOnEverythingIsBack() throws {
        for surface in FriendsGate.Surface.allCases { try check(surface, on: true) }
    }

    func testOffSaysHowToTurnItOn() {
        XCTAssertEqual(FriendsGate.offMessage, "Friends is an alpha feature: turn it on in Settings → Alpha features.")
        XCTAssertEqual(AlphaFeatures.openSettingsButton, "Open Alpha features")
        XCTAssertEqual(SettingsPage.alpha.title, "Alpha features")
        XCTAssertTrue(SettingsPage.alpha.matches("friends"))
    }

    func testAnOlderServerHasNoAlphaFeaturesAndUnknownInfoShowsNothing() throws {
        XCTAssertFalse(AlphaFeatures.isOn("friends", in: nil), "nothing flashes in before the info is known")
        let old = try JSONDecoder().decode(ServerInfo.self, from: JSONSerialization.data(withJSONObject: try info(friends: nil)))
        XCTAssertNil(old.alpha)
        XCTAssertTrue(AlphaFeatures.isOn("friends", in: old), "a server from before alpha features: Friends as it was")
        XCTAssertTrue(AlphaFeatures.isOn("something-else", in: try JSONDecoder().decode(ServerInfo.self,
            from: JSONSerialization.data(withJSONObject: try info(friends: false)))))
    }
}
