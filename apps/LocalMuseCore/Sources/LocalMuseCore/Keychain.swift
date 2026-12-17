// Device credentials live in a ThisDeviceOnly Keychain item (design §4): never synced or backed up.
import Foundation
import Security

/// Every assistant this device is paired with, one Keychain item each (account `assistant:<serverId>`), so each
/// keeps its own token, pass and relay route. Before several assistants, there was one item (account `server`): it
/// moves to its own the first time the list is read. The order the person sees and which one is in front are the
/// apps' (`AssistantList`), not kept here. The Mac's own assistant (Host mode) is never saved: its token is in the
/// server's file, read again at each launch.
public enum CredentialStore {
    // The server keeps its secrets in this service too (its relay key among them): only `assistant:` and `server` are ours.
    static let service = "KrewBot" + (NSClassFromString("XCTestCase") == nil ? "" : ".tests")
    private static let legacyAccount = "server"
    private static let prefix = "assistant:"

    /// Every saved assistant, in no particular order.
    public static func loadAll() -> [ServerCredentials] {
        migrateLegacy()
        return RelayKeychain.accounts(service: service).filter { $0.hasPrefix(prefix) }.compactMap { read(account: $0) }
    }

    /// One saved assistant.
    public static func load(serverId: String) -> ServerCredentials? { read(account: prefix + serverId) }

    /// Adds the assistant, or updates the one with the same server id (a pass renewed, addresses changed, paired again).
    public static func save(_ creds: ServerCredentials) throws {
        // The Mac's own assistant, reached on this Mac's loopback: its token is the server's to keep.
        guard !creds.isThisMac else { return }
        try RelayKeychain.write(try JSONEncoder().encode(creds), account: prefix + creds.serverId, service: service)
    }

    /// Forgets one assistant.
    public static func delete(serverId: String) {
        RelayKeychain.delete(account: prefix + serverId, service: service)
    }

    // A retired pairing must never reappear as an active one. Address retries by
    // the old device record, so pairing again cannot redirect a pending request.
    private static let retiring = "retiring:"
    private static func retirementKey(_ c: ServerCredentials) -> String {
        retiring + c.serverId + ":" + (c.deviceId ?? "")
    }

    public static func queueRemoval(_ c: ServerCredentials) throws {
        guard c.deviceId != nil, !c.requiresAccount, !c.isThisMac else { return }
        try RelayKeychain.write(try JSONEncoder().encode(c), account: retirementKey(c), service: service)
    }

    public static func pendingRemovals() -> [ServerCredentials] {
        RelayKeychain.accounts(service: service).filter { $0.hasPrefix(retiring) }.compactMap { read(account: $0) }
    }

    public static func finishRemoval(_ c: ServerCredentials) {
        RelayKeychain.delete(account: retirementKey(c), service: service)
    }

    /// Forgets every assistant.
    public static func deleteAll() {
        RelayKeychain.delete(account: legacyAccount, service: service)
        for account in RelayKeychain.accounts(service: service) where account.hasPrefix(prefix) || account.hasPrefix(retiring) {
            RelayKeychain.delete(account: account, service: service)
        }
    }

    private static func read(account: String) -> ServerCredentials? {
        guard let data = try? RelayKeychain.read(account: account, service: service) else { return nil }
        return try? JSONDecoder().decode(ServerCredentials.self, from: data)
    }

    /// The one item from before several assistants, under its server id; left alone if it can't be read.
    private static func migrateLegacy() {
        guard let creds = read(account: legacyAccount) else { return }
        if creds.isThisMac || (try? save(creds)) != nil { RelayKeychain.delete(account: legacyAccount, service: service) }
    }
}

/// The app's own Keychain items out of the group it shares with its notification service extension. Before the
/// app's own group came first in its entitlements, the shared group was the default, so items saved then (the
/// device key, passes, the server's credentials, the passcode copy) landed in it; each moves to the app's group
/// (the default now). Only push keys and assistants' public keys belong in the shared group (RelayPush.swift).
public enum SharedKeychainCleanup {
    public static func run(sharedGroup: String?) {
        guard let sharedGroup else { return }
        let services: [(String, CFString)] = [
            ("KrewBot", kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly),
            (RelayKeychain.service, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly),
            ("KrewBot.passcode", kSecAttrAccessibleWhenUnlockedThisDeviceOnly),
        ]
        for (service, accessible) in services {
            for account in RelayKeychain.accounts(accessGroup: sharedGroup, service: service) {
                // Read from the shared group, then written again without a group: the delete in write removes the
                // shared copy and the add puts it in the default (the app's own).
                guard let data = try? RelayKeychain.read(account: account, accessGroup: sharedGroup, service: service) else { continue }
                try? RelayKeychain.write(data, account: account, service: service, accessible: accessible)
            }
        }
    }
}

