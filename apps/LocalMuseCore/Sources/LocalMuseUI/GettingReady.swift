import Foundation
import SwiftUI

/// What the first run shows while the assistant writes its first hello (decisions of 2026-11-14). That wait can be
/// long: OpenCode starts for the first time and a free model may be busy. Muse thinks in the middle, the apps and
/// services it works with circle around it, one lighting up at a time, and a line below changes every few seconds.
/// Reduce Motion keeps Muse and the lines, without the circling.
///
/// Drawn from one clock, so a test can render any moment of it.
public struct GettingReady: View {
    private let fixedTime: Double?
    /// The free models were chosen (the lines say so), not the person's own subscription or key.
    private let free: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var start = Date()

    public init(free: Bool) {
        self.free = free
        fixedTime = nil
    }

    /// One moment, `time` seconds in (tests, previews).
    public init(free: Bool, time: Double) {
        self.free = free
        fixedTime = time
    }

    public var body: some View {
        Group {
            if let fixedTime {
                frame(fixedTime, calm: false)
            } else {
                TimelineView(.animation(minimumInterval: 1.0 / 30)) { ctx in
                    frame(ctx.date.timeIntervalSince(start), calm: reduceMotion)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Getting your assistant ready")
    }

    // MARK: - The lines

    /// Said in turn, each for `lineSeconds`; the last stays. True of what's happening, said kindly.
    static func lines(free: Bool) -> [String] { [
        "Waking up your assistant…",
        free ? "Starting the free model…" : "Connecting to your AI…",
        "KrewBot is writing you a hello…",
        "Choosing the right words…",
        "Almost there…",
    ] }
    static let lineSeconds = 3.5
    /// After this long, a line that says why (free models are shared and can be slow).
    static let slowAfter = 25.0
    static func slowLine(free: Bool) -> String {
        free ? "Free models can be slow when many people use them. Still going…" : "This is taking a little longer. Still going…"
    }

    /// The line at `t` seconds.
    static func line(at t: Double, free: Bool) -> String {
        if t >= slowAfter { return slowLine(free: free) }
        let lines = lines(free: free)
        return lines[min(lines.count - 1, max(0, Int(t / lineSeconds)))]
    }

    // MARK: - One frame

    private func frame(_ t: Double, calm: Bool) -> some View {
        VStack(spacing: 18) {
            ZStack {
                Circle().fill(MuseTheme.softGlow).frame(width: 150, height: 150).blur(radius: 18)
                    .scaleEffect(calm ? 1 : 1 + 0.06 * sin(t * 1.6))
                if !calm {
                    ForEach(Self.icons.indices, id: \.self) { i in
                        let p = Self.place(i, of: Self.icons.count, at: t, radius: Self.radius)
                        Self.icons[i].view
                            .scaleEffect(p.scale)
                            .opacity(p.opacity)
                            .offset(p.offset)
                    }
                }
                MuseAvatar(size: 84, mood: .thinking, lively: false)
                    .scaleEffect(calm ? 1 : 1 + 0.03 * sin(t * 3.2))
            }
            .frame(width: Self.radius * 2 + 50, height: Self.radius * 2 + 50)
            Text(Self.line(at: t, free: free))
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 380, minHeight: 40, alignment: .top)
                .id(Self.line(at: t, free: free))
                .transition(.opacity)
                .animation(.easeInOut(duration: 0.4), value: Self.line(at: t, free: free))
        }
    }

    static let radius: CGFloat = 92

    /// Where icon `i` of `n` is at `t`: fading in one after another onto a slowly turning ring, each bobbing a
    /// little, and one at a time growing as if Muse were looking at it.
    static func place(_ i: Int, of n: Int, at t: Double, radius: CGFloat) -> (offset: CGSize, scale: CGFloat, opacity: Double) {
        let appear = min(1, max(0, (t - 0.12 * Double(i)) / 0.5))
        let angle = 2 * Double.pi * Double(i) / Double(n) - Double.pi / 2 + 0.35 * t
        let r = Double(radius) * (0.75 + 0.25 * appear) + 4 * sin(t * 2 + Double(i))
        // The one in the spotlight: each in turn, a beat of 0.9 s.
        let beat = t / 0.9
        let lit = Int(beat) % n == i ? sin(Double.pi * (beat - floor(beat))) : 0
        return (
            offset: CGSize(width: cos(angle) * r, height: sin(angle) * r),
            scale: CGFloat((0.6 + 0.4 * appear) * (1 + 0.28 * lit)),
            opacity: appear * (0.7 + 0.3 * lit)
        )
    }

    // MARK: - The icons

    struct Icon { let view: AnyView }

    static let icons: [Icon] = [
        logo("gmail"), logo("google_calendar"), symbol("globe", .blue), logo("apple_contacts"),
        symbol("doc.text.fill", .orange), logo("apple_reminders"), symbol("bubble.left.and.bubble.right.fill", .green), logo("google_drive"),
    ]

    private static let size: CGFloat = 34

    private static func logo(_ id: String) -> Icon {
        Icon(view: AnyView(ConnectionIcon(id: id, size: size).shadow(color: .black.opacity(0.12), radius: 4, y: 2)))
    }

    private static func symbol(_ name: String, _ tint: Color) -> Icon {
        Icon(view: AnyView(
            RoundedRectangle(cornerRadius: size * 0.23, style: .continuous)
                .fill(.white)
                .overlay(Image(systemName: name).font(.system(size: 16, weight: .semibold)).foregroundStyle(tint))
                .overlay(RoundedRectangle(cornerRadius: size * 0.23, style: .continuous).strokeBorder(.black.opacity(0.08)))
                .frame(width: size, height: size)
                .shadow(color: .black.opacity(0.12), radius: 4, y: 2)
        ))
    }
}
