// Joining the account's assistants (the cloud's protocol): signed in with
// Apple, this device joins every assistant on the account that it doesn't have yet, all at once, each through the
// relay with an lm-join and, inside the end-to-end channel, its Apple token and approval chain. Only hosted assistants
// are on an account; one this device has already (matched by the assistant's key) isn't joined twice. Shared by
// the iPhone and Mac apps: the first run's "Connecting your assistants…", the switcher's rows, and Settings.
import Foundation
import os

@MainActor
@Observable
public final class AccountJoin {
    nonisolated static let log = Logger(subsystem: "app.krewbot", category: "account-join")
    /// An assistant on the account that isn't on this device (yet).
    public enum State: Equatable, Sendable {
        case joining
        /// Waiting for an approved device to allow this one.
        case approval
        /// Not reachable yet (asleep, waking, offline): "Waking your assistant…" (the account holds only hosted
        /// assistants, so never "Waiting for your Mac", the words for a Mac's).
        case waking
        /// Its device cap is reached: the words say so.
        case full(String)
        /// This device's Apple sign-in is stale and it isn't approved (an approved one joins without it), or the
        /// assistant refused it (bad_token, not_fresh, removed_key): "Add your assistant Bo" (owner 2026-12-02), one Face ID.
        case needsApple
        /// It isn't on the account any more (forgotten, the owner removed it).
        case gone
        /// Its KrewBot Cloud subscription ended: paused, its data kept, until a resubscription.
        case paused
        /// The relay or the assistant refused this device for a reason of its own (an old app, a banned device, a clock
        /// that's off): its words; a tap tries again.
        case refused(String)
    }

    /// The account's assistants that aren't on this device, by aid.
    public private(set) var states: [String: State] = [:]
    /// The first run's "Connecting your assistants…".
    public private(set) var connecting = false
    /// A row's tap is under way (Apple's sheet, then the joins).
    public private(set) var adding = false
    /// A join is under way: the rows don't take taps (one join per assistant at a time).
    public var busy: Bool { connecting || adding }
    public let account: KrewBotAccount
    /// The assistants this device has (set by the app).
    public var have: () -> [ServerCredentials] = { [] }
    /// Set by the app: keep a joined assistant and put it in the switcher (not in front).
    public var onJoined: ((ServerCredentials) -> Void)?
    /// Set by the app: bring this one (an aid) to the front (the one used most recently on the account).
    public var onOpen: ((String) -> Void)?
    /// This Mac's own assistant (set by the Mac app once its server says): never joined, it's here already.
    public var ownAid: String?
    /// One join (tests: a stand-in).
    var join: @Sendable (_ assistant: AccountStatus.Assistant, _ oh: String, _ proof: AccountProof) async throws -> ServerCredentials

    public static let shared = AccountJoin(account: .shared)

    public init(account: KrewBotAccount) {
        self.account = account
        join = { a, oh, proof in
            guard let url = URL(string: a.relayUrl) else { throw RelayError.badRelayURL }
            var creds = try await Self.relayJoin(relayURL: url, aid: a.aid, key: a.publicJwk, oh: oh, proof: proof, hello: await RelayHello.thisDevice,
                                                 tok: await account.tokenId, voucher: { did in try await account.voucher(did: did) },
                                                 waking: Self.knockOnce.get() ? 0 : Pairing.wakingBudget)
            // Hosted: its gateway, asked for a voucher past the relay's monthly limit later, by the pass.
            creds.relay?.gatewayURL = a.gatewayUrl.flatMap(URL.init(string:)).flatMap(RelayPairingLink.gatewayURL)
            return creds
        }
    }

    /// The account's hosted assistants that aren't on this device, matched by the assistant's key (aid). An
    /// older cloud's Mac or shared entries aren't joined.
    public static func missing(_ assistants: [AccountStatus.Assistant], have: [ServerCredentials]) -> [AccountStatus.Assistant] {
        let here = Set(have.compactMap(\.relay?.aid))
        return assistants.filter { $0.place == "hosted" && !here.contains($0.aid) }
    }

