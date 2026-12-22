// People thought a photo was seen when it wasn't: the server shows the model a PNG, JPEG, GIF or WebP up to 5 MB, and
// an iPhone's library photos are HEIC and often bigger. A HEIC/HEIF or a photo over 5 MB is made a JPEG under 5 MB
// (at most 4,000 pixels long), upright, with no location or camera data; one that fits is sent untouched.
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import LocalMuseCore

final class PhotoPrepTests: XCTestCase {
    /// A picture of `w`×`h`: noise (so it doesn't compress small) or flat colour, optionally with transparency; its
    /// top-left quarter red, to see where it ends up.
    private func image(_ w: Int, _ h: Int, noise: Bool, alpha: Bool = false) throws -> CGImage {
        let ctx = try XCTUnwrap(CGContext(
            data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: (alpha ? CGImageAlphaInfo.premultipliedLast : CGImageAlphaInfo.noneSkipLast).rawValue))
        let px = try XCTUnwrap(ctx.data).bindMemory(to: UInt8.self, capacity: w * h * 4)
        var seed: UInt32 = 12345
        for y in 0..<h {
            for x in 0..<w {
                let i = (y * w + x) * 4
                seed = seed &* 1_664_525 &+ 1_013_904_223
                let n = noise ? UInt8(truncatingIfNeeded: seed >> 24) : 128
                // Memory row 0 is the top of the picture.
                let red = x < w / 2 && y < h / 2
                let clear = alpha && x >= w / 2 && y >= h / 2
                px[i] = clear ? 0 : (red ? 255 : n)
                px[i + 1] = clear ? 0 : (red ? 0 : n)
                px[i + 2] = clear ? 0 : (red ? 0 : n)
                px[i + 3] = clear ? 0 : 255
            }
        }
        return try XCTUnwrap(ctx.makeImage())
    }

