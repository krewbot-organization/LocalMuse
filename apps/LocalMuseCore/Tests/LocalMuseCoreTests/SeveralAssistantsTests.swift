// Several assistants on one device (decided 2026-11-24): the switcher's list (order, the one in front, forgetting),
// notifications that say which assistant they're from, and a tap that switches to it before opening its chat.
import CryptoKit
import UserNotifications
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

@MainActor
final class SeveralAssistantsTests: XCTestCase {
    private var cache: URL!
    private var defaults: UserDefaults!
    private var suite: String!

    override func setUp() async throws {
        cache = FileManager.default.temporaryDirectory.appendingPathComponent("several-\(UUID().uuidString)")
        suite = "several-\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suite)
        AppActions.shared.finish()
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: cache)
        defaults.removePersistentDomain(forName: suite)
        AppActions.shared.finish()
    }

    private func creds(_ id: String, aid: String? = nil) -> ServerCredentials {
        let relay = aid.map {
            RelayCredentials(relayURL: URL(string: "wss://relay.example")!, aid: $0,
                             assistantKey: PublicJWK(kty: "EC", crv: "P-256", x: "x", y: "y"), pass: "", deviceId: "d")
        }
        return ServerCredentials(serverId: id, name: "Assistant \(id)", token: "", addresses: [], fingerprint: "", relay: relay)
    }

    /// Sessions that never connect: no addresses, and only the iPhone's policy (the one in front starts).
    private func list(defaults: UserDefaults? = nil) -> AssistantList {
        AssistantList(keepsAllConnected: false, defaults: defaults ?? self.defaults) { [cache] c in
            Session(credentials: c, cacheDirectory: cache)
        }
    }

    func testSignOutBeforeStatusRefreshKeepsDirectPairings() throws {
        let l = list()
        l.pause()
        var cloud = creds("cloud", aid: "C")
        cloud.joinedAccount = "owner"
        let restored = try JSONDecoder().decode(ServerCredentials.self, from: JSONEncoder().encode(cloud))
        l.add(creds("mac", aid: "M"))
        l.add(restored)
        l.forgetAccountSessions([])
        XCTAssertEqual(l.sessions.map(\.credentials.serverId), ["mac"])
        XCTAssertEqual(l.activeId, "mac")
    }

    func testRemovalQueueIsSeparateFromNewPairing() throws {
        let id = UUID().uuidString
        var old = creds(id)
        old.deviceId = "old"
        var fresh = old
        fresh.deviceId = "new"
        defer {
            CredentialStore.finishRemoval(old)
            CredentialStore.delete(serverId: id)
        }
        try CredentialStore.queueRemoval(old)
        try CredentialStore.save(fresh)
        XCTAssertEqual(CredentialStore.pendingRemovals().filter { $0.serverId == id }, [old])
        CredentialStore.finishRemoval(old)
        XCTAssertEqual(CredentialStore.load(serverId: id), fresh)
        XCTAssertFalse(CredentialStore.pendingRemovals().contains(old))
    }

    func testColdNotificationWaitsUntilAllAssistantsAreRestored() {
        let l = list()
        l.pause()
        AppActions.shared.pending = .openChat("chat")
        AppActions.shared.pendingAssistant = "B"
        l.restore([creds("A"), creds("B")])
        XCTAssertEqual(l.activeId, "B")
        XCTAssertEqual(AppActions.shared.pending, .openChat("chat"))
    }

    func testAddingSwitchingMovingAndForgetting() {
        let l = list()
        l.add(creds("a"))
        l.add(creds("b"))
        XCTAssertEqual(l.active?.credentials.serverId, "b", "a new assistant comes to the front")
        l.add(creds("c"), activate: false)
        XCTAssertEqual(l.sessions.map(\.credentials.serverId), ["a", "b", "c"])
        XCTAssertEqual(l.active?.credentials.serverId, "b")

        l.activate(at: 0)
        XCTAssertEqual(l.active?.credentials.serverId, "a")
        XCTAssertTrue(l.sessions[1].paused, "the iPhone lets the one it left go: its alerts come by push")
        l.activateNext(-1)
        XCTAssertEqual(l.active?.credentials.serverId, "c", "previous wraps round")

        l.move("c", by: -1)
        XCTAssertEqual(l.sessions.map(\.credentials.serverId), ["a", "c", "b"])

        // Forgetting the one in front brings the next one forward.
        l.forget("c")
        XCTAssertEqual(l.sessions.map(\.credentials.serverId), ["a", "b"])
        XCTAssertEqual(l.active?.credentials.serverId, "b")

        // The same assistant paired again replaces its session in place.
        let before = l.sessions[0]
        var again = creds("a")
        again.token = "new"
        l.add(again, activate: false)
        XCTAssertEqual(l.sessions.count, 2)
        XCTAssertFalse(l.sessions[0] === before)
        XCTAssertEqual(l.sessions[0].credentials.token, "new")
        l.stopAll()
    }

    /// Navigation: the rail and the switcher only once there's a choice (two assistants); with one, none.
    func testTheSwitcherShowsOnlyWithTwoOrMore() {
        let l = list()
        l.add(creds("a"))
        XCTAssertFalse(l.showsSwitcher)
        l.add(creds("b"))
        XCTAssertTrue(l.showsSwitcher)
        l.forget("b")
        XCTAssertFalse(l.showsSwitcher)
        l.stopAll()
    }

    func testEveryAssistantHereHasItsOwnFace() {
        // Two left on the default colour: the first (by server id) keeps it, the other gets one nobody uses.
        XCTAssertEqual(AssistantList.faceColors([("b", "coral"), ("a", "coral")]), ["b": "ocean"])
        // A colour someone chose is kept, and skipped for the others.
        XCTAssertEqual(AssistantList.faceColors([("a", "coral"), ("b", "ocean"), ("c", "coral")]), ["c": "forest"])
        // Different colours already: nothing changes; one assistant alone: nothing either.
        XCTAssertEqual(AssistantList.faceColors([("a", "lilac"), ("b", "coral")]), [:])
        XCTAssertEqual(AssistantList.faceColors([("a", "coral")]), [:])

        // The list gives each session its colour here, and the session shows it.
        let l = list()
        let a = l.add(creds("a"))
        let b = l.add(creds("b"))
        XCTAssertNil(a.faceColorHere)
        XCTAssertEqual(b.faceColorHere, "ocean")
        XCTAssertEqual(b.avatarColor, "ocean")
        l.forget("a")
        XCTAssertNil(b.faceColorHere, "alone again: its own colour")
        l.stopAll()
    }

    func testTheOrderAndTheOneInFrontAreKept() {
        let first = list()
        first.add(creds("a"))
        first.add(creds("b"))
        first.add(creds("c"))
        first.move("c", by: -2)
        first.activate("a")
        first.stopAll()

        let next = list()
        next.restore([creds("a"), creds("b"), creds("c")])
        XCTAssertEqual(next.sessions.map(\.credentials.serverId), ["c", "a", "b"])
        XCTAssertEqual(next.active?.credentials.serverId, "a")
        next.stopAll()
    }

    func testANotificationNamesItsAssistantOnlyOnceThereAreSeveral() {
        let l = list()
        l.pause()
        let a = l.add(creds("a", aid: "aid-a"))
        XCTAssertEqual(l.source(for: a), NotificationSource(id: "aid-a", name: nil), "one assistant: nothing to tell apart")
        let b = l.add(creds("b"))
        XCTAssertEqual(l.source(for: a), NotificationSource(id: "aid-a", name: "Assistant a"))
        XCTAssertEqual(l.source(for: b).id, "b", "without a relay route, its server id")
        XCTAssertTrue(l.session(for: "aid-a") === a)
        XCTAssertTrue(l.session(for: "a") === a)
        l.stopAll()
    }

    func testLocalNotificationsCarryTheirAssistant() {
        let source = NotificationSource(id: "aid-a", name: "Ada")
        let alert = LocalNotifications.alertRequest(Alert(chatId: "c1", messageId: "m1", trackingItemId: nil, browserId: nil, title: "Done", body: "Ready"),
                                                    from: source)
        XCTAssertEqual(alert.content.subtitle, "Ada")
        XCTAssertEqual(alert.content.threadIdentifier, "aid-a")
        XCTAssertEqual(alert.content.userInfo[NotificationKeys.assistant] as? String, "aid-a")
        XCTAssertEqual(alert.identifier, "aid-a/alert-m1")

        // Two assistants' "unsent" don't replace each other, and the one with no name shows none.
        let unsentA = LocalNotifications.unsentRequest(chatId: "c1", from: source)
        let unsentB = LocalNotifications.unsentRequest(chatId: "c1", from: NotificationSource(id: "b", name: nil))
        XCTAssertNotEqual(unsentA.identifier, unsentB.identifier)
        XCTAssertEqual(unsentB.content.subtitle, "")

        // Reminders are kept apart per assistant, so syncing one leaves the other's alone.
        let schedule = Schedule(id: "s1", kind: .reminder, title: "Call the bank", prompt: nil, chatId: "c4", timeZone: TimeZone.current.identifier,
                                when: .cron("0 9 * * *"), paused: false, nextRunAt: nil, lastRunAt: nil,
                                upcoming: [Int64(Date().addingTimeInterval(3600).timeIntervalSince1970 * 1000)], createdAt: 0)
        let reminder = LocalNotifications.reminderRequests([schedule], from: source, now: Date())[0]
        XCTAssertTrue(reminder.identifier.hasPrefix("reminder@aid-a/"))
        XCTAssertEqual(reminder.content.userInfo[NotificationKeys.assistant] as? String, "aid-a")
    }

    func testATapOnAnotherAssistantsNotificationSwitchesToItFirst() async {
        let l = list()
        l.pause()
        l.add(creds("a", aid: "aid-a"))
        l.add(creds("b", aid: "aid-b"))
        XCTAssertEqual(l.active?.credentials.serverId, "b")

        let request = LocalNotifications.alertRequest(Alert(chatId: "c1", messageId: "m1", trackingItemId: nil, browserId: nil, title: "Done", body: "Ready"),
                                                      from: NotificationSource(id: "aid-a", name: "Assistant a"))
        await NotificationRouter.shared.tapped(request.content.userInfo)
        // The list follows on the next turn of the main actor.
        for _ in 0..<20 where l.active?.credentials.serverId != "a" { await Task.yield() }
        XCTAssertEqual(l.active?.credentials.serverId, "a")
        XCTAssertEqual(AppActions.shared.pending, .openChat("c1"), "left for that assistant's RootView")
        XCTAssertEqual(AppActions.shared.pendingAssistant, "aid-a")

        // An action for a forgotten assistant must never reach the active one.
        AppActions.shared.finish()
        await NotificationRouter.shared.tapped(["chatId": "c2", NotificationKeys.assistant: "gone"])
        for _ in 0..<20 where AppActions.shared.pendingAssistant != nil { await Task.yield() }
        XCTAssertNil(AppActions.shared.pendingAssistant)
        XCTAssertNil(AppActions.shared.pending)
        XCTAssertEqual(l.active?.credentials.serverId, "a")
        l.stopAll()
    }

    func testAPushedAlertNamesItsAssistantWhenThePhoneHasSeveral() throws {
        let store = MemoryRelayPushStore()
        let device = try DeviceIdentity.ephemeral()
        let ada = try DeviceIdentity.ephemeral(), bo = try DeviceIdentity.ephemeral()
        try store.remember(PushAssistant(key: ada.signer.publicJWK, did: device.did, name: "Ada"), aid: ada.did)
        let now = Date().timeIntervalSince1970
        func sealed(by assistant: DeviceIdentity) throws -> String {
            let jws = try Signed.sign(.alert, ["aid": .string(assistant.did), "did": .string(device.did), "title": .string("Done"),
                                               "body": .string("Ready"), "chatId": .string("c1"), "iat": .number(now - 5)], with: assistant.signer)
            var sender = try HPKE.Sender(recipientKey: try store.pushKey(for: assistant.did).privateKey.publicKey, ciphersuite: PushKey.suite,
                                         info: Data(PushKey.info.utf8))
            let ct = try sender.seal(Data(jws.utf8), authenticating: Data())
            return (sender.encapsulatedKey + ct).base64URL
        }

        var opened = SignedAlert.content(["sealed": try sealed(by: ada)], store: store, now: now)
        XCTAssertEqual(opened.title, "Done")
        XCTAssertNil(opened.subtitle, "one assistant: no name")
        XCTAssertEqual(opened.thread, ada.did)
        XCTAssertEqual(opened.userInfo[NotificationKeys.assistant] as? String, ada.did)

        try store.remember(PushAssistant(key: bo.signer.publicJWK, did: device.did, name: "Bo"), aid: bo.did)
        opened = SignedAlert.content(["sealed": try sealed(by: bo)], store: store, now: now)
        XCTAssertEqual(opened.subtitle, "Bo")
        XCTAssertEqual(opened.userInfo[NotificationKeys.assistant] as? String, bo.did)
        XCTAssertEqual(opened.userInfo["chatId"] as? String, "c1")
    }
}
