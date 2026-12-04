// UI tests launch the apps against a seeded test server (apps/scripts/ui-tests.sh) instead of pairing or
// starting a real server. Debug builds only.
import Foundation
import LocalMuseCore

public enum UITestServer {
    /// Credentials for the test server named in the launch environment, if the app was launched by a UI test.
    public static func credentials() -> ServerCredentials? {
        #if DEBUG
        // Starting unpaired, for the first-run screens (KREWBOT_UI_TEST_ONBOARDING): the test server comes later.
        if isOnboarding { return nil }
        return testCredentials()
        #else
        return nil
        #endif
    }

    /// Launched by a UI test that starts on the first-run screens: unpaired, nothing kept between runs, and the App
    /// Store and the cloud stood in for (OnboardingStoreStandIn, OnboardingCloudStandIn).
    public static var isOnboarding: Bool {
        #if DEBUG
        ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_ONBOARDING"] == "1"
        #else
        false
        #endif
    }

    /// The stand-in for KrewBot Cloud in an onboarding UI test; nil otherwise.
    @MainActor public static func cloudStandIn() -> CloudSetupBackend? {
        #if DEBUG
        isOnboarding ? OnboardingCloudStandIn() : nil
        #else
        nil
        #endif
    }

    /// The App Store in an onboarding UI test (a stand-in); nil otherwise.
    @MainActor public static func storeStandIn() -> CloudStore? {
        #if DEBUG
        isOnboarding ? OnboardingStoreStandIn() : nil
        #else
        nil
        #endif
    }

    #if os(macOS)
    /// Stripe stood in for on the Mac's private server page (KREWBOT_UI_TEST_CHECKOUT): `paid` pays at once and the
    /// server is placed on the second ask, `cancelled` closes the sheet unpaid, `taken` is refused one_per_account.
    @MainActor static func checkoutStandIn() -> MacCheckout.Backend? {
        #if DEBUG
        guard let mode = ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_CHECKOUT"] else { return nil }
        var asked = 0
        return MacCheckout.Backend(link: { _ in
            if mode == "taken" { throw AccountError.refused("one_per_account") }
            return URL(string: "https://checkout.stripe.com/c/pay/cs_test_standin")!
        }, sheet: { _ in
            try? await Task.sleep(for: .seconds(1))
            return mode == "paid" ? .paid(session: "cs_test_standin") : .cancelled
        }, done: { _ in
            asked += 1
            return asked > 1 ? "standin-aid" : nil
        }, readStatus: { nil })
        #else
        nil
        #endif
    }
    #endif

    private static func testCredentials() -> ServerCredentials? {
        #if DEBUG
        guard let json = ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"], let data = json.data(using: .utf8) else { return nil }
        struct Info: Decodable { let baseUrl: String; let hostToken: String; let fingerprint: String; let serverId: String; let phoneToken: String? }
        guard let info = try? JSONDecoder().decode(Info.self, from: data) else { return nil }
        let address = info.baseUrl.replacingOccurrences(of: "http", with: "ws")
        // KREWBOT_UI_TEST_AS_PHONE: a paired iPhone, not the host (whose address is 127.0.0.1).
        if ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_AS_PHONE"] == "1", let phone = info.phoneToken {
            return ServerCredentials(serverId: info.serverId, name: "UI test Mac", token: phone,
                                     addresses: [address.replacingOccurrences(of: "127.0.0.1", with: "localhost")], fingerprint: info.fingerprint)
        }
        return ServerCredentials(serverId: info.serverId, name: "UI test", token: info.hostToken,
                                 addresses: [address], fingerprint: info.fingerprint)
        #else
        return nil
        #endif
    }

    /// Screenshots with several assistants (KREWBOT_UI_TEST_EXTRA_SERVERS: a JSON array of test servers' infos, each
    /// started with --phone): each joins as a paired device, not the host, beside the main test server.
    public static func extraCredentials() -> [ServerCredentials] {
        #if DEBUG
        guard let json = ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_EXTRA_SERVERS"], let data = json.data(using: .utf8) else { return [] }
        struct Info: Decodable { let baseUrl: String; let fingerprint: String; let serverId: String; let phoneToken: String?; let assistantName: String? }
        guard let infos = try? JSONDecoder().decode([Info].self, from: data) else { return [] }
        return infos.compactMap { info in
            guard let token = info.phoneToken else { return nil }
            let address = info.baseUrl.replacingOccurrences(of: "http", with: "ws").replacingOccurrences(of: "127.0.0.1", with: "localhost")
            return ServerCredentials(serverId: info.serverId, name: info.assistantName ?? "UI test server", token: token, addresses: [address], fingerprint: info.fingerprint)
        }
        #else
        return []
        #endif
    }

    /// A fresh cache folder per UI-test launch, so tests never see a previous run's data.
    public static var cacheDirectory: URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("KrewBot-uitest-\(UUID().uuidString)")
    }
}

#if DEBUG
/// The cloud in an onboarding UI test: signing in takes a moment (no Apple sheet), and "creating" the assistant
/// pairs with the seeded test server as an iPhone (in place of joining it through the account).
@MainActor
final class OnboardingCloudStandIn: CloudSetupBackend {
    private(set) var signedIn = false
    var purchaseToken: UUID? { signedIn ? KrewBotAccount.purchaseToken(accountHash: "ui-test") : nil }

    func signIn() async throws {
        try await Task.sleep(for: .milliseconds(300))
        signedIn = true
    }

    func create(signedTransaction: String) async throws -> CloudReady {
        guard signedIn, signedTransaction.split(separator: ".").count == 3, !signedTransaction.contains("no-account") else {
            throw AccountError.refused("not_subscribed")
        }
        try await Task.sleep(for: .seconds(1))
        setenv("KREWBOT_UI_TEST_AS_PHONE", "1", 1)
        guard let creds = UITestServer.testCredentialsForOnboarding() else { throw AccountError.unreachable }
        return .paired(creds)
    }

    /// A fresh account: no hosted assistant yet (D200).
    func hasHostedAssistant() async throws -> Bool { false }
    func openHosted() async {}
    func record(signedTransaction: String) async {}
}

/// The App Store in an onboarding UI test: KrewBot Cloud at $9.99 with its free week; buying returns a transaction
/// shaped like Apple's (three dot-separated parts) for the account it was bought for.
@MainActor
@Observable
final class OnboardingStoreStandIn: CloudStore {
    private(set) var trialEligible = true
    private(set) var signedEntitlement: String?
    private(set) var entitlementAccount: UUID?
    var loadNote: String { "stand-in" }
    var priceText: String { priceText(.base) }
    var buyTitle: String { trialEligible ? "Start your free week" : "Subscribe" }
    /// The plan bought (the plan screen's choice, D231).
    private(set) var boughtTier: CloudTier?

    func priceText(_ tier: CloudTier) -> String { trialEligible ? "1 week free, then \(tier.price)/month" : "\(tier.price)/month" }

    func start() async {}

    func purchase(_ tier: CloudTier, account: UUID?) async throws -> PurchaseOutcome {
        boughtTier = tier
        try await Task.sleep(for: .milliseconds(300))
        let signed = "stand-in.\(account?.uuidString ?? "no-account").signature"
        signedEntitlement = signed
        entitlementAccount = account
        trialEligible = false
        return .purchased(signedTransaction: signed)
    }

    func restore() async throws -> String? { signedEntitlement }
}

extension UITestServer {
    static func testCredentialsForOnboarding() -> ServerCredentials? { testCredentials() }
}
#endif
