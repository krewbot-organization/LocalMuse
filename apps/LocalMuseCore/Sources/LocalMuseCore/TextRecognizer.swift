#if canImport(Vision)
import Foundation
import ImageIO
import Vision

/// The text in a picture, read with Vision's text recognition, for a model that can't see pictures (the server's
/// mac_recognize_text, server/src/runtime/image-text.ts). The language is detected automatically. The text is never
/// logged.
public enum TextRecognizer {
    /// A picture larger than this isn't read.
    public static let maxBytes = 10 * 1024 * 1024
    /// Text past this is cut short.
    public static let maxCharacters = 4000
    /// Recognition stops after this long.
    public static let timeout: TimeInterval = 15

    /// One picture's recognition: run on one thread, cancelled from another when it takes too long.
    private final class Job: @unchecked Sendable {
        let image: CGImage
        let request = VNRecognizeTextRequest()

        init(image: CGImage) {
            self.image = image
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = true
            request.automaticallyDetectsLanguage = true
        }

        func run() throws -> String {
            try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
            let lines = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
            return String(lines.joined(separator: "\n").prefix(TextRecognizer.maxCharacters))
        }
    }

    public struct Failure: Error, CustomStringConvertible {
        public let description: String
    }

    /// The lines of text in the picture, top to bottom ("" when there's none).
    public static func text(in data: Data, timeout: TimeInterval = timeout) async throws -> String {
        guard data.count <= maxBytes else { throw Failure(description: "The picture is too big to read.") }
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
        else { throw Failure(description: "That isn't a picture this Mac can open.") }
        let job = Job(image: image)
        return try await withThrowingTaskGroup(of: String.self) { group in
            group.addTask { try await Task.detached(priority: .utility) { try job.run() }.value }
            group.addTask {
                try await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
                job.request.cancel()
                throw Failure(description: "Reading the picture took too long.")
            }
            defer { group.cancelAll() }
            return try await group.next()!
        }
    }
}
#endif
