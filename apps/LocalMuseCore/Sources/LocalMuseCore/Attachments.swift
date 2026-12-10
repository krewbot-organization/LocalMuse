// Attachments go over plain HTTP next to the WebSocket (design §5), with the same certificate pinning; through
// the relay, on file channels instead (Relay/ChannelFiles.swift).
import Foundation

/// Where a file the server named is written in a folder of the app's: the name's last path component only, its
/// leading dots dropped (".zshrc" is saved as "zshrc"; nothing left: "file"), never `.` or `..`, and never outside the
/// folder (a server's "../../Library/LaunchAgents/x.plist" can't land there). The same rule as the server's own names
/// (attachment-store's sanitizeName).
public enum ServerFileName {
    public struct Refused: LocalizedError {
        public var errorDescription: String? { "That file's name can't be saved on this device." }
    }

    public static func url(_ name: String, in folder: URL) throws -> URL {
        let last = (name as NSString).lastPathComponent
        guard last != ".", last != "..", !last.contains("/") else { throw Refused() }
        let stripped = String(last.drop { $0 == "." })
        let saved = stripped.isEmpty ? "file" : stripped
        let url = folder.appendingPathComponent(saved, isDirectory: false).standardizedFileURL
        // Standardized on both sides (not symlink-resolved): the temp folder is /var/…, which is /private/var/….
        guard url.deletingLastPathComponent().path == folder.standardizedFileURL.path else { throw Refused() }
        return url
    }
}

public enum AttachmentUploader {
    public static let maxBytes = 25 * 1024 * 1024

    public static func upload(data: Data, name: String, mime: String, endpoint: Endpoint, progress: TransferProgress? = nil) async throws -> Attachment {
        guard data.count <= maxBytes else { throw Transfers.error(status: 413, message: nil, upload: true) }
        var request = URLRequest(url: endpoint.httpBase.appendingPathComponent("attachments"))
        request.httpMethod = "POST"
        request.timeoutInterval = 120
        request.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        request.setValue(mime, forHTTPHeaderField: "Content-Type")
        request.setValue(name.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "file", forHTTPHeaderField: "X-Filename")
        let session = URLSession(configuration: endpoint.configure(.ephemeral), delegate: PinningDelegate(fingerprint: endpoint.pinnedFingerprint), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let (body, response) = try await session.upload(for: request, from: data, delegate: progress.map(UploadProgressDelegate.init))
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 200 {
            guard let ok = try? JSONDecoder().decode(UploadResponse.self, from: body) else { throw Transfers.badAnswer(upload: true) }
            return ok.attachment
        }
        throw Transfers.error(status: status, message: (try? JSONDecoder().decode(HttpError.self, from: body))?.error, upload: true)
    }

    public static func download(id: String, endpoint: Endpoint) async throws -> Data {
        try await get(endpoint.httpBase.appendingPathComponent("attachments/\(id)"), endpoint: endpoint, notFound: "Attachment not found")
    }

    /// `GET /library/<id>`; ids like `ws:reports/q3.md` contain slashes, so the id is one encoded segment.
    public static func downloadLibrary(id: String, endpoint: Endpoint) async throws -> Data {
        let segment = id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? id
        guard let url = URL(string: endpoint.httpBase.absoluteString + "/library/" + segment) else {
            throw Transfers.error(status: 404, message: nil, upload: false, notFound: "File not found")
        }
        return try await get(url, endpoint: endpoint, notFound: "File not found")
    }

    /// `GET /files/<path>` (Library → System files): any size, written to `destination` as it comes, with its
    /// progress. The path is one encoded segment.
    public static func downloadSystemFile(path: String, endpoint: Endpoint, to destination: URL, progress: TransferProgress? = nil) async throws {
        let segment = path.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? path
        guard let url = URL(string: endpoint.httpBase.absoluteString + "/files/" + segment) else {
            throw Transfers.error(status: 404, message: nil, upload: false, notFound: "File not found")
        }
        var request = URLRequest(url: url)
        request.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        let delegate = FileDownloadDelegate(pinning: PinningDelegate(fingerprint: endpoint.pinnedFingerprint), destination: destination, progress: progress)
        let session = URLSession(configuration: endpoint.configure(.default), delegate: delegate, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let status = try await delegate.run(session.downloadTask(with: request))
        guard status == 200 else {
            let message = status == 404 ? nil : delegate.errorBody.flatMap { try? JSONDecoder().decode(HttpError.self, from: $0) }?.error
            throw Transfers.error(status: status, message: message, upload: false, notFound: "File not found")
        }
    }

    private static func get(_ url: URL, endpoint: Endpoint, notFound: String) async throws -> Data {
        var request = URLRequest(url: url)
        request.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        let session = URLSession(configuration: endpoint.configure(.default), delegate: PinningDelegate(fingerprint: endpoint.pinnedFingerprint), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            // Its real status: a busy assistant (429) is asked again; a missing file says so.
            let message = status == 404 ? nil : (try? JSONDecoder().decode(HttpError.self, from: data))?.error
            throw Transfers.error(status: status, message: message, upload: false, notFound: notFound)
        }
        return data
    }
}

/// A download to disk (the system's own temporary file, moved into place), its progress as it comes, the pinned
/// certificate checked as for every other request.
final class FileDownloadDelegate: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    let pinning: PinningDelegate
    let destination: URL
    let progress: TransferProgress?
    /// A refusal's body (the route's `{error}`).
    private(set) var errorBody: Data?
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Int, Error>?
    private var status = 0
    private var moveError: Error?

    init(pinning: PinningDelegate, destination: URL, progress: TransferProgress?) {
        self.pinning = pinning
        self.destination = destination
        self.progress = progress
    }

    /// Runs the task: its HTTP status once it's done (the file in place when it's 200).
    func run(_ task: URLSessionDownloadTask) async throws -> Int {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (c: CheckedContinuation<Int, Error>) in
                lock.withLock { continuation = c }
                task.resume()
            }
        } onCancel: { task.cancel() }
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async
        -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        await pinning.urlSession(session, didReceive: challenge)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard totalBytesExpectedToWrite > 0 else { return }
        progress?(min(1, Double(totalBytesWritten) / Double(totalBytesExpectedToWrite)))
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        let code = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
        lock.withLock { status = code }
        guard code == 200 else {
            errorBody = try? Data(contentsOf: location)
            return
        }
        do {
            try? FileManager.default.removeItem(at: destination)
            try FileManager.default.moveItem(at: location, to: destination)
        } catch {
            lock.withLock { moveError = error }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let (c, result): (CheckedContinuation<Int, Error>?, Result<Int, Error>) = lock.withLock {
            defer { continuation = nil }
            if let error = error ?? moveError { return (continuation, .failure(error)) }
            return (continuation, .success(status))
        }
        c?.resume(with: result)
    }
}
