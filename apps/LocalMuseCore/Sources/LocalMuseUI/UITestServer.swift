// UI tests launch the apps against a seeded test server (apps/scripts/ui-tests.sh) instead of pairing or
// starting a real server. Debug builds only.
import Foundation
import LocalMuseCore

public enum UITestServer {
    /// Credentials for the test server named in the launch environment, if the app was launched by a UI test.
    public static func credentials() -> ServerCredentials? {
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

    /// A fresh cache folder per UI-test launch, so tests never see a previous run's data.
    public static var cacheDirectory: URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("KrewBot-uitest-\(UUID().uuidString)")
    }
}
