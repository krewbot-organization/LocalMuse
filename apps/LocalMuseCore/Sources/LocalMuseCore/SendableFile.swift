import Foundation

/// A file on this Mac the agent may send out (a Messages attachment): the file at the path itself, never one a link
/// leads to, and never one on KrewBot's forbidden list (credentials and KrewBot's own data, as the server's
/// policy.ts lists them).
public enum SendableFile {
    public struct Refused: Error, LocalizedError {
        public let errorDescription: String?
    }

    /// macOS's own links at the top of the disk (/tmp, /var, /etc), which every path may go through.
    private static let systemLinks: Set<String> = ["/tmp", "/var", "/etc"]

    /// Places under the home folder whose files never leave the Mac.
    private static let forbidden = [
        ".ssh", ".aws", ".gnupg", ".netrc", ".config/gh", ".docker/config.json", ".kube",
        "Library/Keychains", "Library/Application Support/KrewBot",
    ]

    /// The file at `path` (~ expanded) when it may be sent; throws `Refused` when it may not.
    public static func check(_ path: String, home: String = NSHomeDirectory()) throws -> URL {
        let url = URL(fileURLWithPath: (path as NSString).expandingTildeInPath).standardizedFileURL
        var prefix = ""
        for part in url.pathComponents.dropFirst() {
            prefix += "/" + part
            guard !systemLinks.contains(prefix) else { continue }
            if (try? FileManager.default.destinationOfSymbolicLink(atPath: prefix)) != nil {
                throw Refused(errorDescription: "\(path) is reached through a link: send the file itself.")
            }
        }
        let inHome = url.path.hasPrefix(home + "/") ? String(url.path.dropFirst(home.count + 1)) : nil
        let refused = inHome.map { rel in forbidden.contains { rel == $0 || rel.hasPrefix($0 + "/") } } ?? false
        if refused || url.lastPathComponent.contains("Cookies") || url.lastPathComponent.contains("Login Data") {
            throw Refused(errorDescription: "\(path) is on KrewBot's forbidden list (credentials and KrewBot's own data): it isn't sent.")
        }
        return url
    }
}
