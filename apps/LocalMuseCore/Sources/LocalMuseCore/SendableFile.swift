import Foundation

/// A file on this Mac the agent may send out (a Messages attachment): the file a path leads to, links resolved (a
/// file in ~/Dropbox is the one in ~/Library/CloudStorage), and never one on KrewBot's forbidden list (credentials
/// and KrewBot's own data, as the server's policy.ts lists them), by the path given or by the real one.
public enum SendableFile {
    public struct Refused: Error, LocalizedError {
        public let errorDescription: String?
    }

    /// Folders under the home folder whose files never leave the Mac.
    private static let forbidden = [
        ".ssh", ".aws", ".gnupg", ".netrc", ".config/gh", ".docker/config.json", ".kube",
        "Library/Keychains", "Library/Application Support/KrewBot",
    ]
    /// Browsers' cookie and password stores (a file by exactly this name under ~/Library).
    private static let stores: Set<String> = ["Cookies", "Cookies-journal", "Login Data", "Login Data-journal"]

    /// The real file at `path` (~ expanded, links resolved) when it may be sent; throws `Refused` when it may not.
    public static func check(_ path: String, home: String = NSHomeDirectory()) throws -> URL {
        let given = URL(fileURLWithPath: (path as NSString).expandingTildeInPath).standardizedFileURL
        let real = given.resolvingSymlinksInPath()
        let homes = Set([home, URL(fileURLWithPath: home).resolvingSymlinksInPath().path])
        for url in [given, real] where isForbidden(url.path, homes: homes) {
            throw Refused(errorDescription: "\(path) is on KrewBot's forbidden list (credentials and KrewBot's own data): it isn't sent.")
        }
        return real
    }

    private static func isForbidden(_ path: String, homes: Set<String>) -> Bool {
        homes.contains { home in
            guard path.hasPrefix(home + "/") else { return false }
            let rel = String(path.dropFirst(home.count + 1))
            if forbidden.contains(where: { rel == $0 || rel.hasPrefix($0 + "/") }) { return true }
            let parts = rel.split(separator: "/").map(String.init)
            return parts.first == "Library" && stores.contains(parts.last ?? "")
        }
    }
}