/// A fresh install starts unpaired (decision of 2026-11-13). iOS keeps an app's Keychain items when the app is
/// deleted, so without this a reinstalled app found its old pairing (server, passes, push key, the passcode copy)
/// and kept reaching an assistant that might be gone. The device key stays (2026-12-02, `deviceIdentity`). An update keeps the app's own data, a
/// reinstall doesn't: `seenKey` in the app's defaults says this install has run before. Versions from before it
/// set nothing there, so an update from one is told apart by its chat cache, which they made once paired.
public enum FreshInstall {
    public static let seenKey = "installSeen"

    /// Whether this launch is the first of a fresh install, recording that this install has now run.
    public static func isFirstLaunch(defaults: UserDefaults, cacheDirectory: URL) -> Bool {
        if defaults.bool(forKey: seenKey) { return false }
        defaults.set(true, forKey: seenKey)
        return !FileManager.default.fileExists(atPath: cacheDirectory.path)
    }

    /// Every Keychain item this app can reach, in its own group and the one shared with its extension, except this
    /// device's relay identity (`deviceIdentity`). `services`: only those (tests, which mustn't touch a Mac's own items).
    public static func clearKeychain(services: [String]? = nil) {
        if services == nil { SecItemDelete([kSecClass as String: kSecClassKey] as CFDictionary) }
        var items: [[String: Any]] = []
        for service in services?.map(Optional.some) ?? [nil] {
            var out: AnyObject?
            var all: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecReturnAttributes as String: true,
                                      kSecMatchLimit as String: kSecMatchLimitAll]
            all[kSecAttrService as String] = service
            if SecItemCopyMatching(all as CFDictionary, &out) == errSecSuccess { items += out as? [[String: Any]] ?? [] }
        }
        for item in items {
            let service = item[kSecAttrService as String] as? String, account = item[kSecAttrAccount as String] as? String
            if deviceIdentity.contains(where: { $0.service == service && $0.account == account }) { continue }
            var one: [String: Any] = [kSecClass as String: kSecClassGenericPassword]
            for key in [kSecAttrService as String, kSecAttrAccount as String, kSecAttrAccessGroup as String] { one[key] = item[key] }
            SecItemDelete(one as CFDictionary)
        }
    }

    /// This device's relay identity, kept through a reinstall and Reset KrewBot (2026-12-02): its key (`did`) and its
    /// lm-attests with the App Attest key they vouch for. A new key is a new relay identity, which Apple's DeviceCheck
    /// bit allows once a month (`device_limit`): a second reinstall or reset in a month would have left it home-only.
    static let deviceIdentity = [(service: RelayKeychain.service, account: DeviceIdentity.keyAccount),
                                        (service: RelayKeychain.service, account: KeychainAttestStore.account)]

    /// Reset KrewBot on this iPhone (TestFlight, 2026-12-01): the app's settings (`domain`) and everything in
    /// `folders` go, as a reinstall leaves it, except what's in `keeping` (a large download). This install has still
    /// run (`seenKey`), so the next launch doesn't clear a sign-in made after the reset.
    public static func wipeData(defaults: UserDefaults, domain: String, folders: [URL], keeping: [URL]) {
        defaults.removePersistentDomain(forName: domain)
        defaults.set(true, forKey: seenKey)
        for folder in folders { remove(contentsOf: folder, keeping: keeping.map(\.standardizedFileURL.path)) }
    }

    private static func remove(contentsOf folder: URL, keeping: [String]) {
        for item in (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? [] {
            let path = item.standardizedFileURL.path
            if keeping.contains(path) { continue }
            if keeping.contains(where: { $0.hasPrefix(path + "/") }) {
                remove(contentsOf: item, keeping: keeping)
            } else {
                try? FileManager.default.removeItem(at: item)
            }
        }
    }
}
