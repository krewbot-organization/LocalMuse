// A hosted assistant (the cloud made it for a new Apple ID; its Machine runs the real server), with the person's iPhone
// played by LocalMuseCore: the first join with Sign in with Apple (D184), the account's voucher past the relay's
// monthly limit, waking the assistant from its sleep by opening the app, and the monthly-limit text when its hours
// are used up (D96). Each test asks for its own customer and assistant. Side effects: the gateway's mirror of the
// assistant's devices (and, D144, their names at the admin and console), the relay's count, the wake requests.
import XCTest
@testable import LocalMuseCore

final class HostedTests: XCTestCase {
    var hosted: [String: JSONValue] = [:]
    var relayURL: URL!

    override func setUp() async throws {
        relayURL = try Suite.require().relay
        hosted = try await Suite.ask("hosted/new")
    }

    var id: JSONValue { hosted["id"]! }
    var aid: String { hosted["aid"]?.string ?? "" }

    /// Joins the hosted assistant with its Apple ID through the relay, as AccountJoin does (the first device: the root).
    @MainActor
    func join(_ i: Install, platform: Platform = .iphone, approver: KrewBotAccount? = nil) async throws -> ServerCredentials {
        try await joinHosted(hosted, i, name: platform == .mac ? "Hosted Mac" : "Hosted iPhone", platform: platform, approver: approver).0
    }

    /// D184: the first device joins with Sign in with Apple; a later one pairs with the normal Add device on a Mac
    /// paired with the hosted assistant (a relay-only code: no home network), and the gateway mirrors it.
    @MainActor
    func testAMacSignedInWithAppleAddsAniPhoneWithAddDevice() async throws {
        let mac = try Install(hardware("hosted-mac"), kind: .deviceCheck)
        let macCreds = try await joinHosted(hosted, mac, name: "Lee's MacBook Pro", platform: .mac).0
        let m = mac.session(macCreds, platform: .mac)
        m.start()
        defer { m.stop() }
        try await Suite.wait("the Mac connected", timeout: 60) { m.state == .connected }
        XCTAssertTrue(m.canPairDevices, "Add device on a hosted assistant (D135)")

        let code = try await m.createPairingCode()
        // Relay only (the server's hosted-gateway test): the combined link with no addresses and the relay half, so the
        // app's direct pairing has nothing to try but the relay.
        guard case .direct(let payload) = try PairingLink(link: code.link), payload.addresses.isEmpty, let link = payload.relay
        else { return XCTFail("not a relay-only code: \(code.link)") }
        XCTAssertEqual(link.aid, aid)
        let phone = try Install(hardware("hosted-added"))
        let creds = try await Pairing.pair(.relay(link), deviceName: "iPhone 15 Pro", platform: .iphone, relayClient: phone.client)
        XCTAssertTrue(creds.relayOnly)
        XCTAssertEqual(creds.relay?.aid, aid)
        try await Suite.wait("the gateway's mirror has the added iPhone", timeout: 30) { await self.mirrored(phone.identity.did) }
        try await Suite.wait("the Mac lists it") { m.devices.contains { $0.platform == .iphone } }
        // D144: the assistant sends its devices' names with the list; the admin keeps them and the console shows each
        // one (escaped: the Mac's has an apostrophe) next to the device's key.
        try await Suite.wait("the admin and console name the iPhone", timeout: 30) {
            await self.named(phone.identity.did, "iPhone 15 Pro")
        }
        try await Suite.wait("the admin and console name the Mac", timeout: 30) { await self.named(mac.identity.did, "Lee's MacBook Pro") }

        let p = phone.session(creds)
        p.start()
        defer { p.stop() }
        try await Suite.wait("the iPhone connected", timeout: 60) { p.state == .connected }
        do {
            _ = try await p.createPairingCode()
            XCTFail("an iPhone made a pairing code on a hosted assistant")
        } catch {}
    }

