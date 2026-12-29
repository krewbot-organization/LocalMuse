// The Mac app at full CPU for seconds while a long reply streamed: every frame (up to 60 a second) split the whole
// reply into blocks again and parsed every block's inline Markdown again. Now the finished lines' split is kept,
// and each block's inline text is parsed once, so a frame parses only what's new.
import SwiftUI
import XCTest
@testable import LocalMuseUI

@MainActor
final class StreamingMarkdownCacheTests: XCTestCase {
    /// A long reply with every kind of block: paragraphs a blank line apart, lists, a quote, code, a table.
    static let reply: String = (0..<12).map { k in
        """
        ## Part \(k)

        Some **bold** words and `code` in a paragraph about part \(k), with [a link](https://example.com/\(k)).
        It goes on for a second line.

        Another paragraph after a blank line.

        - first point \(k)
        - second point with *emphasis*
          - a nested one
        1. numbered
        2) another

        > a quote
        > that goes on

        ```swift
        let x = \(k)
        | not a table |
        ```

        | Name | Price |
        |:---|---:|
        | A \(k) | $\(k).00 |
        | B | $2 |
        ---
        """
    }.joined(separator: "\n\n")

    /// The reply as it streams: a few characters at a time, as the reveal shows it.
    static func prefixes(_ text: String, step: Int) -> [String] {
        var out: [String] = []
        var n = 0
        while n < text.count { n = min(text.count, n + step); out.append(String(text.prefix(n))) }
        return out
    }

    func testTheKeptSplitIsExactlyTheFullSplitAtEveryPoint() {
        for step in [1, 3, 17, 64] {
            let cache = MarkdownBlocksCache()
            for p in Self.prefixes(Self.reply, step: step) {
                XCTAssertEqual(cache.blocks(p), MuseMarkdown.blocks(p), "differs at \(p.count) characters (step \(step))")
            }
        }
    }

    func testANewTextThatDoesNotContinueTheOldOneIsSplitFromTheStart() {
        let cache = MarkdownBlocksCache()
        _ = cache.blocks("# One\n\nfirst words\n\n- a\n- b\n")
        let other = "Something else\n\n| A | B |\n|---|---|\n| 1 | 2 |\n"
        XCTAssertEqual(cache.blocks(other), MuseMarkdown.blocks(other))
    }

    func testAStreamedReplyIsSplitLineByLineOnlyOnce() {
        let frames = Self.prefixes(Self.reply, step: 4)
        let before = frames.reduce(0) { $0 + $1.components(separatedBy: "\n").count }
        let cache = MarkdownBlocksCache()
        for p in frames { _ = cache.blocks(p) }
        let lines = Self.reply.components(separatedBy: "\n").count
        print("lines split for \(frames.count) frames of a \(lines)-line reply: before \(before), after \(cache.linesParsed)")
        // Each frame parses the lines new since the last frame, the last two again (the growing one and the one before
        // it, which a table's look-ahead reads), and a table still growing from its first row.
        XCTAssertLessThanOrEqual(cache.linesParsed, lines + 6 * frames.count)
        XCTAssertLessThan(cache.linesParsed * 20, before)
    }

    func testABlocksInlineTextIsParsedOncePerChange() {
        MuseMarkdown.inlineKept.removeAllObjects()
        let frames = Self.prefixes(Self.reply, step: 4)
        // What each frame draws: every block's inline text (a paragraph block is its paragraphs).
        func inlineTexts(_ blocks: [MuseMarkdown.Block]) -> [String] {
            blocks.flatMap { b -> [String] in
                switch b {
                case .paragraph(let s): s.components(separatedBy: "\n\n")
                case .heading(_, let s), .bullet(_, let s), .numbered(_, let s), .quote(let s): [s]
                case .table(let h, _, let rows): h + rows.flatMap { $0 }
                case .code, .rule: []
                }
            }
        }
        var before = 0
        let start = MuseMarkdown.inlineParses
        let cache = MarkdownBlocksCache()
        for p in frames {
            let texts = inlineTexts(cache.blocks(p))
            before += texts.count
            for t in texts { _ = MuseMarkdown.attributed(t) }
        }
        let after = MuseMarkdown.inlineParses - start
        print("inline Markdown parses for \(frames.count) frames: before \(before), after \(after)")
        // Only the growing text is new in a frame: about one parse per frame, plus each finished piece once.
        XCTAssertLessThanOrEqual(after, 2 * frames.count + inlineTexts(MuseMarkdown.blocks(Self.reply)).count)
        XCTAssertLessThan(after * 10, before)
        XCTAssertEqual(MuseMarkdown.attributed("a **b**"), try AttributedString(markdown: "a **b**", options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
    }
}