    /// What a join's failure leaves the assistant in.
    public static func state(after error: Error) -> State {
        switch error {
        case RelayError.refused("approval_needed"): return .approval
        case RelayError.tooManyDevices: return .full(error.localizedDescription)
        // The account's vouchers this month are used: the words say until when.
        case let e as AccountError where e.code == "device_limit": return .full(e.localizedDescription)
        case RelayError.refused(let c) where ["not_fresh", "bad_token", "removed_key"].contains(c): return .needsApple
        case RelayError.refused(let c) where ["account_off", "wrong_account", "unknown_assistant", "bad_pass", "unknown_device"].contains(c):
            return .gone
        case let e as AccountError where e == .cancelled: return .needsApple
        case RelayError.refused("subscription_ended"): return .paused
        case RelayError.refused(let c) where ["unsupported_version", "bad_proof", "assistant_banned", "not_starting"].contains(c) || AttestError.homeOnlyCodes.contains(c):
            return .refused(error.localizedDescription)
        default: return .waking // asleep, offline, the relay or the network: it joins when it's next up
        }
    }

    /// A not starting row's state.
    static let notStarting = State.refused(RelayError.refused("not_starting").errorDescription ?? "")
    /// The assistants whose last join is worth trying again by itself (`retries(after:)`): of the rows that read
    /// "Waking your assistant…", not those a rate limit, a busy assistant or a monthly limit holds back.
    private var retry: Set<String> = []

    /// A join's failure that the loop tries again: a plain asleep (being woken), the relay's resting or timeout (both
    /// read "Waking your assistant…"), or the network on the way (a relay
    /// timeout, a dropped connection, no TURN, no answer from the accounts service, a URL error), so a blip in an hour
    /// of not starting doesn't end the loop. Not a rate limit, a busy assistant, a monthly limit or the account's
    /// vouchers used up: knocking again every 30 s won't help.
    static func retries(after error: Error) -> Bool {
        switch error {
        case RelayError.refused("asleep"), RelayError.refused("resting"), RelayError.refused("timeout"), RelayError.timedOut, RelayError.closed(_), RelayError.noTurn, AccountError.unreachable: return true
        case is RelayError, is AccountError: return false
        default: return true
        }
    }

    /// A row waiting on the assistant rather than on the person: not starting, or being woken (`retry`).
    public var stuck: Bool {
        rows.contains { $0.state == Self.notStarting || ($0.state == .waking && retry.contains($0.assistant.aid)) }
    }

    /// The loop's joins knock once each: no 90 s of knocks while the relay says asleep (`Pairing.whileWaking`).
    nonisolated static let knockOnce = TaskLocal(wrappedValue: false)

    /// While a row is stuck, the first run's rows are joined again every `every` (the app's retry backoff), so they
    /// change by themselves rather than on a relaunch or a tap (owner, 2026-12-07). Ends when none is stuck, or with the
    /// screen (its task). `joinAll` never shows Apple's sheet: a fresh token, or an approved device's key alone; with
    /// neither, the rows say "Add your assistant", which ends it. Each join knocks once. A join begun runs to its end
    /// even when the screen goes meanwhile (its rows say "Connecting…", which ends the task).
    public func rejoinWhileStuck(every: Duration = .seconds(30)) async {
        while stuck {
            try? await Task.sleep(for: every)
            guard !Task.isCancelled else { return }
            await Task { await Self.knockOnce.withValue(true) { await joinAll() } }.value
        }
    }

    /// The switcher's rows: each assistant on the account not here, with why, in the account's order.
    public var rows: [(assistant: AccountStatus.Assistant, state: State)] {
        let here = Set(have().compactMap(\.relay?.aid) + [ownAid].compactMap { $0 })
        return (account.status?.assistants ?? []).compactMap { a in
            guard !here.contains(a.aid), let s = states[a.aid], s != .gone else { return nil }
            return (a, s)
        }
    }