    func mirrored(_ did: String) async -> Bool {
        (try? await Suite.ask("hosted/mirrored", ["id": id, "did": .string(did)]))?["mirrored"]?.bool == true
    }

    /// D144: the admin has `name` for the device, and the console's assistant page shows it next to the device's key.
    func named(_ did: String, _ name: String) async -> Bool {
        let r = try? await Suite.ask("hosted/deviceName", ["id": id, "did": .string(did), "name": .string(name)])
        return r?["admin"]?.string == name && r?["console"]?.bool == true
    }

    /// The first iPhone joins with Sign in with Apple (relay only: a hosted assistant has no home network), attests
    /// at its join; the assistant reports it and the gateway mirrors it.
    @MainActor
    func testTheFirstiPhoneJoinsWithSignInWithApple() async throws {
        let phone = try Install(hardware("hosted"))
        let creds = try await join(phone)
        XCTAssertTrue(creds.relayOnly)
        XCTAssertEqual(creds.relay?.aid, aid)
        let stored1 = await phone.attestation.stored(relay: relayURL)
        XCTAssertNotNil(stored1)
        try await Suite.wait("the gateway's mirror has the iPhone", timeout: 30) { await self.mirrored(phone.identity.did) }

        let s = phone.session(creds)
        s.start()
        defer { s.stop() }
        try await Suite.wait("connected", timeout: 60) { s.state == .connected }
        XCTAssertTrue(s.connection?.isRelayed ?? false)
        let made = try await s.createChat(title: "made on the hosted assistant")
        try await Suite.wait("the new chat's event") { s.chats.contains { $0.id == made.id } }
        // Another Apple ID's device can't join it (spec §5: wrong_account): its lm-join names another account.
        let other = try Install(hardware("hosted"))
        let account = try await signInHosted(hosted, phone)
        do {
            _ = try await AccountJoin.relayJoin(relayURL: relayURL, aid: aid, key: XCTUnwrap(creds.relay?.assistantKey), oh: "not-this-account",
                                                proof: AccountProof(apple: account.joinToken(aid: aid), chain: account.chain),
                                                hello: RelayHello(name: "Other", platform: .iphone), tok: account.tokenId, client: other.client)
            XCTFail("another account's device joined")
        } catch {}
    }

    /// Past the relay's monthly limit, the hosted customer's device joining with Apple gets the account's voucher
    /// (D115): no other step. Later, its lm-attest lost (a restore), it asks the gateway, by its pass.
    @MainActor
    func testPastTheMonthlyLimitTheAccountVouchesAtTheJoinAndTheGatewayLater() async throws {
        let hw = hardware("hosted")
        try await useUpTheMonth(hw)
        let phone = try Install(hw)
        let creds = try await join(phone)
        let stored2 = await phone.attestation.stored(relay: relayURL)
        XCTAssertNotNil(stored2, "attested with the account's voucher")
        try await Suite.wait("the gateway's mirror", timeout: 30) { await self.mirrored(phone.identity.did) }

        await phone.attestation.forget(relay: relayURL)
        let s = phone.session(creds)
        s.start()
        defer { s.stop() }
        try await Suite.wait("connected through the relay", timeout: 60) { s.state == .connected }
        XCTAssertNil(s.relayNeedsSignIn)
        let stored3 = await phone.attestation.stored(relay: relayURL)
        XCTAssertNotNil(stored3)
    }

    /// The assistant goes to sleep (its idle hand-over, the Machine suspended); opening the app knocks, the relay
    /// asks the gateway, the admin starts the Machine, and the session connects as if it had been awake.
    @MainActor
    func testOpeningTheAppWakesTheSuspendedAssistant() async throws {
        let phone = try Install(hardware("hosted"))
        let creds = try await join(phone)
        _ = try await Suite.ask("hosted/asleep", ["id": id])

        let s = phone.session(creds)
        s.start()
        defer { s.stop() }
        try await Suite.wait("connected after the wake", timeout: 60) { s.state == .connected }
        _ = try await s.createChat(title: "after waking it")
        let wake = try await Suite.ask("hosted/lastWake", ["aid": .string(aid)])
        XCTAssertEqual(wake["status"]?.string, "done", "the wake request: \(wake)")
    }

