// A model that can't see pictures gets the text macOS recognizes in them (mac_recognize_text, TextRecognizer): made-up
// screenshots in English, Italian and Hebrew, drawn here, read back with the language detected automatically; a
// picture with no text reads "", and something that isn't a picture is refused.
#if canImport(Vision) && canImport(AppKit)
import AppKit
import CoreText
import XCTest
@testable import LocalMuseCore

final class TextRecognitionTests: XCTestCase {
    /// A made-up screenshot: black lines of text on white, as a PNG.
    private func screenshot(_ lines: [String], rightToLeft: Bool = false) throws -> Data {
        let (w, h) = (1200, 120 + 90 * lines.count)
        let ctx = try XCTUnwrap(CGContext(
            data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        ctx.setFillColor(CGColor(gray: 1, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        let font = CTFontCreateWithName("Helvetica" as CFString, 48, nil)
        for (i, line) in lines.enumerated() {
            let text = NSAttributedString(string: line, attributes: [
                .font: font, .foregroundColor: CGColor(gray: 0, alpha: 1),
            ])
            let ctLine = CTLineCreateWithAttributedString(text)
            let width = CTLineGetTypographicBounds(ctLine, nil, nil, nil)
            ctx.textPosition = CGPoint(x: rightToLeft ? Double(w) - 60 - width : 60, y: Double(h - 100 - 90 * i))
            CTLineDraw(ctLine, ctx)
        }
        let image = try XCTUnwrap(ctx.makeImage())
        return try XCTUnwrap(NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]))
    }

    /// Lower-cased, without spaces: what recognition must find, however it splits words.
    private func squashed(_ s: String) -> String { s.lowercased().filter { !$0.isWhitespace } }

    func testEnglishScreenshot() async throws {
        let text = try await TextRecognizer.text(in: screenshot(["Invoice 4512", "Total due: $1,240.00", "Pay by March 3"]))
        for want in ["Invoice 4512", "Total due", "1,240.00", "Pay by March 3"] {
            XCTAssertTrue(squashed(text).contains(squashed(want)), "\(want) not in \(text)")
        }
        XCTAssertEqual(text.split(separator: "\n").count, 3)
    }

    func testItalianScreenshot() async throws {
        let text = try await TextRecognizer.text(in: screenshot(["Prenotazione confermata", "Arrivo: venerdì 21 maggio", "Città: Bologna"]))
        for want in ["Prenotazione confermata", "venerdì 21 maggio", "Città: Bologna"] {
            XCTAssertTrue(squashed(text).contains(squashed(want)), "\(want) not in \(text)")
        }
    }

    func testHebrewScreenshot() async throws {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        let languages = (try? request.supportedRecognitionLanguages()) ?? []
        let text = try await TextRecognizer.text(in: screenshot(["שלום עולם", "הזמנה מספר 4512"], rightToLeft: true))
        // Said in the test log either way: whether this macOS reads Hebrew, and what it read.
        print("Hebrew supported: \(languages.contains { $0.hasPrefix("he") }) (\(languages.joined(separator: ","))); read: \(text)")
        try XCTSkipUnless(languages.contains { $0.hasPrefix("he") }, "This macOS's text recognition doesn't read Hebrew.")
        XCTAssertTrue(text.contains("4512"), text)
        XCTAssertTrue(squashed(text).contains(squashed("שלום עולם")), text)
    }

    func testNoTextAndNotAPicture() async throws {
        XCTAssertEqual(try await TextRecognizer.text(in: screenshot([])), "")
        do {
            _ = try await TextRecognizer.text(in: Data("not a picture".utf8))
            XCTFail("read something that isn't a picture")
        } catch is TextRecognizer.Failure {}
        do {
            _ = try await TextRecognizer.text(in: Data(count: TextRecognizer.maxBytes + 1))
            XCTFail("read a picture over the limit")
        } catch is TextRecognizer.Failure {}
    }

    func testLongTextIsCutShort() async throws {
        let line = String(repeating: "Lorem ipsum dolor ", count: 4)
        let text = try await TextRecognizer.text(in: screenshot(Array(repeating: line, count: 70)))
        XCTAssertLessThanOrEqual(text.count, TextRecognizer.maxCharacters)
        XCTAssertGreaterThan(text.count, 1000)
    }
}
#endif
