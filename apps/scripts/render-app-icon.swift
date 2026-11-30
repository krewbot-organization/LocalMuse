// Renders the app icon from Muse's face (apps/LocalMuseCore/Sources/LocalMuseUI/Theme.swift MuseAvatar,
// idle, Coral), the pebble filling the icon shape. Usage (from apps/):
//   swift scripts/render-app-icon.swift Shared/Assets.xcassets/AppIcon.appiconset
import SwiftUI
import AppKit

extension Color { init(hex: UInt) { self.init(.sRGB, red: Double((hex >> 16) & 255) / 255, green: Double((hex >> 8) & 255) / 255, blue: Double(hex & 255) / 255) } }
let coral: [Color] = [0xE9775F, 0xF5B562, 0x7A3E62].map { Color(hex: $0) }
let ink = Color(red: 0.16, green: 0.08, blue: 0.13)

/// The face's layers at `size`, filling `shape` (MuseAvatar's proportions, eyes and blush unchanged).
struct Face<S: Shape>: View {
    let size: CGFloat; let shape: S
    var body: some View {
        ZStack {
            // Blurred and clipped: the gradient's centre point, invisible at avatar size, shows at icon size.
            Rectangle().fill(AngularGradient(colors: coral + [coral[0]], center: .center, angle: .degrees(30)))
                .frame(width: size * 1.4, height: size * 1.4).blur(radius: size * 0.08)
                .frame(width: size, height: size).clipShape(shape)
            shape.fill(RadialGradient(colors: [.white.opacity(0.45), .clear], center: UnitPoint(x: 0.3, y: 0.25), startRadius: 0, endRadius: size * 0.55))
            HStack(spacing: size * 0.36) { ForEach(0..<2, id: \.self) { _ in Ellipse().fill(Color(hex: 0xFF7A8A).opacity(0.28)).frame(width: size * 0.16, height: size * 0.09) } }
                .offset(y: size * 0.12)
            HStack(spacing: size * 0.16) { ForEach(0..<2, id: \.self) { _ in Capsule().fill(ink).frame(width: size * 0.11, height: size * 0.2) } }
                .offset(y: -size * 0.04)
        }
        .frame(width: size, height: size)
        .compositingGroup()
    }
}

@MainActor func save<V: View>(_ v: V, _ px: CGFloat, _ path: String, opaque: Bool = false) {
    let r = ImageRenderer(content: v.frame(width: 1024, height: 1024)); r.scale = px / 1024
    var image = r.cgImage!
    if opaque {  // The App Store wants the iPhone icon without an alpha channel.
        let c = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
                          space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        c.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        image = c.makeImage()!
    }
    let rep = NSBitmapImageRep(cgImage: image)
    try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: path))
}

let out = CommandLine.arguments[1]
// Mac: Apple's icon grid, an 824 pt rounded square (continuous corners) inside 1024, with its soft shadow.
let mac = Face(size: 824, shape: RoundedRectangle(cornerRadius: 185.4, style: .continuous))
    .shadow(color: .black.opacity(0.3), radius: 10, y: 10)
    .frame(width: 1024, height: 1024)
MainActor.assumeIsolated {
    for px in [16, 32, 64, 128, 256, 512, 1024] { save(mac, CGFloat(px), "\(out)/mac-\(px).png") }
    // iPhone: full bleed, opaque (iOS rounds it).
    save(Face(size: 1024, shape: Rectangle()), 1024, "\(out)/icon-1024.png", opaque: true)
}
