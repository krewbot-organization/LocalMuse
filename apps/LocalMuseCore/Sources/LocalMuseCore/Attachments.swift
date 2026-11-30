// Attachments go over plain HTTP next to the WebSocket (design §5), with the same certificate pinning; through
// the relay, on file channels instead (Relay/ChannelFiles.swift).
import Foundation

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

    private static func get(_ url: URL, endpoint: Endpoint, notFound: String) async throws -> Data {
        var request = URLRequest(url: url)
        request.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        let session = URLSession(configuration: endpoint.configure(.default), delegate: PinningDelegate(fingerprint: endpoint.pinnedFingerprint), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            // Its real status (B4): a busy assistant (429) is asked again; a missing file says so.
            let message = status == 404 ? nil : (try? JSONDecoder().decode(HttpError.self, from: data))?.error
            throw Transfers.error(status: status, message: message, upload: false, notFound: notFound)
        }
        return data
    }
}
