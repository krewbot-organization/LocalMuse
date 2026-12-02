// Whether this app is the publisher's build (design §4, "Self-built apps"). The relay serves only devices Apple
// vouches for, and Apple's DeviceCheck tokens and App Attest keys are bound to the team and App ID that signed
// the app: a self-built app's would never check out at the relay (`bad_token`, `bad_attestation`). So a self-built
// app doesn't ask Apple or the relay at all, and says to reach the assistant over the person's own tailnet.
//
// Read from the app's own code signature at run time (not a build setting, which a Release build by anyone
// would carry too): the team that signed it and its bundle ID, against the published apps'.
import Foundation
import Security
import StoreKit

public enum PublishedBuild {
    /// The publisher's Apple developer team (App Store Connect for the iPhone app, Developer ID for the Mac app).
    static let teamID = "6AQ67LPTC4"
    /// The published apps' bundle IDs (apps/project.yml, Release).
    static let bundleIDs: Set<String> = ["com.krewbot.ios", "com.krewbot.mac"]
    /// The publisher's relays (their HTTP origins): the only ones a published app sends Apple's material to
    /// (DeviceCheck tokens, App Attest, the email step), its own or its server's (item 1 of the review of
    /// 2026-11-16). Production and staging.
    public static let relayOrigins: Set<String> = [
        "https://localmuse-relay.threenineosevenllc.workers.dev",
        "https://krewbot-relay-staging.threenineosevenllc.workers.dev",
    ]

    /// The publisher's accounts services (their HTTP origins): the only ones a published app signs in at or follows
    /// from its server's cloud.url (security review L-1: a server set to another would see the email, the code and
    /// the token). Production and staging (D64: a staging server's cloud.url).
    public static let accountsOrigins: Set<String> = [
        "https://krewbot-accounts.fly.dev",
        "https://krewbot-staging-accounts.fly.dev",
    ]

    /// Whether this app may use the accounts service at `url`: in a published app, one of the publisher's. A
    /// self-built app, a test runner or a command-line tool uses whichever it's pointed at.
    public static func allowsAccounts(_ url: URL) -> Bool {
        !isApp || !isPublished || origin(of: url).map(accountsOrigins.contains) == true
    }

    /// `url`'s origin as `scheme://host[:port]`, lower-case, wss:// read as https:// (nil without a scheme).
    static func origin(of url: URL) -> String? {
        guard var c = URLComponents(url: url, resolvingAgainstBaseURL: false), let scheme = c.scheme?.lowercased() else { return nil }
        c.scheme = scheme == "wss" ? "https" : scheme
        c.host = c.host?.lowercased()
        c.path = ""
        c.query = nil
        c.fragment = nil
        c.user = nil
        c.password = nil
        return c.url?.absoluteString
    }

    /// Whether this app may send Apple's material to `relay` (a wss:// URL or its https:// origin): one of the
    /// publisher's relays. A test runner or command-line tool isn't an app and reaches whichever relay it's
    /// pointed at.
    public static func allowsAttestation(relay: URL) -> Bool { !isApp || isPinned(relay) }

    static func isPinned(_ relay: URL) -> Bool {
        guard let origin = origin(of: relay) else { return false }
        return relayOrigins.contains(origin)
    }

    /// This process is one of the published apps, signed by the publisher. Only an app can be self-built: a
    /// test runner or a command-line tool isn't judged (it reaches whichever relay it's pointed at). A signature
    /// that couldn't be read (the iPhone's Keychain refusing for now) isn't taken as self-built: it's read again
    /// next time, and meanwhile the relay judges (item 19 of the review of 2026-11-16).
    public static var isPublished: Bool {
        if !isApp { return true }
        if let known = cache.value { return known }
        switch signingTeam() {
        case .unknown: return true
        case .none: return remember(false)
        case .team(let t): return remember(check(team: t, bundleID: Bundle.main.bundleIdentifier))
        }
    }

    private final class Cache: @unchecked Sendable {
        private let lock = NSLock()
        private var known: Bool?
        var value: Bool? {
            get { lock.withLock { known } }
            set { lock.withLock { known = newValue } }
        }
    }

    private static let cache = Cache()
    private static func remember(_ v: Bool) -> Bool {
        cache.value = v
        return v
    }

    /// A testers' build (2026-12-01): TestFlight (StoreKit's sandbox) or Xcode's, not the App Store's. Testers may
    /// reset the iPhone app to a fresh install. Not known (no app transaction): the App Store's, off. Read once.
    @MainActor public static func isTestFlight() async -> Bool {
        if let testFlight { return testFlight }
        #if DEBUG
        // A UI test says which (KREWBOT_TESTFLIGHT=1 or 0).
        if let forced = ProcessInfo.processInfo.environment["KREWBOT_TESTFLIGHT"] { return remember(testFlight: forced == "1") }
        #endif
        switch try? await AppTransaction.shared {
        case .verified(let t), .unverified(let t, _): return remember(testFlight: isTestFlight(t.environment))
        case nil: return remember(testFlight: false)
        }
    }

    static func isTestFlight(_ environment: AppStore.Environment) -> Bool { environment == .sandbox || environment == .xcode }

    @MainActor private static var testFlight: Bool?
    @MainActor private static func remember(testFlight v: Bool) -> Bool {
        testFlight = v
        return v
    }

    static var isApp: Bool { Bundle.main.bundleURL.pathExtension == "app" }

    static func check(team: String?, bundleID: String?) -> Bool {
        guard let team, let bundleID else { return false }
        return team == teamID && bundleIDs.contains(bundleID)
    }

    enum Team { case team(String), none, unknown }

    /// The team ID in this app's code signature; `.none` when ad-hoc signed or unsigned, `.unknown` when it
    /// couldn't be read now.
    static func signingTeam() -> Team {
        #if os(macOS)
        var code: SecCode?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code else { return .unknown }
        var staticCode: SecStaticCode?
        guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode else { return .unknown }
        var info: CFDictionary?
        guard SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let dict = info as? [String: Any] else { return .unknown }
        return (dict[kSecCodeInfoTeamIdentifier as String] as? String).map(Team.team) ?? .none
        #else
        // iOS has no code-signing API: the app's Keychain items carry its App ID prefix (the team) as their access
        // group. A small item of its own, found or added once.
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "app.localmuse.build",
                                    kSecAttrAccount as String: "team", kSecReturnAttributes as String: true]
        var found: CFTypeRef?
        var status = SecItemCopyMatching(query as CFDictionary, &found)
        if status == errSecItemNotFound {
            var add = query
            add[kSecValueData as String] = Data()
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(add as CFDictionary, &found)
        }
        // The Keychain refusing (locked, an interrupted read) says nothing about the build: asked again next time.
        guard status == errSecSuccess, let attrs = found as? [String: Any] else { return .unknown }
        guard let group = attrs[kSecAttrAccessGroup as String] as? String, let dot = group.firstIndex(of: ".") else { return .none }
        return .team(String(group[..<dot]))
        #endif
    }
}
