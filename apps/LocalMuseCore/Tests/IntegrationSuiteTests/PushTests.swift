// Pushes with the app closed (cloud D114): the person's iPhone, played by LocalMuseCore, registers for push as the
// published app does (its APNs token, a push key per assistant, the lm-pushgrant), then closes; the assistant
// alerts it through the relay, which captures what it would have sent APNs (the staging relay's `GET /test/push`;
// the local relay answers the same). Each captured push is opened by the notification service extension's own code
// (SignedAlert.open with the device's push keys) into the title and body the person sees.
import XCTest
@testable import LocalMuseCore

final class PushTests: XCTestCase {
    /// The published iPhone app's bundle ID: the relay's APNs topic (server PUBLISHED_TOPIC).
    static let topic = "com.krewbot.ios"

    /// The iPhone app registered for push and connected once (its grant sent), then closed: the APNs token it
    /// registered and the keys its extension opens alerts with.
    @MainActor
    func registerThenClose(_ phone: Install, _ creds: ServerCredentials) async throws -> (token: String, store: MemoryRelayPushStore) {
        let token = (0..<32).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
        let store = MemoryRelayPushStore()
        let s = phone.session(creds)
        s.relayPush = store
        s.pushAddress = PushTokenParams(token: token, environment: .sandbox, topic: Self.topic)
        s.start()
        try await Suite.wait("connected", timeout: 60) { s.state == .connected }
        XCTAssertNotNil(store.storedPushKey(for: try XCTUnwrap(creds.relay?.aid)), "a push key for the assistant")
        s.stop()
        return (token, store)
    }

    /// Waits for a push to `token` that the extension opens to `title`: what the person sees.
    @MainActor
    func shown(_ token: String, _ store: MemoryRelayPushStore, title: String, timeout: Double = 60) async throws -> SealedPush {
        var found: SealedPush?
        try await Suite.wait("a push titled \(title)", timeout: timeout) {
            let pushes = (try? await Suite.pushes(token: token)) ?? []
            found = pushes.compactMap { p in p["sealed"]?.string.flatMap { SignedAlert.open($0, store: store) } }.first { $0.title == title }
            return found != nil
        }
        return try XCTUnwrap(found)
    }

    // MARK: a person's own Mac assistant

    /// A self-hosted server (its own scripted model), and an iPhone paired with it through the relay.
    @MainActor
    func selfHostedPhone() async throws -> (server: [String: JSONValue], phone: Install, creds: ServerCredentials) {
        let server = try await Suite.ask("selfhosted/start")
        let link = try Suite.text(await Suite.ask("selfhosted/link", ["id": server["id"]!]), "link")
        guard case .direct(var out) = try PairingLink(link: link) else { throw XCTSkip("not a direct link") }
        out.addresses = ["wss://127.0.0.1:9"] // away from home: through the relay
        let phone = try Install(hardware("push"))
        let creds = try await Pairing.pair(out, deviceName: "Suite iPhone", platform: .iphone, identity: phone.identity, relayClient: phone.client)
        return (server, phone, creds)
    }

    @MainActor
    func checkSelfHosted(_ what: String) async throws {
        let (server, phone, creds) = try await selfHostedPhone()
        let (token, store) = try await registerThenClose(phone, creds)
        let want = try await Suite.ask("selfhosted/trigger", ["id": server["id"]!, "what": .string(what)])
        let alert = try await shown(token, store, title: try Suite.text(want, "title"))
        XCTAssertEqual(alert.body, try Suite.text(want, "body"))
        XCTAssertNotNil(alert.chatId, "a tap opens the chat")
        let pushes = try await Suite.pushes(token: token)
        guard case .object(let to)? = pushes.first?["to"] else { return XCTFail("no device in \(pushes)") }
        XCTAssertEqual(to["token"]?.string, token, "posted to the device's APNs token")
        XCTAssertEqual(to["env"]?.string, "sandbox")
    }

    /// A scheduled task finished while the app was closed: its result arrives as the task's title and the reply.
    @MainActor
    func testAMessageWithTheAppClosedIsPushedAndOpened() async throws { try await checkSelfHosted("message") }

    /// A command waits for approval while the app is closed: "Approval #N is waiting" with the command.
    @MainActor
    func testAnApprovalWithTheAppClosedIsPushedAndOpened() async throws { try await checkSelfHosted("approval") }

    /// The check-in finds something urgent: the Tracking item's title and status.
    @MainActor
    func testTheCheckInsUrgentItemIsPushedAndOpened() async throws { try await checkSelfHosted("checkin") }

    // MARK: a hosted assistant

    /// Deleted with its account (D91, D113): the assistant says goodbye to every paired device through its push path,
    /// and the closed app shows "This assistant was deleted with its account."
    @MainActor
    func testTheGoodbyeNoteReachesAClosedApp() async throws {
        let hosted = try await Suite.ask("hosted/new")
        let phone = try Install(hardware("push-hosted"))
        let creds = try await joinHosted(hosted, phone, name: "Hosted iPhone", platform: .iphone).0
        let (token, store) = try await registerThenClose(phone, creds)
        // The assistant's link sees the app gone before it's told to say goodbye.
        try await Task.sleep(nanoseconds: 3_000_000_000)
        _ = try await Suite.ask("hosted/goodbye", ["id": hosted["id"]!])
        let alert = try await shown(token, store, title: "KrewBot", timeout: 90)
        XCTAssertEqual(alert.body, "This assistant was deleted with its account.")
    }
}
