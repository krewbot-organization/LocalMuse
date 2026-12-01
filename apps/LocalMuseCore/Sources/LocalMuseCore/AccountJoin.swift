// Joining the account's assistants (the cloud's apple-sign-in-spec.md §5, D157, D169–D172, D178, D179): signed in with
// Apple, this device joins every assistant on the account that it doesn't have yet, all at once, each through the
// relay with an lm-join and, inside the end-to-end channel, its Apple token and approval chain. One it already has
// (paired by code, matched by the assistant's key) counts as joined (D178). Shared by the iPhone and Mac apps: the
// first run's "Connecting your assistants…", the switcher's rows, and Settings.
import Foundation

@MainActor
@Observable
public final class AccountJoin {
    /// An assistant on the account that isn't on this device (yet).
    public enum State: Equatable, Sendable {
        case joining
        /// Waiting for an approved device to allow this one (D172).
        case approval
        /// Its Mac is asleep or offline: "Waiting for your Mac. Wake it to finish" (D179).
        case waitingForMac
        /// Its device cap is reached (D59, D167): the words say so.
        case full(String)
        /// Added after this device's Apple sign-in went stale: "Bo was added to your account. Add it to this iPhone"
        /// (D171), one Face ID.
        case needsApple
        /// It isn't on the account any more (forgotten, the owner removed it).
        case gone
    }

    /// The account's assistants that aren't on this device, by aid.
    public private(set) var states: [String: State] = [:]
    /// The first run's "Connecting your assistants…" (D157).
    public private(set) var connecting = false
    public let account: KrewBotAccount
    /// The assistants this device has (set by the app).
    public var have: () -> [ServerCredentials] = { [] }
    /// Set by the app: keep a joined assistant and put it in the switcher (not in front).
    public var onJoined: ((ServerCredentials) -> Void)?
    /// Set by the app: bring this one (an aid) to the front (D157: the one used most recently on the account).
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
                                                 voucher: { did in try await account.voucher(did: did) })
            // Hosted: its gateway, asked for a voucher past the relay's monthly limit later, by the pass (D185).
            creds.relay?.gatewayURL = a.gatewayUrl.flatMap(URL.init(string:)).flatMap(RelayPairingLink.gatewayURL)
            return creds
        }
    }

    /// The account's assistants that aren't on this device: matched by the assistant's key (aid), so one paired by
    /// code already is joined (D178).
    public static func missing(_ assistants: [AccountStatus.Assistant], have: [ServerCredentials]) -> [AccountStatus.Assistant] {
        let here = Set(have.compactMap(\.relay?.aid))
        return assistants.filter { !here.contains($0.aid) }
    }

    /// What a join's failure leaves the assistant in.
    public static func state(after error: Error) -> State {
        switch error {
        case RelayError.refused("approval_needed"): return .approval
        case RelayError.tooManyDevices: return .full(error.localizedDescription)
        // The account's vouchers this month are used (D125): the words say until when.
        case let e as AccountError where e.code == "device_limit": return .full(e.localizedDescription)
        case RelayError.refused(let c) where ["not_fresh", "bad_token", "removed_key"].contains(c): return .needsApple
        case RelayError.refused(let c) where ["account_off", "wrong_account", "unknown_assistant", "bad_pass", "unknown_device"].contains(c):
            return .gone
        case let e as AccountError where e == .cancelled: return .needsApple
        default: return .waitingForMac // asleep, offline, the relay or the network: it joins when it's next up
        }
    }

    /// The switcher's rows (D171, D179): each assistant on the account not here, with why, in the account's order.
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
        case .waitingForMac: "Waiting for your Mac. Wake it to finish"
        case .full(let words): words
        case .needsApple: "\(name) was added to your account. Add it to this \(AttestError.deviceWord)"
        case .gone: nil
        }
    }

    /// Joins every assistant on the account not here yet, with `apple` (a fresh token for this device's key), or the
    /// last one while it's fresh; without one, they wait as "Add it to this iPhone" rows. Asks for approval when one
    /// says it's needed (D172), then tries those again with the same token (the assistant keeps it an hour, D184).
    /// Then the most recently used comes to the front (D157).
    public func joinAll(apple: String? = nil) async {
        guard let status = account.status, let oh = account.accountHash, !connecting else { return }
        let todo = Self.missing(status.assistants, have: have()).filter { states[$0.aid] != .gone && $0.aid != ownAid }
        // An account a purchase made has no Apple ID: its devices join with their approval chain alone (D190).
        let token = apple ?? account.freshJoinToken()
        guard token != nil || account.isPurchase else {
            for a in todo where states[a.aid] == nil { states[a.aid] = .needsApple }
            return
        }
        connecting = true
        defer { connecting = false }
        await run(todo, oh: oh, token: token)
        let waiting = todo.filter { states[$0.aid] == .approval }
        if !waiting.isEmpty, !account.approved {
            do {
                try await account.askForApproval()
                await run(waiting, oh: oh, token: token)
            } catch {}
        }
        openMostRecent(status.assistants)
    }

    /// A row's tap: one Face ID if the sign-in is stale, then that assistant (and any other waiting).
    public func add(_ aid: String) async throws {
        let token = account.isPurchase ? nil : try await account.joinToken()
        if states[aid] == .gone { states[aid] = nil }
        await joinAll(apple: token)
    }

    /// Signed out: nothing waits any more.
    public func reset() { states = [:] }

    private func run(_ todo: [AccountStatus.Assistant], oh: String, token: String?) async {
        let proof = AccountProof(apple: token, chain: account.chain)
        for a in todo { states[a.aid] = .joining }
        let join = self.join
        await withTaskGroup(of: (String, Result<ServerCredentials, Error>).self) { group in
            for a in todo {
                group.addTask {
                    do { return (a.aid, .success(try await join(a, oh, proof))) } catch { return (a.aid, .failure(error)) }
                }
            }
            for await (aid, result) in group {
                switch result {
                case .success(let creds):
                    states[aid] = nil
                    onJoined?(creds)
                case .failure(let error):
                    states[aid] = Self.state(after: error)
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

    /// Joins one assistant through the relay (spec §5), then asks it who it is: the credentials to keep.
    /// Past the relay's monthly limit, `voucher` (the account's, D115) lets the device in.
    public nonisolated static func relayJoin(relayURL: URL, aid: String, key: PublicJWK, oh: String, proof: AccountProof,
                                             hello: RelayHello, client: RelayClient? = nil,
                                             voucher: (@Sendable (String) async throws -> String)? = nil) async throws -> ServerCredentials {
        let client = try client ?? RelayClient(identity: DeviceIdentity.load())
        let (relay, conn) = try await Pairing.whileWaking {
            try await client.join(relayURL: relayURL, aid: aid, assistantKey: key, oh: oh, proof: proof, hello: hello, voucher: voucher)
        }
        defer { conn.close() }
        let info = try await conn.serverInfo()
        return ServerCredentials(serverId: info.serverId, name: info.assistantName, token: "", addresses: [], fingerprint: "",
                                 deviceId: relay.deviceId, relay: relay)
    }
}
