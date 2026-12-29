// Tapping a notification opens what it's about, on the iPhone and the Mac (design §12, §16):
// the userInfo each kind of notification carries (an alert from the server, a browser that needs the
// person, an approval waiting or its reminder, a reminder, "Your message wasn't sent", a push opened by the
// notification service extension) becomes the app's action, and RootView carries it out once it can, also when the
// tap launched the app and nothing is connected yet.
import CryptoKit
import UserNotifications
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

final class NotificationRoutingTests: XCTestCase {
    private func decode<T: Decodable>(_ json: String) throws -> T { try JSONDecoder().decode(T.self, from: Data(json.utf8)) }

    private func approval(chat: String) throws -> Approval {
        try decode(#"{"id":7,"chatId":"\#(chat)","tool":"mail","action":"Send the report to Ana","status":"pending","createdAt":0,"expiresAt":0}"#)
    }

    private func browser(_ id: String, chat: String, takenOver: Bool) throws -> BrowserInfo {
        try decode(#"{"id":"\#(id)","chatId":"\#(chat)","url":"https://example.com","title":"Example","takenOver":\#(takenOver),"lastUsedAt":0}"#)
    }

    /// The router's tap on the main actor: what it left pending, and whether it brought the app forward.
    @MainActor
    private func tap(_ info: [AnyHashable: Any], isPush: Bool = false) async -> (pending: AppAction?, opened: Bool) {
        AppActions.shared.pending = nil
        var opened = false
        NotificationRouter.shared.onOpen = { opened = true }
        defer { NotificationRouter.shared.onOpen = nil }
        await NotificationRouter.shared.tapped(info, isPush: isPush)
        return (AppActions.shared.pending, opened)
    }

    @MainActor
    func testEachKindOfNotificationOpensWhatItsAbout() async throws {
        // A finished task or an urgent item from the server: its chat.
        let alert = LocalNotifications.alertRequest(Alert(chatId: "c1", messageId: "m1", trackingItemId: nil, browserId: nil, title: "Done", body: "Ready"))
        var t = await tap(alert.content.userInfo)
        XCTAssertEqual(t.pending, .openChat("c1"))
        XCTAssertTrue(t.opened, "the Mac brings its main window forward")
        XCTAssertEqual(AppActions.shared.tappedMessage, "m1", "its assistant hears it was opened")

        // "The assistant needs you in the browser": the live browser, not just its chat.
        let browser = LocalNotifications.alertRequest(Alert(chatId: "c1", messageId: nil, trackingItemId: nil, browserId: "b1", title: "Take over", body: "A bot check"))
        t = await tap(browser.content.userInfo)
        XCTAssertEqual(t.pending, .openBrowser("b1"))

        // An approval waiting (the Mac) and its reminders (both): the approval's chat.
        for reason in [nil, ReminderReason.fourHours, .expiryDay] {
            let request = LocalNotifications.approvalRequest(try approval(chat: "c9"), reminder: reason)
            t = await tap(request.content.userInfo)
            XCTAssertEqual(t.pending, .openChat("c9"), "approval notification (\(String(describing: reason)))")
        }

        // A reminder fired from the iPhone's local schedule: its chat.
        let schedule = Schedule(id: "s1", kind: .reminder, title: "Call the bank", prompt: nil, chatId: "c4", timeZone: TimeZone.current.identifier,
                                when: .cron("0 9 * * *"), paused: false, nextRunAt: nil, lastRunAt: nil,
                                upcoming: [Int64(Date().addingTimeInterval(3600).timeIntervalSince1970 * 1000)], createdAt: 0)
        let reminder = try XCTUnwrap(LocalNotifications.reminderRequests([schedule], now: Date()).first)
        t = await tap(reminder.content.userInfo)
        XCTAssertEqual(t.pending, .openChat("c4"))

        // "Your message wasn't sent. Tap to send.": its chat, sending again.
        t = await tap(LocalNotifications.unsentRequest(chatId: "c5").content.userInfo)
        XCTAssertEqual(t.pending, .sendUnsent("c5"))
    }

    @MainActor
    func testANotificationWithNothingToOpenJustBringsTheAppForward() async {
        AppActions.shared.pending = .newChat
        var opened = false
        NotificationRouter.shared.onOpen = { opened = true }
        defer { NotificationRouter.shared.onOpen = nil }
        // The relay's fixed text (nothing opened), or a chat id that isn't text.
        await NotificationRouter.shared.tapped(["aps": ["alert": "New activity in KrewBot"]])
        await NotificationRouter.shared.tapped(["chatId": 42, "browserId": ""])
        XCTAssertEqual(AppActions.shared.pending, .newChat, "what was pending is kept")
        XCTAssertTrue(opened)
        AppActions.shared.pending = nil
    }

    @MainActor
    func testAPushOpenedByTheExtensionOpensItsChatOrBrowser() async throws {
        let store = MemoryRelayPushStore()
        let assistant = try DeviceIdentity.ephemeral()
        let device = try DeviceIdentity.ephemeral()
        try store.remember(PushAssistant(key: assistant.signer.publicJWK, did: device.did), aid: assistant.did)
        let now = Date().timeIntervalSince1970
        func sealed(_ extra: Claims) throws -> String {
            var claims: Claims = ["aid": .string(assistant.did), "did": .string(device.did), "title": .string("Done"),
                                  "body": .string("The report is ready"), "iat": .number(now - 5)]
            for (k, v) in extra { claims[k] = v }
            let jws = try Signed.sign(.alert, claims, with: assistant.signer)
            let key = try store.pushKey(for: assistant.did)
            var sender = try HPKE.Sender(recipientKey: key.privateKey.publicKey, ciphersuite: PushKey.suite, info: Data(PushKey.info.utf8))
            let ct = try sender.seal(Data(jws.utf8), authenticating: Data())
            return (sender.encapsulatedKey + ct).base64URL
        }

        // As the relay pushes it: the fixed text, `sealed` in the payload.
        let chat = SignedAlert.content(["aps": ["alert": "New activity in KrewBot"], "sealed": try sealed(["chatId": .string("c1")])], store: store, now: now)
        XCTAssertEqual(chat.title, "Done")
        XCTAssertEqual(chat.body, "The report is ready")
        XCTAssertNil(chat.userInfo["sealed"], "the sealed alert isn't kept with the notification")
        var t = await tap(chat.userInfo)
        XCTAssertEqual(t.pending, .openChat("c1"))

        // The relay's own plain fields never choose a push's tap, also when the extension didn't run (no
        // mutable-content, or out of time): the app checks the signed alert again.
        NotificationRouter.shared.pushStore = store
        defer { NotificationRouter.shared.pushStore = nil }
        t = await tap(["aps": ["alert": "New activity in KrewBot"], "chatId": "c1", "messageId": "m9", "unsent": true, "browserId": "b2"], isPush: true)
        XCTAssertNil(t.pending)
        XCTAssertNil(AppActions.shared.tappedMessage)
        t = await tap(["sealed": try sealed(["chatId": .string("c1"), "messageId": .string("m1")]), "messageId": "m9"], isPush: true)
        XCTAssertEqual(AppActions.shared.tappedMessage, "m1")
        t = await tap(["sealed": try sealed(["chatId": .string("c1")]), "chatId": "c666", "unsent": true], isPush: true)
        XCTAssertEqual(t.pending, .openChat("c1"))

        let browser = SignedAlert.content(["sealed": try sealed(["chatId": .string("c1"), "browserId": .string("b2")])], store: store, now: now)
        t = await tap(browser.userInfo)
        XCTAssertEqual(t.pending, .openBrowser("b2"))

        // "<label> is now your friend" (2026-11-27): the tap opens what to share with them.
        let friend = SignedAlert.content(["sealed": try sealed(["chatId": .string("c1"), "friendId": .string("f1")])], store: store, now: now)
        t = await tap(friend.userInfo)
        XCTAssertEqual(t.pending, .openFriend("f1"))
        XCTAssertEqual(PendingStep.next(.openFriend("f1"), mainChat: "main", state: .connected, browsers: []), .openFriend("f1"))
        XCTAssertEqual(PendingStep.next(.openFriend("f1"), mainChat: "main", state: .connecting, browsers: []), .wait)
        XCTAssertEqual(PendingStep.next(.addFriendHere("krewbot://friend?x"), mainChat: "main", state: .connected, browsers: []),
                       .addFriend("krewbot://friend?x", here: true))

        // Not opened (another assistant's key signed it): the fixed text, and a tap just opens the app.
        let other = try DeviceIdentity.ephemeral()
        let forged = try Signed.sign(.alert, ["aid": .string(assistant.did), "did": .string(device.did), "title": .string("Pay now"), "body": .string("x"),
                                              "chatId": .string("c666"), "iat": .number(now - 5)], with: other.signer)
        let key = try store.pushKey(for: assistant.did)
        var sender = try HPKE.Sender(recipientKey: key.privateKey.publicKey, ciphersuite: PushKey.suite, info: Data(PushKey.info.utf8))
        let ct = try sender.seal(Data(forged.utf8), authenticating: Data())
        let refused = SignedAlert.content(["sealed": (sender.encapsulatedKey + ct).base64URL], store: store, now: now)
        XCTAssertNil(refused.title)
        XCTAssertNil(refused.userInfo["sealed"])
        t = await tap(refused.userInfo)
        XCTAssertNil(t.pending)
        XCTAssertTrue(t.opened)
    }

    /// A tap that launched the app (iPhone or Mac, killed before): the action waits, pending, until the session
    /// knows the main chat (from its cache or once connected), then opens what was tapped.
    @MainActor
    func testATapThatLaunchedTheAppOpensItsChatOnceTheSessionKnowsItsChats() async throws {
        let t = await tap(["chatId": "c1"])
        let action = try XCTUnwrap(t.pending)
        // Launching: no session yet, nothing cached.
        XCTAssertEqual(PendingStep.next(action, mainChat: nil, state: .connecting, browsers: []), .wait)
        // The cache (or the connection) knows the chats: the tapped chat, even before it's connected.
        XCTAssertEqual(PendingStep.next(action, mainChat: "main", state: .connecting, browsers: []), .openChat("c1"))
        XCTAssertEqual(PendingStep.next(action, mainChat: "main", state: .offline(.unreachable("away")), browsers: []), .openChat("c1"))
        XCTAssertEqual(PendingStep.next(.sendUnsent("c5"), mainChat: nil, state: .connecting, browsers: []), .wait)
        XCTAssertEqual(PendingStep.next(.sendUnsent("c5"), mainChat: "main", state: .connecting, browsers: []), .sendUnsent("c5"))
    }

    @MainActor
    func testABrowserTapWaitsForTheConnectionThenOpensTheLiveViewInControl() throws {
        let action = AppAction.openBrowser("b1")
        XCTAssertEqual(PendingStep.next(action, mainChat: "main", state: .connecting, browsers: []), .wait, "the browser list needs the connection")
        XCTAssertEqual(PendingStep.next(action, mainChat: "main", state: .connected, browsers: [try browser("b1", chat: "c3", takenOver: false)]),
                       .openBrowser("b1", chat: "c3", takeOver: true))
        // Already in the person's control (from the other device): opened, not taken over again.
        XCTAssertEqual(PendingStep.next(action, mainChat: "main", state: .connected, browsers: [try browser("b1", chat: "c3", takenOver: true)]),
                       .openBrowser("b1", chat: "c3", takeOver: false))
        // Closed before the tap: the main chat, where the assistant says what happened.
        XCTAssertEqual(PendingStep.next(action, mainChat: "main", state: .connected, browsers: []), .openChat("main"))
    }

    /// "Remind me on my Mac" with the Mac's notifications off: nothing delivered, and it says so (the iPhone shows why).
    @MainActor
    func testARemindAskedFromElsewhereFailsWhenNotificationsAreOff() async {
        let request = UNNotificationRequest(identifier: "r", content: UNMutableNotificationContent(), trigger: nil)
        let outcome = await LocalNotifications.deliverUnlessOff(request, status: { .denied })
        XCTAssertEqual(outcome, .off)
    }

    /// Several reminders while macOS's question is up: each is kept, to be delivered once it's allowed.
    @MainActor
    func testRemindersAskedWhileMacOSAsksAreAllKept() async {
        LocalNotifications.waitingForPermission = [] // the question is up
        defer { LocalNotifications.waitingForPermission = nil }
        for id in ["a", "b"] {
            let request = UNNotificationRequest(identifier: id, content: UNMutableNotificationContent(), trigger: nil)
            let outcome = await LocalNotifications.deliverUnlessOff(request, status: { .notDetermined })
            XCTAssertEqual(outcome, .asking)
        }
        XCTAssertEqual(LocalNotifications.waitingForPermission?.map(\.identifier), ["a", "b"])
    }
}
