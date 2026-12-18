import Foundation
import ImageIO

enum CuaCapture {
    /// Window geometry can be in points. Coordinates belong to the actual encoded image.
    static func describe(_ base64: String, metadata: [String: Any]?) -> String? {
        guard let data = Data(base64Encoded: base64),
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int else { return nil }
        var hint = "Screenshot pixels: \(width)x\(height), origin top left."
        if let id = metadata?["capture_id"] as? String, !id.isEmpty {
            hint += " capture_id=\(id)"
        }
        return hint
    }
}
