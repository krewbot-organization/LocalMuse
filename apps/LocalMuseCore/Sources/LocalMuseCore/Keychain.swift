// Device credentials live in a ThisDeviceOnly Keychain item (design §4): never synced or backed up.
import Foundation
import Security

/// Every assistant this device is paired with, one Keychain item each (account `assistant:<serverId>`), so each
/// keeps its own token, pass and relay route. Before several assistants, there was one item (account `server`): it
/// moves to its own the first time the list is read. The order the person sees and which one is in front are the
/// apps' (`AssistantList`), not kept here. The Mac's own assistant (Host mode) is never saved: its token is in the
/// server's file, read again at each launch.
public enum CredentialStore {
    private static let service = "KrewBot"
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

    /// Forgets every assistant.
    public static func deleteAll() {
        RelayKeychain.delete(account: legacyAccount, service: service)
        for account in RelayKeychain.accounts(service: service) where account.hasPrefix(prefix) {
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

/// macOS keeps items in its file-based login keychain unless asked for the data-protection one, and the file one
/// ignores ThisDeviceOnly: Time Machine and Migration Assistant copy it (audit #46). With `on`, every KrewBot item on
/// the Mac goes to the data-protection keychain, and `migrate()` moves the existing ones there once. Off until it's
/// tested that an updated app moves them without a macOS keychain dialog (UX review item 17): a hidden Mac app
/// preference (`settingKey`, SETUP.md) turns it on for that test, and `configure` reads it at launch. It needs the
/// app's application-identifier entitlement (the release signing adds it with the Developer ID profile): a build
/// without one gets errSecMissingEntitlement there, so `configure` keeps it off on one (ad hoc builds). The iPhone
/// has only that keychain.
public enum DataProtectionKeychain {
    public static var on = false
    static let movedKey = "keychainDataProtectionMoved"
    /// The hidden preference (`defaults write com.krewbot.mac KrewBot.dataProtectionKeychain -bool true`); unset: off.
    public static let settingKey = "KrewBot.dataProtectionKeychain"
    /// Set the first time it's on: from then items may be in the data-protection keychain, which reads with it off
    /// don't see, so it stays on even if the preference is turned off again (nothing moves them back).
    public static let usedKey = "keychainDataProtectionUsed"

    /// At launch, before any Keychain access (macOS): `on` from the preference, or from having been on before.
    /// `probe` asks the data-protection keychain for an item; errSecMissingEntitlement (an ad hoc build) keeps it
    /// off, logged.
    @discardableResult
    public static func configure(defaults: UserDefaults = .standard, probe: () -> OSStatus = probeDataProtection,
                                 log: (String) -> Void = { NSLog("%@", $0) }) -> Bool {
        #if os(macOS)
        let wanted = defaults.bool(forKey: settingKey), used = defaults.bool(forKey: usedKey)
        guard wanted || used else { on = false; return false }
        if probe() == errSecMissingEntitlement {
            log("KrewBot: the data-protection keychain needs the app's entitlement (an ad hoc build?); staying on the login keychain")
            on = false
            return false
        }
        if !wanted { log("KrewBot: \(settingKey) is off, but items may already be in the data-protection keychain; it stays on") }
        defaults.set(true, forKey: usedKey)
        on = true
        return true
        #else
        return false
        #endif
    }

    /// A lookup in the data-protection keychain for an item that isn't there: its status says whether the app may use it.
    public static func probeDataProtection() -> OSStatus {
        #if os(macOS)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "KrewBot.probe",
            kSecAttrAccount as String: "probe",
            kSecMatchLimit as String: kSecMatchLimitOne,
            kSecUseDataProtectionKeychain as String: true,
        ]
        return SecItemCopyMatching(query as CFDictionary, nil)
        #else
        return errSecSuccess
        #endif
    }

    /// `query` for the data-protection keychain when `dataProtection` (macOS; unchanged elsewhere and when off).
    public static func scoped(_ query: [String: Any], _ dataProtection: Bool = on) -> [String: Any] {
        #if os(macOS)
        guard dataProtection else { return query }
        var q = query
        q[kSecUseDataProtectionKeychain as String] = true
        return q
        #else
        return query
        #endif
    }

    /// Once (when on): the Mac's items from the login keychain into the data-protection one. An item that can't be
    /// read or written stays where it is, and it's tried again at the next launch.
    public static func migrate(defaults: UserDefaults = .standard) {
        #if os(macOS)
        guard on, !defaults.bool(forKey: movedKey) else { return }
        var allMoved = true
        let services: [(String, CFString)] = [
            ("KrewBot", kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly),
            (RelayKeychain.service, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly),
            ("KrewBot.passcode", kSecAttrAccessibleWhenUnlockedThisDeviceOnly),
        ]
        for (service, accessible) in services {
            for account in RelayKeychain.accounts(service: service, dataProtection: false) {
                do {
                    guard let data = try RelayKeychain.read(account: account, service: service, dataProtection: false) else { continue }
                    try RelayKeychain.write(data, account: account, service: service, accessible: accessible)
                    RelayKeychain.delete(account: account, service: service, dataProtection: false)
                } catch {
                    allMoved = false
                }
            }
        }
        if allMoved { defaults.set(true, forKey: movedKey) }
        #endif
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
/// deleted, so without this a reinstalled app found its old pairing (server, device key, passes, push key, the
/// passcode copy) and kept reaching an assistant that might be gone. An update keeps the app's own data, a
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

    /// Every Keychain item this app can reach, in its own group and the one shared with its extension.
    public static func clearKeychain() {
        for itemClass in [kSecClassGenericPassword, kSecClassKey] {
            SecItemDelete([kSecClass as String: itemClass] as CFDictionary)
        }
    }
}
