import SwiftUI

/// The glows the assistant's face can have (settings.json `appearance.avatarColor`). The app's accent stays plum.
public struct MusePalette: Equatable, Sendable {
    public let id: String
    public let name: String
    let stops: [UInt]

    public static let all: [MusePalette] = [
        MusePalette(id: "coral", name: "Coral", stops: [0xE9775F, 0xF5B562, 0x7A3E62]),
        MusePalette(id: "ocean", name: "Ocean", stops: [0x3BA7C9, 0x8FD3E8, 0x2E4A9E]),
        MusePalette(id: "forest", name: "Forest", stops: [0x5FA36B, 0xC9DE7A, 0x245C46]),
        MusePalette(id: "sunset", name: "Sunset", stops: [0xF27D52, 0xF9C74F, 0xB5398C]),
        MusePalette(id: "lilac", name: "Lilac", stops: [0xB08AE0, 0xF1B5D8, 0x6B4FA8]),
        MusePalette(id: "mono", name: "Mono", stops: [0x9A9AA1, 0xE4E4E7, 0x4A4A52]),
    ]
    public static let coral = all[0]
    public static func named(_ id: String?) -> MusePalette { all.first { $0.id == id } ?? coral }

    var colors: [Color] { stops.map { Color(hex: $0) } }
    var glowColor: Color { Color(hex: stops[0]) }
}

extension Color {
    init(hex: UInt) {
        self.init(.sRGB, red: Double((hex >> 16) & 255) / 255, green: Double((hex >> 8) & 255) / 255, blue: Double(hex & 255) / 255)
    }
}

/// The same drawing for the animated app avatar and a single frame in WidgetKit.
struct MuseFaceDrawing: View {
    let palette: MusePalette
    let size: CGFloat
    let mood: MuseMood
    var dozing = false
    var blinking = false
    var look = CGSize.zero
    var tilt: Double = 0
    var breathe: Double = 1
    var spin: Double = 0

    private static let ink = Color(red: 0.16, green: 0.08, blue: 0.13)

    var body: some View {
        let eyeW = size * 0.11, eyeH = size * 0.2
        return ZStack {
            Circle()
                .fill(AngularGradient(colors: palette.colors + [palette.colors[0]], center: .center,
                                      angle: .degrees(30 + spin)))
                .transaction { $0.animation = nil }
            Circle().fill(RadialGradient(colors: [.white.opacity(0.45), .clear], center: UnitPoint(x: 0.3, y: 0.25),
                                         startRadius: 0, endRadius: size * 0.55))
            // Blush.
            HStack(spacing: size * 0.36) {
                ForEach(0..<2, id: \.self) { _ in
                    Ellipse().fill(Color(hex: 0xFF7A8A).opacity(0.28)).frame(width: size * 0.16, height: size * 0.09)
                }
            }
            .offset(y: size * 0.12)
            eyes(eyeW: eyeW, eyeH: eyeH, blinking: blinking, dozing: dozing)
                .offset(x: look.width, y: look.height - size * 0.04)
            if !dozing && (mood == .happy || mood == .done) {
                Circle().trim(from: 0.1, to: 0.4)
                    .stroke(Self.ink, style: StrokeStyle(lineWidth: max(1.2, size * 0.05), lineCap: .round))
                    .frame(width: size * 0.34, height: size * 0.34)
                    .offset(y: size * 0.02)
            }
            if !dozing && mood == .oops {
                Capsule().fill(Self.ink).frame(width: size * 0.14, height: max(1.2, size * 0.05)).offset(y: size * 0.2)
            }
        }
        .rotationEffect(.degrees(tilt))
        .scaleEffect(breathe)
        .saturation(dozing ? 0.25 : 1)
        .opacity(dozing ? 0.75 : 1)
        .shadow(color: palette.glowColor.opacity(dozing ? 0.1 : 0.35), radius: size * 0.12, y: size * 0.05)
        .animation(.spring(response: 0.35, dampingFraction: 0.7), value: mood)
        .animation(.easeInOut(duration: 0.6), value: dozing)
    }

    @ViewBuilder private func eyes(eyeW: CGFloat, eyeH: CGFloat, blinking: Bool, dozing: Bool) -> some View {
        let line = max(1.2, size * 0.05)
        HStack(spacing: size * 0.16) {
            ForEach(0..<2, id: \.self) { i in
                if dozing {
                    // Closed: a soft downward curve.
                    Circle().trim(from: 0.05, to: 0.45).stroke(Self.ink, style: StrokeStyle(lineWidth: line, lineCap: .round))
                        .frame(width: eyeW * 1.6, height: eyeW * 1.6)
                } else if mood == .done {
                    // A happy squint: upward arcs.
                    Circle().trim(from: 0.55, to: 0.95).stroke(Self.ink, style: StrokeStyle(lineWidth: line, lineCap: .round))
                        .frame(width: eyeW * 1.6, height: eyeW * 1.6).offset(y: eyeW * 0.4)
                } else if mood == .oops {
                    // Squeezed: > <
                    Image(systemName: i == 0 ? "chevron.right" : "chevron.left")
                        .font(.system(size: eyeH * 0.9, weight: .heavy)).foregroundStyle(Self.ink)
                } else {
                    Capsule().fill(Self.ink).frame(width: eyeW, height: blinking ? eyeH * 0.12 : eyeH)
                        .overlay(alignment: .top) {
                            if mood == .waiting {
                                // Brows up.
                                Capsule().fill(Self.ink).frame(width: eyeW * 1.3, height: line * 0.8)
                                    .rotationEffect(.degrees(i == 0 ? -12 : 12)).offset(y: -eyeH * 0.45)
                            }
                        }
                }
            }
        }
    }

}

public enum MuseMood: Equatable, Sendable { case idle, thinking, waiting, oops, done, happy }
