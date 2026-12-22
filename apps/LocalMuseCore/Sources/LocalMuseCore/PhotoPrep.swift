import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A photo the person adds, made one the model can be shown: the server passes a PNG, JPEG, GIF or WebP up to 5 MB to
/// the model as a picture, and anything else only as a saved file it hasn't seen. A HEIC/HEIF (an iPhone's photos), or
/// a photo over 5 MB, becomes a JPEG: turned the right way up, scaled down only as far as needed to stay under 5 MB
/// (at most 4,000 pixels on its long side), with no location or camera data. One that already fits is sent untouched,
/// so screenshots keep their sharpness.
public enum PhotoPrep {
    /// What the server shows the model as a picture (server/src/attachments/attachment-store.ts).
    public static let modelBytes = 5 * 1024 * 1024
    public static let maxSide = 4000
    static let shownAsIs: Set<String> = ["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp"]
    static let converted: Set<String> = ["image/heic", "image/heif", "image/heic-sequence", "image/heif-sequence"]

    public struct Photo: Equatable, Sendable {
        public let data: Data
        public let name: String
        public let mime: String
    }

    /// The photo to upload: `data` as it is, or a JPEG copy made as above. Anything that isn't a photo, or can't be
    /// read as one, stays as it is.
    public static func prepared(data: Data, name: String, mime: String) -> Photo {
        let type = mime.lowercased()
        let untouched = Photo(data: data, name: name, mime: mime)
        if shownAsIs.contains(type) && data.count <= modelBytes { return untouched }
        guard shownAsIs.contains(type) || converted.contains(type) else { return untouched }
        guard let jpeg = jpeg(from: data) else { return untouched }
        let base = (name as NSString).deletingPathExtension
        return Photo(data: jpeg, name: "\(base.isEmpty ? "Photo" : base).jpg", mime: "image/jpeg")
    }

    /// A JPEG copy under modelBytes, upright, its long side at most maxSide, without the original's metadata.
    static func jpeg(from data: Data) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? Int, let h = props[kCGImagePropertyPixelHeight] as? Int
        else { return nil }
        var side = min(max(w, h), maxSide)
        for _ in 0..<8 {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                // Turned the right way up (its orientation applied), and scaled so its long side is `side`.
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: side,
                kCGImageSourceShouldCacheImmediately: true,
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
                  let flat = onWhite(image),
                  let out = encode(flat)
            else { return nil }
            if out.count <= modelBytes { return out }
            side = Int(Double(side) * 0.8)
        }
        return nil
    }

    /// Transparency over white (a JPEG has none: it would turn black).
    private static func onWhite(_ image: CGImage) -> CGImage? {
        guard let ctx = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { return nil }
        ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: image.width, height: image.height))
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        return ctx.makeImage()
    }

    /// The pixels alone, as JPEG: no EXIF, GPS or camera data is written.
    private static func encode(_ image: CGImage) -> Data? {
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        return CGImageDestinationFinalize(dest) ? out as Data : nil
    }
}
