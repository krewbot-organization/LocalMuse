import Foundation
import SwiftUI

/// The launch animation (decisions of 2026-11-14), on the Mac and the iPhone, once each time the app starts:
/// the apps and services the assistant works with fly in from the edges and settle into a ring, Muse appears in
/// the middle, the ring turns, then everything spirals into Muse, who bounces, and the splash fades into the app.
/// About two seconds; a click or tap skips it; Reduce Motion makes it a short fade.
///
/// Drawn from one clock (`time`), so a test can render any frame of it.
public struct LaunchSplash: View {
    /// The whole animation, in seconds.
    public static let duration = 2.2

    private let fixedTime: Double?
    private let onFinish: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var start = Date()

    /// Plays live and calls `onFinish` when it's over.
    public init(onFinish: @escaping () -> Void) {
        self.fixedTime = nil
        self.onFinish = onFinish
    }

    /// One frame, at `time` seconds (tests, previews).
    public init(time: Double) {
        self.fixedTime = time
        self.onFinish = {}
    }

    public var body: some View {
        Group {
            if let fixedTime {
                frame(fixedTime, calm: false)
            } else {
                TimelineView(.animation) { ctx in
                    frame(ctx.date.timeIntervalSince(start), calm: reduceMotion)
                }
                .task {
                    try? await Task.sleep(for: .seconds(reduceMotion ? 0.7 : Self.duration))
                    onFinish()
                }
            }
        }
        .accessibilityElement()
        .accessibilityLabel("KrewBot")
    }

    // MARK: - One frame

    private func frame(_ t: Double, calm: Bool) -> some View {
        GeometryReader { geo in
            let center = CGPoint(x: geo.size.width / 2, y: geo.size.height / 2)
            let radius = min(max(min(geo.size.width, geo.size.height) * 0.3, 110), 220)
            ZStack {
                MuseTheme.canvas
                MuseTheme.softGlow.opacity(calm ? 0.5 : 0.25 + 0.35 * Self.ramp(t, from: 0.3, to: 1.1))
                if !calm {
                    ForEach(Self.items.indices, id: \.self) { i in
                        let p = Self.place(i, of: Self.items.count, at: t, radius: radius)
                        Self.items[i].view
                            .scaleEffect(p.scale)
                            .rotationEffect(.radians(p.spin))
                            .opacity(p.opacity)
                            .position(x: center.x + p.offset.width, y: center.y + p.offset.height)
                    }
                }
                MuseAvatar(size: 96, mood: .happy, lively: false)
                    .shadow(color: MuseTheme.accent.opacity(0.35), radius: 24 * Self.ramp(t, from: 0.35, to: 0.9))
                    .scaleEffect(calm ? 1 : Self.avatarScale(t))
                    .opacity(calm ? 1 : Self.ramp(t, from: 0.3, to: 0.7))
                    .position(center)
            }
            .opacity(calm ? 1 - Self.ramp(t, from: 0.4, to: 0.7) : 1 - Self.ramp(t, from: 1.95, to: Self.duration))
        }
    }

    /// Where icon `i` of `n` is at time `t`: it flies in (staggered, a little overshoot) to the ring, the ring turns,
    /// then it spirals into the middle, shrinking and fading.
    static func place(_ i: Int, of n: Int, at t: Double, radius: CGFloat) -> (offset: CGSize, scale: CGFloat, opacity: Double, spin: Double) {
        let arrive = easeOutBack(ramp(t, from: 0.04 * Double(i), to: 0.04 * Double(i) + 0.55))
        let converge = easeIn(ramp(t, from: 1.2, to: 1.8))
        let angle = 2 * Double.pi * Double(i) / Double(n) - Double.pi / 2 + 0.45 * t + 2.2 * converge * converge
        let r = Double(radius) * (2.6 - 1.6 * arrive) * (1 - converge)
        return (
            offset: CGSize(width: cos(angle) * r, height: sin(angle) * r),
            scale: CGFloat((0.35 + 0.65 * arrive) * (1 - 0.75 * converge)),
            opacity: min(1, max(0, arrive * 1.4)) * (1 - converge),
            spin: (1 - arrive) * -0.8 + converge * 1.2
        )
    }

    /// Muse grows in with a little overshoot, then bounces as the icons reach it.
    static func avatarScale(_ t: Double) -> CGFloat {
        let grow = 0.55 + 0.45 * easeOutBack(ramp(t, from: 0.3, to: 0.85))
        let bounce = t > 1.7 && t < 2.05 ? 0.14 * sin(Double.pi * (t - 1.7) / 0.35) : 0
        return CGFloat(grow + bounce)
    }

    // MARK: - Easing

    /// 0 before `from`, 1 after `to`, straight in between.
    static func ramp(_ t: Double, from: Double, to: Double) -> Double {
        min(1, max(0, (t - from) / (to - from)))
    }

    static func easeIn(_ x: Double) -> Double { x * x * x }

    /// Overshoots a little past 1, then settles.
    static func easeOutBack(_ x: Double) -> Double {
        let c1 = 1.70158, c3 = c1 + 1
        return 1 + c3 * pow(x - 1, 3) + c1 * pow(x - 1, 2)
    }

    // MARK: - The icons

    /// What the assistant works with: the services' own logos (as on Connections) and a few symbols.
    struct Item {
        let view: AnyView
    }

    static let items: [Item] = [
        logo("gmail"), logo("google_calendar"), symbol("globe", .blue), logo("claude"),
        logo("apple_contacts"), logo("outlook"), symbol("bubble.left.and.bubble.right.fill", .green), logo("google_drive"),
        logo("apple_reminders"), logo("openai"), symbol("doc.text.fill", .orange), logo("apple_calendar"),
    ]

    private static func logo(_ id: String) -> Item {
        Item(view: AnyView(ConnectionIcon(id: id, size: 46).shadow(color: .black.opacity(0.12), radius: 6, y: 3)))
    }

    private static func symbol(_ name: String, _ tint: Color) -> Item {
        Item(view: AnyView(
            RoundedRectangle(cornerRadius: 46 * 0.23, style: .continuous)
                .fill(.white)
                .overlay(Image(systemName: name).font(.system(size: 22, weight: .semibold)).foregroundStyle(tint))
                .overlay(RoundedRectangle(cornerRadius: 46 * 0.23, style: .continuous).strokeBorder(.black.opacity(0.08)))
                .frame(width: 46, height: 46)
                .shadow(color: .black.opacity(0.12), radius: 6, y: 3)
        ))
    }
}

/// Once per launch of the app, not each time a window opens again.
@MainActor private var launchSplashShown = false

private struct LaunchSplashOverlay: ViewModifier {
    @State private var showing = !launchSplashShown && ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"] == nil

    func body(content: Content) -> some View {
        content.overlay {
            if showing {
                LaunchSplash(onFinish: finish)
                    .ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture(perform: finish)
                    .transition(.opacity)
            }
        }
    }

    private func finish() {
        launchSplashShown = true
        withAnimation(.easeOut(duration: 0.25)) { showing = false }
    }
}

public extension View {
    /// The launch animation over this view, once per launch (not in UI tests, which drive the app at once).
    func launchSplash() -> some View { modifier(LaunchSplashOverlay()) }
}