    /// D122 (test plan CHAT-08, CHAT-09, RACE-08): the assistant asleep, the person sends; the message shows as sending
    /// while the app's knock wakes it, and the app is killed before it's up. Relaunched, the message is there, still
    /// sending (not a draft), and goes out once the assistant is up: once, whatever the first launch's knock got to.
    @MainActor
    func testAMessageSentWhileItWakesSurvivesAKilledAppAndGoesOutOnce() async throws {
        let phone = try Install(hardware("hosted"))
        let creds = try await join(phone)
        let cache = FileManager.default.temporaryDirectory.appendingPathComponent("it-cache-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        let suite = "it-drafts-\(UUID().uuidString)"
        let drafts = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer {
            drafts.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: cache)
        }
        // Used once: the app knows the assistant is hosted and its main chat (its offline cache).
        let first = phone.session(creds, cache: cache, drafts: drafts)
        first.start()
        try await Suite.wait("connected", timeout: 60) { first.state == .connected }
        let chat = try XCTUnwrap(first.mainChat).id
        XCTAssertTrue(first.isHosted)
        first.stop()
        _ = try await Suite.ask("hosted/asleep", ["id": id])

        // The app opens and the person sends at once: sending, while the knock wakes it. Then the app is killed.
        let second = phone.session(creds, cache: cache, drafts: drafts)
        XCTAssertTrue(second.isHosted, "known hosted from the cache")
        second.start()
        let text = "sent while it wakes \(UUID().uuidString.prefix(6))"
        second.enqueue(text, in: chat)
        XCTAssertNotEqual(second.state, .connected)
        XCTAssertEqual(second.outbox[chat]?.map(\.isSending), [true], "shows as sending")
        try await Task.sleep(nanoseconds: 500_000_000)
        second.stop()

        // Relaunched: still sending, not a draft; out once it's up.
        let third = phone.session(creds, cache: cache, drafts: drafts)
        XCTAssertEqual(third.outbox[chat]?.map(\.text), [text])
        XCTAssertEqual(third.outbox[chat]?.allSatisfy(\.isSending), true, "shown as sending after the relaunch")
        XCTAssertNil(third.drafts[chat], "not a draft")
        third.start()
        defer { third.stop() }
        try await Suite.wait("sent after the relaunch", timeout: 90) { third.outbox[chat] == nil }
        try await third.loadMessages(chat)
        XCTAssertEqual((third.messages[chat] ?? []).filter { $0.author == .user && $0.text == text }.count, 1, "sent once")
        XCTAssertTrue(Session(credentials: creds, cacheDirectory: cache, draftStore: drafts).outbox.isEmpty, "nothing left to send")
    }

    /// Past 120% of the month's hours the wake is refused, and the app says when the hours reset, in the person's
    /// time zone: "Monthly limit reached. Resets on Dec 1." (D96).
    @MainActor
    func testPastTheMonthlyLimitTheAppSaysWhenTheHoursReset() async throws {
        let phone = try Install(hardware("hosted"))
        let creds = try await join(phone)
        _ = try await Suite.ask("hosted/asleep", ["id": id])
        _ = try await Suite.ask("hosted/budget", ["id": id, "hours": .number(1), "used": .number(1.25)])

        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(identifier: "UTC")!
        let monthStart = utc.date(from: utc.dateComponents([.year, .month], from: Date()))!
        let resetsAt = utc.date(byAdding: .month, value: 1, to: monthStart)!
        do {
            _ = try await phone.client.connect(try XCTUnwrap(creds.relay), hello: RelayHello(name: "Hosted iPhone", platform: .iphone))
            XCTFail("connected past the monthly limit")
        } catch let e as RelayError {
            XCTAssertEqual(e, .monthlyLimit(resetsAt: resetsAt))
            XCTAssertEqual(e.errorDescription, RelayError.monthlyLimitText(resetsAt))
            XCTAssertTrue(e.errorDescription?.hasPrefix("Monthly limit reached. Resets on ") ?? false)
        }
        // The session shows it as why it couldn't connect.
        let s = phone.session(creds)
        s.start()
        defer { s.stop() }
        try await Suite.wait("the monthly-limit text", timeout: 90) {
            if case .offline(let e) = s.state { return e.errorDescription == RelayError.monthlyLimitText(resetsAt) }
            return false
        }
        let wake = try await Suite.ask("hosted/lastWake", ["aid": .string(aid)])
        XCTAssertEqual(wake["status"]?.string, "refused")
    }