    /// What a row says.
    public static func text(_ state: State, name: String) -> String? {
        switch state {
        case .joining: "Connecting…"
        case .approval: "Waiting for approval on your other devices"
        case .waking: "Waking your assistant…"
        case .full(let words): words
        case .needsApple: "Add your assistant \(name)"
        case .gone: nil
        case .paused: "Your subscription ended, so \(name) is paused. Its data is kept: resubscribe to bring it back."
        case .refused(let words): words
        }
    }

    /// Joins every assistant on the account not here yet, each with the fresh token this device has for it (made
    /// for that assistant); without one, an approved device joins on its key alone (a server bought or added long
    /// after the sign-in joins with no sheet), and any other's wait as "Add your assistant" rows. Asks for approval
    /// when one says it's needed, then tries those again with the same tokens (the assistant keeps them an hour).
    /// Then the most recently used comes to the front.
    public func joinAll() async { await joinAll(asking: false) }

    /// `asking`: a row's tap, which may ask for approval again after a refusal (nothing asks again by itself after a deny).
    private var generation = 0

    private func joinAll(asking: Bool) async {
        let started = generation
        // Right after a sign-in the account's status may not be read yet: read it, rather than join nothing (seen
        // 2026-12-05: signed in on the Mac, Settings listed the hosted assistant, the switcher never showed it).
        if account.status == nil, account.signedIn { try? await account.refresh() }
        // Not while a row's tap is under way (Apple's sheet): its own join comes next, and this one would stop it.
        guard started == generation, let status = account.status, let oh = account.accountHash, !connecting, asking || !adding else { return }
        let todo = Self.missing(status.assistants, have: have()).filter { states[$0.aid] != .gone && $0.aid != ownAid }
        var tokens: [String: String] = [:]
        for a in todo { tokens[a.aid] = account.freshJoinToken(aid: a.aid) }
        let ready = todo.filter { tokens[$0.aid] != nil || account.approved }
        // Not joined without asking (no fresh token, not approved): "Add your assistant", a waiting row too (its token
        // lasted 9 min), so it doesn't wait for a join that can't come.
        for a in todo where tokens[a.aid] == nil && !account.approved && [nil, .waking, Self.notStarting].contains(states[a.aid]) {
            states[a.aid] = .needsApple
        }
        guard !ready.isEmpty else {
            if !todo.isEmpty { Self.log.info("no fresh Apple token and not approved: \(todo.count) wait for a sign-in") }
            return
        }
        connecting = true
        defer { connecting = false }
        await run(ready, oh: oh, tokens: tokens)
        guard started == generation else { return }
        let waiting = ready.filter { states[$0.aid] == .approval }
        if !waiting.isEmpty, !account.approved, asking || !account.denied {
            do {
                try await account.askForApproval()
                guard started == generation else { return }
                await run(waiting, oh: oh, tokens: tokens)
            } catch {
                // Denied, an hour unanswered, …: said under the rows (askRefusal), and a tap asks again.
                for a in waiting where states[a.aid] == .approval { states[a.aid] = .needsApple }
            }
        } else if !waiting.isEmpty, !account.approved {
            for a in waiting { states[a.aid] = .needsApple }
        }
        if started == generation { openMostRecent(status.assistants) }
    }

    /// A row's tap: one Face ID if the sign-in is stale, then that assistant (and any other waiting). Nothing while a join
    /// is under way: it carries on (2026-12-02, taps on a connecting row started more).
    public func add(_ aid: String) async throws {
        guard !busy else { return }
        adding = true
        defer { adding = false }
        do { _ = try await account.joinToken(aid: aid) } catch {
            Self.log.error("add \(aid, privacy: .public): no Apple token: \(String(describing: error), privacy: .public)")
            throw error
        }
        if states[aid] == .gone || states[aid] == .needsApple { states[aid] = nil }
        await joinAll(asking: true)
    }

