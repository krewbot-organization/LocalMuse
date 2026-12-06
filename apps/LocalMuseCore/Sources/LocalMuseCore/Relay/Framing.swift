// Big messages on the relay route's data channel (design §3; the server's server/src/relay/framing.ts). One
// WebRTC message is at most 256 KiB, but a frame can be bigger (a long chat, a catch-up after being away).
// Both ends cut a text message over pieceBytes into pieces and put them back together; each piece is a text
// message `~<id>:<index>:<count>\n<part of the UTF-8 text, cut on a character boundary>`, sent one after
// another on the ordered, reliable channel. A whole message is JSON, so it never starts with "~".
import Foundation

enum Framing {
    /// The most one piece carries (well under the 256 KiB limit).
    static let pieceBytes = 64 * 1024
    /// The biggest message put back together; anything bigger ends the channel.
    static let maxJoinedBytes = 16 * 1024 * 1024
    static let mark = UInt8(ascii: "~")

    /// `text` as the messages to send: itself if it fits, else its pieces.
    static func split(_ text: String, id: Int, pieceBytes: Int = Framing.pieceBytes) -> [String] {
        let bytes = Array(text.utf8)
        guard bytes.count > pieceBytes else { return [text] }
        var parts: [ArraySlice<UInt8>] = []
        var start = 0
        while start < bytes.count {
            var end = min(start + pieceBytes, bytes.count)
            // Back off to a character boundary: never end just before a UTF-8 continuation byte (10xxxxxx).
            while end < bytes.count, bytes[end] & 0xC0 == 0x80 { end -= 1 }
            parts.append(bytes[start..<end])
            start = end
        }
        return parts.enumerated().map { i, p in "~\(id):\(i):\(parts.count)\n" + String(decoding: p, as: UTF8.self) }
    }

    enum JoinError: Error { case interleaved, badHeader, outOfOrder, tooBig }

    /// Puts pieces back together, in order; whole messages pass straight through.
    struct Joiner {
        private var id: Substring?
        private var count = 0
        private var parts: [Data] = []
        private var bytes = 0
        private let maxBytes: Int

        init(maxBytes: Int = Framing.maxJoinedBytes) { self.maxBytes = maxBytes }

        /// The whole message once complete (or `msg` itself if it wasn't a piece); nil while pieces are due.
        mutating func push(_ msg: Data) throws -> Data? {
            guard msg.first == Framing.mark else {
                if id != nil { throw JoinError.interleaved }
                return msg
            }
            guard let nl = msg.firstIndex(of: UInt8(ascii: "\n")),
                  let header = String(data: msg[msg.startIndex..<nl], encoding: .utf8)?.dropFirst()
            else { throw JoinError.badHeader }
            let fields = header.split(separator: ":", omittingEmptySubsequences: false)
            guard fields.count == 3, fields.allSatisfy({ !$0.isEmpty && $0.count <= 15 && $0.allSatisfy(\.isASCII) && $0.allSatisfy(\.isNumber) }),
                  let index = Int(fields[1]), let total = Int(fields[2])
            else { throw JoinError.badHeader }
            if let id {
                guard fields[0] == id, index == parts.count, total == count else { throw JoinError.outOfOrder }
            } else {
                guard index == 0, total >= 2, total <= maxBytes / 1024 + 1 else { throw JoinError.outOfOrder }
                id = fields[0]
                count = total
            }
            let part = msg[msg.index(after: nl)...]
            bytes += part.count
            guard bytes <= maxBytes else { throw JoinError.tooBig }
            parts.append(Data(part))
            guard parts.count == count else { return nil }
            var whole = Data(capacity: bytes)
            for p in parts { whole.append(p) }
            id = nil
            parts = []
            bytes = 0
            return whole
        }
    }
}