    /// Delete account (D113, D161, test plan ACC-08): the customer deletes the account with a fresh Apple sign-in. Before it's removed, the hosted assistant tells every paired device, the iPhone and the
    /// Mac: an alert (a local notification while connected, a push otherwise) and a note in the main chat, with
    /// "This assistant was deleted with its account." Then the customer is deleted and the relay forgets the aid.
    @MainActor
    func testDeletingTheAccountTellsEveryDeviceThenRemovesTheAssistant() async throws {
        let goodbye = "This assistant was deleted with its account."
        let phone = try Install(hardware("hosted"))
        let (phoneCreds, phoneAccount) = try await joinHosted(hosted, phone, name: "Hosted iPhone", platform: .iphone)
        let mac = try Install(hardware("mac"), kind: .deviceCheck)
        let macCreds = try await join(mac, platform: .mac, approver: phoneAccount)

        var alerts: [String: [Alert]] = [:]
        let sessions = [("iPhone", phone.session(phoneCreds)), ("Mac", mac.session(macCreds, platform: .mac))]
        for (name, s) in sessions {
            s.onAlert = { alerts[name, default: []].append($0) }
            s.start()
        }
        defer { for (_, s) in sessions { s.stop() } }
        for (name, s) in sessions {
            try await Suite.wait("the \(name) connected", timeout: 60) { s.state == .connected }
            // The main chat open on each: its new messages arrive live (the assistant is gone after, nothing to load).
            try await s.loadMessages(try XCTUnwrap(s.mainChat).id)
        }

        // The person keeps using both apps while the account is deleted: staging's test idle window (20 s) would
        // otherwise hand the assistant over first, and dozing apps hear the goodbye only by push (run 6).
        let inUse = Task { @MainActor in
            while !Task.isCancelled {
                // Each app brought to the front again: a person's action (messages.list, a reload, isn't one).
                for (_, s) in sessions { s.leftFront(); s.cameToFront() }
                try? await Task.sleep(nanoseconds: 5_000_000_000)
            }
        }
        let deleted = try await Suite.ask("account/delete", ["id": id])
        inUse.cancel()
        XCTAssertEqual(deleted["status"]?.string, "deleted")
        for (name, s) in sessions {
            let told = alerts[name] ?? []
            XCTAssertEqual(told.filter { $0.body == goodbye }.count, 1, "the \(name) was told once: \(told)")
            let main = try XCTUnwrap(s.mainChat)
            XCTAssertEqual(told.first { $0.body == goodbye }?.chatId, main.id, "tapping it opens the main chat")
            XCTAssertTrue((s.messages[main.id] ?? []).contains { String(decoding: (try? JSONEncoder().encode($0)) ?? Data(), as: UTF8.self).contains(goodbye) }, "the \(name)'s main chat has the note")
            // D91: each app shows the deletion from now on, and stops trying to reach it (UX-04).
            XCTAssertEqual(s.state, .offline(.assistantDeleted), "the \(name) remembers the deletion")
        }
        let lookup = try? await Suite.ask("relay/aid", ["aid": .string(aid)])
        XCTAssertNil(lookup?["gateway"], "the relay forgot the aid: \(String(describing: lookup))")
    }
}
