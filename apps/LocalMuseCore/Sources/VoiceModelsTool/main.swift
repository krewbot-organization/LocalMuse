// Fills a folder with exactly the speech models the apps load for calls (V10), by having FluidAudio download them
// the way it would load them, then writes manifest.json: every file's path, size and SHA-256. Run by
// apps/scripts/voice-models.sh, which uploads the folder to KrewBot's copy. Usage: voice-models <folder>
import CryptoKit
import Foundation
import LocalMuseVoice

let args = CommandLine.arguments
guard args.count == 2 else {
    FileHandle.standardError.write(Data("usage: voice-models <folder>\n".utf8))
    exit(2)
}
let root = URL(fileURLWithPath: args[1], isDirectory: true)
try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
_ = try await VoiceModelSet.load(root: root, download: true)

// PocketTTS downloads all its voices; the set keeps only the ones offered (V16).
let fm = FileManager.default
for case let url as URL in fm.enumerator(at: root, includingPropertiesForKeys: nil)!.allObjects
where url.pathExtension == "safetensors" && !VoiceModelSet.voices.contains(url.deletingPathExtension().lastPathComponent) {
    try fm.removeItem(at: url)
}

var files: [VoiceModelManifest.File] = []
let skip: Set<String> = ["manifest.json", ".DS_Store"]
let all = fm.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey])!.allObjects
for case let url as URL in all {
    let values = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
    guard values.isRegularFile == true, !skip.contains(url.lastPathComponent) else { continue }
    let path = String(url.standardizedFileURL.path.dropFirst(root.standardizedFileURL.path.count + 1))
    let handle = try FileHandle(forReadingFrom: url)
    var hasher = SHA256()
    while let chunk = try handle.read(upToCount: 1 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
    try handle.close()
    let hash = hasher.finalize().map { String(format: "%02x", $0) }.joined()
    files.append(.init(path: path, size: Int64(values.fileSize ?? 0), sha256: hash))
}
files.sort { $0.path < $1.path }
let manifest = VoiceModelManifest(version: VoiceModelSet.version, files: files)
let encoder = JSONEncoder()
encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
try encoder.encode(manifest).write(to: root.appendingPathComponent("manifest.json"))
print("\(files.count) files, \(manifest.totalBytes / 1_000_000) MB, set \(manifest.version)")
