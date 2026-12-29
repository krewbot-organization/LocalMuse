// Device-level opt-out. Relay eligibility is determined locally. Neither server nor
// conversation identifiers enter the upload, even when switching assistants.
import Foundation
import CryptoKit
import Darwin

extension ClientUsage {
    // Only signed publisher releases have a default upload destination.
    nonisolated static func releaseEndpoint(team: PublishedBuild.Team, bundleID: String?) -> URL? {
        guard case .team(let id) = team, PublishedBuild.check(team: id, bundleID: bundleID) else { return nil }
        return URL(string: "https://krewbot-client-usage.threenineosevenllc.workers.dev/v1/daily")
    }

    // A locked Keychain can temporarily hide the signing team. Verify when a report is due.
    private static func configuredEndpoint() -> URL? {
        let config = Bundle.main
        #if DEBUG
        let target = config.object(forInfoDictionaryKey: "ClientUsageURL") as? String
        let url = target.flatMap(URL.init(string:))
        #else
        let url = Self.releaseEndpoint(team: PublishedBuild.signingTeam(), bundleID: config.bundleIdentifier)
        #endif
        return url?.scheme == "https" && url?.host != nil ? url : nil
    }

    public func prepare() {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        configure(endpoint: Self.configuredEndpoint,
                  version: version ?? "0", hardware: { Self.hardware() }) {
            SHA256.hash(data: Data($0.utf8)).map { String(format: "%02x", $0) }.joined()
        }
    }

    private static func hardware() -> [String: Any] {
        func field(_ name: String) -> String? {
            var length = 0
            guard sysctlbyname(name, nil, &length, nil, 0) == 0, length > 0 else { return nil }
            var buf = [CChar](repeating: 0, count: length)
            guard sysctlbyname(name, &buf, &length, nil, 0) == 0 else { return nil }
            return String(cString: buf)
        }
        let info = ProcessInfo.processInfo
        var data: [String: Any] = ["cpu_cores": info.processorCount,
            "ram_gb": Int((Double(info.physicalMemory) / 1073741824).rounded()),
            "os_major": info.operatingSystemVersion.majorVersion]
        #if arch(arm64)
        data["architecture"] = "arm64"
        #elseif arch(x86_64)
        data["architecture"] = "x86_64"
        #endif
        #if os(macOS)
        data["platform"] = "macos"
        let model = field("hw.model")
        #else
        data["platform"] = "ios"
        let model = field("hw.machine")
        #endif
        if let model, model.range(of: #"^(iPhone|iPad|Mac|MacBookPro|MacBookAir|Macmini|MacPro|iMac|iMacPro|MacBook)\d{1,3},\d{1,3}$"#, options: .regularExpression) != nil {
            data["model_identifier"] = model
        }
        // Never upload a free-form brand string. Missing information stays unknown.
        if let chip = field("machdep.cpu.brand_string") {
            if chip.hasPrefix("Intel") { data["chip_family"] = "Intel" }
            else if chip.range(of: #"^Apple [AM]\d{1,2}( Pro| Max| Ultra| Fusion| Bionic)?$"#, options: .regularExpression) != nil {
                data["chip_family"] = chip
            }
        }
        return data
    }

    public func follow(_ session: Session?) async {
        guard !Task.isCancelled else { return }
        guard let session else { select(nil); return }
        let owner = ObjectIdentifier(session)
        #if DEBUG
        if ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"] != nil,
           ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_USAGE"] != nil {
            select(owner)
            return
        }
        #endif
        // Never wake a sleeping assistant for reporting. Older servers leave the queue local.
        let authorize: @MainActor (String) async throws -> String = { [weak session] digest in
            guard let session, session.state == .connected, let connection = session.connection else {
                throw AuthorizationError.noConnection
            }
            do {
                return try await connection.usagePass(digest: digest)
            } catch ConnectionError.rpc(let code, _) {
                // Keep only known outcomes. Never display server-provided error text or credentials.
                switch code {
                case 1003: throw AuthorizationError.refused
                case 1009: throw AuthorizationError.unavailable
                case -32601: throw AuthorizationError.unsupported
                default: throw URLError(.badServerResponse)
                }
            }
        }
        if session.credentials.relay != nil {
            select(owner, authorize: session.state == .connected ? authorize : nil)
            return
        }
        select(nil)
        guard session.thisDeviceIsHost, session.isConnected else { return }
        let status = try? await session.relayStatus()
        guard !Task.isCancelled, let status, status.url != nil,
              status.registeredBy != nil || status.hosted == true || status.attest != nil else { return }
        select(owner, authorize: authorize)
    }
}

extension ClientUsage {
    public func countUnasked(_ session: Session?) async {
        guard let session, session.state == .connected, session.info?.proactive != nil else { return }
        await countUnasked(ObjectIdentifier(session)) { try await session.connection?.takeUnaskedCounts(since: $0) }
    }
}

extension Session {
    func usageSent(_ message: Message) {
        ClientUsage.shared.sent(ObjectIdentifier(self), chat: credentials.serverId + "/" + message.chatId, id: message.id)
    }

    func usageResponse(_ message: Message) {
        guard message.author == .agent, message.status == .complete || message.status == .error else { return }
        let stopped = message.error == "Stopped" || message.error?.hasPrefix("Stopped:") == true
        guard let prior = messages[message.chatId]?.last(where: {
            $0.id < message.id && ($0.author == .user || $0.author == .agent)
        }), prior.author == .user else { return }
        ClientUsage.shared.outcome(ObjectIdentifier(self), chat: credentials.serverId + "/" + message.chatId,
            after: prior.id, id: message.id,
            result: message.status == .error ? .failed : stopped ? .cancelled : .completed)
    }

    public func usageChat(_ id: String, created: Bool = false) {
        ClientUsage.shared.conversation(ObjectIdentifier(self), chat: credentials.serverId + "/" + id, created: created)
    }
}