    private func encode(_ image: CGImage, as type: UTType, quality: Double = 0.95, orientation: Int? = nil, gps: Bool = false) throws -> Data {
        let out = NSMutableData()
        let dest = try XCTUnwrap(CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil))
        var props: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
        if let orientation { props[kCGImagePropertyOrientation] = orientation }
        if gps {
            props[kCGImagePropertyGPSDictionary] = [kCGImagePropertyGPSLatitude: 45.4642, kCGImagePropertyGPSLatitudeRef: "N",
                                                    kCGImagePropertyGPSLongitude: 9.19, kCGImagePropertyGPSLongitudeRef: "E"]
            props[kCGImagePropertyExifDictionary] = [kCGImagePropertyExifLensModel: "Test lens"]
            props[kCGImagePropertyTIFFDictionary] = [kCGImagePropertyTIFFModel: "Test camera"]
        }
        CGImageDestinationAddImage(dest, image, props as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(dest))
        return out as Data
    }

    private func props(_ data: Data) throws -> [CFString: Any] {
        let src = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        return try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any])
    }

    private func decoded(_ data: Data) throws -> CGImage {
        let src = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        return try XCTUnwrap(CGImageSourceCreateImageAtIndex(src, 0, nil))
    }

    /// The pixel at (x, y) from the top-left, as RGB.
    private func rgb(_ image: CGImage, _ x: Int, _ y: Int) throws -> [UInt8] {
        let ctx = try XCTUnwrap(CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8,
                                          bytesPerRow: image.width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        let px = try XCTUnwrap(ctx.data).bindMemory(to: UInt8.self, capacity: image.width * image.height * 4)
        let i = (y * image.width + x) * 4
        return [px[i], px[i + 1], px[i + 2]]
    }

    func testAScreenshotThatFitsIsSentUntouched() throws {
        let png = try encode(image(1200, 800, noise: false, alpha: true), as: .png)
        let out = PhotoPrep.prepared(data: png, name: "Screenshot.png", mime: "image/png")
        XCTAssertEqual(out, PhotoPrep.Photo(data: png, name: "Screenshot.png", mime: "image/png"))
        let pdf = Data("%PDF".utf8)
        XCTAssertEqual(PhotoPrep.prepared(data: pdf, name: "a.pdf", mime: "application/pdf").data, pdf)
    }

    func testHEICBecomesJPEGWithoutLocationOrCameraData() throws {
        let types = CGImageDestinationCopyTypeIdentifiers() as? [String] ?? []
        try XCTSkipUnless(types.contains(UTType.heic.identifier), "This Mac can't write HEIC.")
        let heic = try encode(image(1600, 1200, noise: false), as: .heic, gps: true)
        XCTAssertNotNil(try props(heic)[kCGImagePropertyGPSDictionary], "the original carries a location")
        let out = PhotoPrep.prepared(data: heic, name: "IMG_0042.HEIC", mime: "image/heic")
        XCTAssertEqual([out.name, out.mime], ["IMG_0042.jpg", "image/jpeg"])
        let p = try props(out.data)
        XCTAssertNil(p[kCGImagePropertyGPSDictionary])
        XCTAssertNil((p[kCGImagePropertyTIFFDictionary] as? [CFString: Any])?[kCGImagePropertyTIFFModel])
        XCTAssertNil((p[kCGImagePropertyExifDictionary] as? [CFString: Any])?[kCGImagePropertyExifLensModel])
        let img = try decoded(out.data)
        XCTAssertEqual([img.width, img.height], [1600, 1200], "not scaled: it fits")
        XCTAssertEqual(try rgb(img, 10, 10)[0], 255, accuracy: 30)
    }

    func testA48MPPhotoIsScaledUnder5MBAnd4000Pixels() throws {
        let big = try encode(image(8000, 6000, noise: true), as: .jpeg)
        XCTAssertGreaterThan(big.count, PhotoPrep.modelBytes)
        let out = PhotoPrep.prepared(data: big, name: "IMG_0043.jpg", mime: "image/jpeg")
        XCTAssertEqual(out.mime, "image/jpeg")
        XCTAssertLessThanOrEqual(out.data.count, PhotoPrep.modelBytes)
        let img = try decoded(out.data)
        XCTAssertLessThanOrEqual(max(img.width, img.height), PhotoPrep.maxSide)
        XCTAssertEqual(Double(img.width) / Double(img.height), 4.0 / 3.0, accuracy: 0.01)
    }

    func testARotatedPhotoIsTurnedTheRightWayUp() throws {
        // Stored landscape with "rotate 90° clockwise to view" (EXIF 6), as a phone held upright saves it.
        let rotated = try encode(image(6000, 4000, noise: true), as: .jpeg, orientation: 6)
        XCTAssertGreaterThan(rotated.count, PhotoPrep.modelBytes)
        let out = PhotoPrep.prepared(data: rotated, name: "Portrait.jpg", mime: "image/jpeg")
        let img = try decoded(out.data)
        XCTAssertGreaterThan(img.height, img.width, "upright: portrait")
        let o = try props(out.data)[kCGImagePropertyOrientation] as? Int
        XCTAssertTrue(o == nil || o == 1, "no orientation left to apply")
        // The stored top-left red corner is now top-right.
        XCTAssertGreaterThan(try rgb(img, img.width - 20, 20)[0], 200)
        XCTAssertLessThan(try rgb(img, img.width - 20, 20)[1], 60)
    }

    func testATransparentPNGOverTheLimitIsFlattenedOnWhite() throws {
        let png = try encode(image(4000, 3000, noise: true, alpha: true), as: .png)
        XCTAssertGreaterThan(png.count, PhotoPrep.modelBytes)
        let out = PhotoPrep.prepared(data: png, name: "Diagram.png", mime: "image/png")
        XCTAssertEqual([out.name, out.mime], ["Diagram.jpg", "image/jpeg"])
        XCTAssertLessThanOrEqual(out.data.count, PhotoPrep.modelBytes)
        let img = try decoded(out.data)
        // Its clear bottom-right quarter: white, not black.
        let corner = try rgb(img, img.width - 10, img.height - 10)
        XCTAssertTrue(corner.allSatisfy { $0 > 230 }, "\(corner)")
    }
}