    /// Set it up (the private server page, bought on the Mac's first run): `aid` joined now, whatever an earlier try
    /// left (e.g. not on the relay yet right after it was made: gone): approved, on its key and chain; else one sheet.
    public func setUp(_ aid: String) async throws {
        while busy { try? await Task.sleep(for: .milliseconds(200)) }
        states[aid] = nil
        if account.approved { await joinAll() } else { try await add(aid) }
    }

    /// Ask again / Check again (the waiting screen): the ask made again, then, approved, the account's assistants joined.
    public func askAgain() async {
        // A second tap while the first is under way: nothing (its join would ask again, a second card).
        guard await account.askAgain() else { return }
        await joinAll(asking: true)
    }

    /// Signed out: nothing waits any more.
    public func reset() {
        generation &+= 1
        states = [:]
        retry = []
    }

    private func run(_ todo: [AccountStatus.Assistant], oh: String, tokens: [String: String]) async {
        let started = generation
        let chain = account.chain
        for a in todo { states[a.aid] = .joining }
        let join = self.join
        await withTaskGroup(of: (String, Result<ServerCredentials, Error>).self) { group in
            for a in todo {
                group.addTask {
                    do { return (a.aid, .success(try await join(a, oh, AccountProof(apple: tokens[a.aid], chain: chain)))) } catch {
                        return (a.aid, .failure(error))
                    }
                }
            }
            for await (aid, result) in group {
                guard started == generation, account.accountHash == oh else {
                    group.cancelAll()
                    return
                }
                switch result {
                case .success(var creds):
                    creds.joinedAccount = oh
                    states[aid] = nil
                    retry.remove(aid)
                    onJoined?(creds)
                case .failure(let error):
                    // Paused: the account says so even when the relay only says asleep.
                    let paused = todo.first { $0.aid == aid }?.subscription?.ended == true
                    states[aid] = paused && Self.state(after: error) == .waking ? .paused : Self.state(after: error)
                    if Self.retries(after: error) { retry.insert(aid) } else { retry.remove(aid) }
                    Self.log.error("join \(aid, privacy: .public) failed: \(String(describing: error), privacy: .public)")
                    // Refused (2026-12-02: bad_token seven times in a row): a new token next, not this one again.
                    if let token = tokens[aid], error is RelayError, states[aid] == .needsApple { account.dropJoinToken(token) }
                }
            }
        }
    }

    private func openMostRecent(_ assistants: [AccountStatus.Assistant]) {
        let here = Set(have().compactMap(\.relay?.aid))
        if let recent = assistants.filter({ here.contains($0.aid) }).max(by: { ($0.lastUsedAt ?? 0) < ($1.lastUsedAt ?? 0) }) {
            onOpen?(recent.aid)
        }
    }

    /// Joins one assistant through the relay, then asks it who it is: the credentials to keep.
    /// Past the relay's monthly limit, `voucher` (the account's) lets the device in. `waking`: how long a plain asleep is knocked again.
    public nonisolated static func relayJoin(relayURL: URL, aid: String, key: PublicJWK, oh: String, proof: AccountProof,
                                             hello: RelayHello, tok: String? = nil, client: RelayClient? = nil,
                                             voucher: (@Sendable (String) async throws -> String)? = nil,
                                             waking: TimeInterval = Pairing.wakingBudget) async throws -> ServerCredentials {
        let client = try client ?? RelayClient(identity: DeviceIdentity.load())
        let (relay, conn) = try await Pairing.whileWaking(budget: waking) {
            try await client.join(relayURL: relayURL, aid: aid, assistantKey: key, oh: oh, proof: proof, hello: hello, tok: tok, voucher: voucher)
        }
        defer { conn.close() }
        let info = try await conn.serverInfo()
        return ServerCredentials(serverId: info.serverId, name: info.assistantName, token: "", addresses: [], fingerprint: "",
                                 deviceId: relay.deviceId, relay: relay)
    }
}
