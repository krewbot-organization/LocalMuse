import Foundation
import CryptoKit
import LocalMuseCore

/// Updating KrewBot updates the pin. Verify the archive before extraction and the executable on every launch.
actor CuaInstaller {
    static let shared = CuaInstaller()
    private let archive = "3b3cc02c2dff3198d7aa54d34f4d9c8228e1aee978a686d9c8bb4e1d751fad1a"
    private let binary = "3bca0ed6c628c17e58d0d4fdb14b9a73defdc573994da4aac02513b80e773b05"
    private let url = URL(string: "https://files.pythonhosted.org/packages/50/43/86255b11a129fb8c401645d2772066cca18b9451d763109a8f21f0383c44/cua_driver-0.73.7-py3-none-macosx_13_0_universal2.whl")!
    private var installing: Task<URL, Error>?

    func install() async throws -> URL {
        if let installing { return try await installing.value }
        let task = Task { try await installVerified() }
        installing = task
        defer { installing = nil }
        return try await task.value
    }

    private func digest(_ url: URL) throws -> String {
        SHA256.hash(data: try Data(contentsOf: url, options: .mappedIfSafe)).map { String(format: "%02x", $0) }.joined()
    }

    private func installVerified() async throws -> URL {
        let fm = FileManager.default
        let dir = try fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("KrewBot/Cua/0.73.7", isDirectory: true)
        let executable = dir.appendingPathComponent("cua-driver")
        if fm.isExecutableFile(atPath: executable.path), try digest(executable) == binary { return executable }
        try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let (file, response) = try await URLSession.shared.download(from: url)
        defer { try? fm.removeItem(at: file) }
        guard (response as? HTTPURLResponse)?.statusCode == 200, try digest(file) == archive else {
            throw CuaProcess.Failure("Could not verify the Cua Driver download.")
        }
        let temp = dir.appendingPathComponent(UUID().uuidString)
        defer { try? fm.removeItem(at: temp) }
        let unzip = Process()
        unzip.executableURL = URL(fileURLWithPath: "/usr/bin/unzip")
        unzip.arguments = ["-q", "-j", file.path, "cua_driver/bin/cua-driver", "*.dist-info/licenses/LICENSE", "-d", temp.path]
        try unzip.run()
        unzip.waitUntilExit()
        let candidate = temp.appendingPathComponent("cua-driver")
        guard unzip.terminationStatus == 0, try digest(candidate) == binary else {
            throw CuaProcess.Failure("Cua Driver failed verification.")
        }
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: candidate.path)
        try Data(contentsOf: temp.appendingPathComponent("LICENSE")).write(to: dir.appendingPathComponent("LICENSE"), options: .atomic)
        if fm.fileExists(atPath: executable.path) { _ = try fm.replaceItemAt(executable, withItemAt: candidate) }
        else { try fm.moveItem(at: candidate, to: executable) }
        return executable
    }
}
