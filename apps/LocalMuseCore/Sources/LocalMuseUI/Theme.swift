// KrewBot's visual vocabulary: palette, type, spacing, and the shared components every screen uses.
import LocalMuseCore
import SwiftUI

// MARK: - Tokens

public enum MuseTheme {
    // Palette: warm ivory and deep plum, with a coral-to-apricot glow for Muse herself.
    /// The accent's light and dark sRGB values; the asset catalog's AccentColor (system controls) matches them.
    public static let accentHex: (light: UInt, dark: UInt) = (0x7A3E62, 0xE7A6C8)
    public static let accent = adaptive(accentHex.light, accentHex.dark)       // plum: the signature accent
    public static let accentInk = adaptive(0xFFFFFF, 0x2A1622)    // text on the accent
    public static let coral = adaptive(0xE9775F, 0xF29A83)
    public static let apricot = adaptive(0xF5B562, 0xF6C27E)
    public static let sage = adaptive(0x4F8A6B, 0x8CC7A6)
    public static let canvas = adaptive(0xFBF8F3, 0x1C181E)       // page background
    public static let sidebar = adaptive(0xF4EEE7, 0x231E25)
    public static let surface = adaptive(0xFFFFFF, 0x2A242D)      // cards and bubbles
    public static let agentBubble = adaptive(0xF1EEEA, 0x2E2830)  // the Mac's reply bubbles (Muse's soft gray)
    public static let wash = adaptive(0xF3E6EC, 0x3B2C37)         // tinted fills: user bubble, chips
    public static let line = adaptive(0xEADFE3, 0x3A3239)         // hairlines
    public static let ink = adaptive(0x2A1F27, 0xF4ECF0)
    public static let danger = adaptive(0xC2410C, 0xFB923C)

    /// The glow behind Muse's face and the brand moments (first run, empty states).
    public static let glow = LinearGradient(colors: [coral, accent], startPoint: .topLeading, endPoint: .bottomTrailing)
    public static let softGlow = LinearGradient(colors: [apricot.opacity(0.35), coral.opacity(0.25), accent.opacity(0.25)],
                                                startPoint: .topLeading, endPoint: .bottomTrailing)

    // Shape and rhythm.
    public static let radiusSmall: CGFloat = 10
    public static let radius: CGFloat = 16
    public static let radiusLarge: CGFloat = 22
    public static let spacing: CGFloat = 16
    /// The readable column for chat and long pages on wide windows.
    public static let column: CGFloat = 720

    // Type: rounded for anything with a voice (titles, names), the system face for reading.
    public static let display = Font.system(.largeTitle, design: .rounded, weight: .bold)
    public static let title = Font.system(.title2, design: .rounded, weight: .bold)
    public static let headline = Font.system(.headline, design: .rounded, weight: .semibold)
    public static let label = Font.system(.subheadline, design: .rounded, weight: .medium)

    static func adaptive(_ light: UInt, _ dark: UInt) -> Color {
        func rgb(_ hex: UInt) -> (CGFloat, CGFloat, CGFloat) {
            (CGFloat((hex >> 16) & 255) / 255, CGFloat((hex >> 8) & 255) / 255, CGFloat(hex & 255) / 255)
        }
        #if os(macOS)
        return Color(nsColor: NSColor(name: nil) { appearance in
            let c = rgb(appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light)
            return NSColor(srgbRed: c.0, green: c.1, blue: c.2, alpha: 1)
        })
        #else
        return Color(uiColor: UIColor { traits in
            let c = rgb(traits.userInterfaceStyle == .dark ? dark : light)
            return UIColor(red: c.0, green: c.1, blue: c.2, alpha: 1)
        })
        #endif
    }
}

public extension View {
    /// The app-wide tint and page color.
    func museAppearance() -> some View {
        tint(MuseTheme.accent).background(MuseTheme.canvas.ignoresSafeArea())
            // Icons sit right next to their text (owner, 2026-12-02): the system's style keeps a wide column for
            // the icon, a gap in every pill and line.
            .labelStyle(MuseLabelStyle())
    }

    /// A raised surface: cards, the composer, grid tiles.
    func museCard(padding: CGFloat = MuseTheme.spacing, radius: CGFloat = MuseTheme.radius) -> some View {
        self.padding(padding)
            .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(MuseTheme.line))
            .shadow(color: MuseTheme.accent.opacity(0.06), radius: 10, y: 4)
    }

    /// A page whose content sits in a centered column on wide windows.
    func musePage(width: CGFloat = 800) -> some View {
        scrollContentBackground(.hidden)
            .frame(maxWidth: width).frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(MuseTheme.canvas)
    }

    /// Centers a single-purpose screen both ways, scrolling when it doesn't fit.
    func museCentered(width: CGFloat = 460) -> some View {
        GeometryReader { geo in
            ScrollView {
                self.frame(maxWidth: width)
                    .padding(24)
                    .frame(maxWidth: .infinity, minHeight: geo.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .background(MuseTheme.canvas)
    }
}

// MARK: - Muse

private struct MusePaletteKey: EnvironmentKey { static let defaultValue = MusePalette.coral }
private struct MuseOfflineKey: EnvironmentKey { static let defaultValue = false }
private struct MusePointerKey: EnvironmentKey { static let defaultValue: MusePointer? = nil }
private struct MuseNavigateKey: EnvironmentKey { static let defaultValue: ((Destination) -> Void)? = nil }
private struct MusePairAgainKey: EnvironmentKey { static let defaultValue: (() -> Void)? = nil }

public extension EnvironmentValues {
    /// Muse's glow, from the server's settings.
    var musePalette: MusePalette {
        get { self[MusePaletteKey.self] }
        set { self[MusePaletteKey.self] = newValue }
    }
    /// The app can't reach the server: Muse dozes.
    var museOffline: Bool {
        get { self[MuseOfflineKey.self] }
        set { self[MuseOfflineKey.self] = newValue }
    }
    /// Opens a destination from deep inside a screen (the needs-you tray's "Review").
    var museNavigate: ((Destination) -> Void)? {
        get { self[MuseNavigateKey.self] }
        set { self[MuseNavigateKey.self] = newValue }
    }
    /// Forgets the server on this device so it can be paired again (the app's unpair); nil where there's none.
    var musePairAgain: (() -> Void)? {
        get { self[MusePairAgainKey.self] }
        set { self[MusePairAgainKey.self] = newValue }
    }
    /// Where the pointer is in the window (Mac), for Muse's eyes to follow.
    var musePointer: MusePointer? {
        get { self[MusePointerKey.self] }
        set { self[MusePointerKey.self] = newValue }
    }
}

/// The pointer's position in the window's global coordinates, updated as it moves (Mac only).
@Observable public final class MusePointer {
    public var location: CGPoint?
    public init() {}
}

public extension View {
    /// Puts Muse's look in the environment: her palette, whether she's offline, and (Mac) a pointer tracker.
    func museIdentity(palette: MusePalette, offline: Bool, pointer: MusePointer) -> some View {
        self
            .environment(\.musePalette, palette)
            .environment(\.museOffline, offline)
            .environment(\.musePointer, pointer)
            #if os(macOS)
            .onContinuousHover(coordinateSpace: .global) { phase in
                switch phase {
                case .active(let p): pointer.location = p
                case .ended: pointer.location = nil
                }
            }
            #endif
    }
}

/// Muse's face: a glowing pebble with two eyes and a soft blush.
/// - Moods: idle; thinking (looks up, the glow turns); waiting (head tilt, brows up: something needs you);
///   oops (eyes squeeze, on an error); done (a brief happy squint); happy (a smile, in empty states).
///   Offline she dozes (closed eyes, desaturated), whatever the mood.
/// - Lively faces follow the pointer on the Mac and glance around now and then on the iPhone; still ones
///   (beside older replies) only blink.
/// Decorative: hidden from VoiceOver.
public struct MuseAvatar: View {
    public typealias Mood = MuseMood
    let size: CGFloat
    let mood: Mood
    let lively: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.musePalette) private var palette
    @Environment(\.museOffline) private var offline
    @Environment(\.musePointer) private var pointer
    @State private var frame: CGRect = .zero

    public init(size: CGFloat = 32, mood: Mood = .idle, lively: Bool = true) {
        self.size = size
        self.mood = mood
        self.lively = lively
    }

    public var body: some View {
        // Read here, not inside the timeline: on the Mac the eyes follow the pointer as it moves (the pointer is
        // observed), so no timer is needed for that.
        let pointerAt = pointer?.location
        TimelineView(MuseFaceSchedule(continuous: moving, seed: Double(size), glances: glances, paused: reduceMotion)) { context in
            face(t: reduceMotion ? 0 : context.date.timeIntervalSinceReferenceDate, pointerAt: pointerAt)
        }
        .frame(width: size, height: size)
        .background {
            if lively {
                GeometryReader { geo in
                    Color.clear
                        .onAppear { frame = geo.frame(in: .global) }
                        .onChange(of: geo.frame(in: .global)) { _, f in frame = f }
                }
            }
        }
        .accessibilityHidden(true)
    }

    /// Thinking moves all the time (the glow turns, the eyes drift up): drawn every frame while shown, and only
    /// while Muse works. Every other face, waiting included (it can wait for hours on an approval), is still
    /// between its blinks (and, on the iPhone, its glances), and is drawn only then: faces redrawn 8–30 times a
    /// second kept the Mac app at ~16% CPU doing nothing.
    private var moving: Bool { !offline && mood == .thinking }
    /// The iPhone's lively faces glance around now and then (gaze(t:)); the Mac's follow the pointer instead.
    private var glances: Bool {
        #if os(macOS)
        false
        #else
        lively && !offline
        #endif
    }

    private func face(t: Double, pointerAt: CGPoint?) -> some View {
        let dozing = offline
        let blinkPhase = (t + Double(size)).truncatingRemainder(dividingBy: MuseFaceSchedule.blinkEvery)
        let blinking = !dozing && blinkPhase < MuseFaceSchedule.blinkFor
        // Breathing only where the face moves anyway: a still face drawn only at its blinks would jump in size.
        let breathe = mood == .thinking && !dozing ? 1 + 0.03 * sin(t * 2) : 1
        let look = lively && !dozing ? gaze(t: t, pointerAt: pointerAt) : .zero
        // Waiting: the head held tilted (no wobble: a waiting face is drawn only at its blinks).
        let tilt: Double = mood == .waiting && !dozing ? -8 : 0
        // While thinking the glow turns slowly (one turn every 10 s). The angle stays within 0–360° and is never
        // animated: the mood spring below would otherwise sweep it across thousands of turns in a blink.
        let spin = mood == .thinking && !dozing ? (t * 36).truncatingRemainder(dividingBy: 360) : 0
        return MuseFaceDrawing(palette: palette, size: size, mood: mood, dozing: dozing, blinking: blinking,
                               look: look, tilt: tilt, breathe: breathe, spin: spin)
    }

    /// Where the eyes look: up while thinking; toward the pointer on the Mac; little random glances on the iPhone.
    private func gaze(t: Double, pointerAt: CGPoint?) -> CGSize {
        let reach = size * 0.07
        if mood == .thinking { return CGSize(width: reach * 0.7 * sin(t * 1.2), height: -size * 0.06) }
        #if os(macOS)
        if let p = pointerAt, frame != .zero {
            let dx = p.x - frame.midX, dy = p.y - frame.midY
            let distance = max(1, hypot(dx, dy))
            let pull = min(1, distance / 160)
            return CGSize(width: dx / distance * reach * pull, height: dy / distance * reach * pull * 0.8)
        }
        return .zero
        #else
        // Every ~2.6 s she glances somewhere (or back to center), easing between spots.
        let period = MuseFaceSchedule.glanceEvery
        let slot = floor(t / period)
        func spot(_ n: Double) -> CGSize {
            let r = sin(n * 12.9898 + Double(size)) * 43758.5453
            let k = r - floor(r)
            if k < 0.4 { return .zero }
            let angle = k * 2 * .pi * 7
            return CGSize(width: cos(angle) * reach, height: sin(angle) * reach * 0.7)
        }
        let from = spot(slot - 1), to = spot(slot)
        let progress = min(1, (t - slot * period) / MuseFaceSchedule.glanceFor)
        let ease = progress * progress * (3 - 2 * progress)
        let w = from.width + (to.width - from.width) * ease, h = from.height + (to.height - from.height) * ease
        return CGSize(width: w, height: h)
        #endif
    }
}

/// When a Muse face is drawn: every frame (30/s) while it moves; otherwise only when something changes on it,
/// at the start and end of each blink and through each glance (iPhone). Nothing in between.
struct MuseFaceSchedule: TimelineSchedule {
    static let blinkEvery = 4.2
    static let blinkFor = 0.14
    static let glanceEvery = 2.6
    static let glanceFor = 0.35
    static let frame = 1.0 / 30

    let continuous: Bool
    /// Offsets the blinks so faces of different sizes don't blink together (as face(t:) does).
    let seed: Double
    let glances: Bool
    let paused: Bool

    func entries(from start: Date, mode: TimelineScheduleMode) -> AnyIterator<Date> {
        if paused {
            var once = true
            return AnyIterator { defer { once = false }; return once ? start : nil }
        }
        if continuous {
            var next = start
            return AnyIterator { defer { next += Self.frame }; return next }
        }
        var t = start.timeIntervalSinceReferenceDate
        var first = true
        return AnyIterator {
            if first { first = false; return Date(timeIntervalSinceReferenceDate: t) }
            t = nextChange(after: t)
            return Date(timeIntervalSinceReferenceDate: t)
        }
    }

    /// The next moment the face looks different after `t`.
    func nextChange(after t: Double) -> Double {
        // Blinks: closed at (t + seed) ≡ 0 (mod blinkEvery), open again blinkFor later.
        let phase = (t + seed).truncatingRemainder(dividingBy: Self.blinkEvery)
        let p = phase < 0 ? phase + Self.blinkEvery : phase
        // A hair past each edge, so the frame drawn there is already on the new side of it.
        var next = (p < Self.blinkFor ? t + (Self.blinkFor - p) : t + (Self.blinkEvery - p)) + 0.002
        if glances {
            // Glances: frames through the easing at the start of each period, then nothing until the next.
            let g = t.truncatingRemainder(dividingBy: Self.glanceEvery)
            next = min(next, g < Self.glanceFor ? t + Self.frame : t + (Self.glanceEvery - g) + 0.002)
        }
        return max(next, t + 0.001)
    }
}

/// Kept for call sites that want the brand mark at the default chat size.
public struct MuseMark: View {
    var mood: MuseAvatar.Mood = .idle
    public init() {}
    init(mood: MuseAvatar.Mood) { self.mood = mood }
    public var body: some View { MuseAvatar(size: 30, mood: mood) }
}

// MARK: - Empty and loading states

struct MuseEmptyState: View {
    let title: String
    let symbol: String
    let detail: String
    var showsMuse = false
    @State private var appeared = false

    var body: some View {
        VStack(spacing: 18) {
            ZStack {
                Circle().fill(MuseTheme.softGlow).frame(width: 132, height: 132).blur(radius: 6)
                if showsMuse {
                    MuseAvatar(size: 76, mood: .happy)
                } else {
                    Image(systemName: symbol)
                        .font(.system(size: 40, weight: .regular))
                        .foregroundStyle(MuseTheme.glow)
                        .symbolRenderingMode(.hierarchical)
                        .frame(width: 92, height: 92)
                        .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 28, style: .continuous))
                        .shadow(color: MuseTheme.accent.opacity(0.12), radius: 12, y: 6)
                }
                Image(systemName: "sparkle").font(.system(size: 14)).foregroundStyle(MuseTheme.apricot).offset(x: 54, y: -44)
                Image(systemName: "sparkle").font(.system(size: 9)).foregroundStyle(MuseTheme.coral).offset(x: -56, y: 36)
            }
            .scaleEffect(appeared ? 1 : 0.9)
            .opacity(appeared ? 1 : 0)
            VStack(spacing: 6) {
                Text(title).font(MuseTheme.title).multilineTextAlignment(.center)
                Text(detail).font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center).frame(maxWidth: 360)
            }
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onAppear { withAnimation(.spring(response: 0.5, dampingFraction: 0.7)) { appeared = true } }
    }
}

/// Three dots bouncing in an assistant bubble while Muse thinks, before any text arrives.
struct MuseTypingIndicator: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: reduceMotion)) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            HStack(spacing: 5) {
                ForEach(0..<3, id: \.self) { i in
                    // About one wave every 1.4 s: calm, not frantic.
                    let wave = reduceMotion ? 0 : max(0, sin(t * 4.5 - Double(i) * 0.8))
                    Circle().fill(MuseTheme.accent.opacity(0.45 + 0.5 * wave))
                        .frame(width: 7, height: 7)
                        .offset(y: -3 * wave)
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 14)
            .background(MuseTheme.surface, in: BubbleShape(mine: false))
            .overlay(BubbleShape(mine: false).stroke(MuseTheme.line))
        }
        .accessibilityElement()
        .accessibilityLabel("Assistant is thinking")
    }
}

/// A speech bubble: rounded everywhere except a tighter corner on the speaker's side, near the bottom.
struct BubbleShape: Shape {
    let mine: Bool
    func path(in rect: CGRect) -> Path {
        let r: CGFloat = 18, tail: CGFloat = 6
        return Path(roundedRect: rect, cornerRadii: RectangleCornerRadii(
            topLeading: mine ? r : tail, bottomLeading: r, bottomTrailing: r, topTrailing: mine ? tail : r), style: .continuous)
    }
}

// MARK: - Markdown

/// A quote or code block with its own Copy button in the top corner: on the Mac while the pointer is over it, on
/// the iPhone always.
struct CopyableBlock<Content: View>: View {
    let text: String
    /// "quote" or "code", for the button's label.
    let kind: String
    @ViewBuilder let content: Content
    @State private var hovering = false
    /// Characters from which a block likely wraps taller than a small iPhone's screen.
    static var tallBlock: Int { 400 }

    var body: some View {
        content
            .padding(.trailing, 26)
            .overlay(alignment: .topTrailing) {
                CopyMessageButton(text: text, label: "Copy \(kind)")
                    #if os(iOS)
                    .padding(-11)
                    #else
                    .opacity(hovering ? 1 : 0)
                    #endif
                    .accessibilityIdentifier("markdown.copy")
            }
            #if os(iOS)
            // A long block wraps taller than the screen, and a reply shows its end first: Copy there too.
            .overlay(alignment: .bottomTrailing) {
                if text.count >= Self.tallBlock {
                    CopyMessageButton(text: text, label: "Copy \(kind)")
                        .padding(-11)
                        .accessibilityIdentifier("markdown.copy.bottom")
                }
            }
            #endif
            #if os(macOS)
            .onHover { hovering = $0 }
            #endif
    }
}

/// Renders the Markdown the assistant writes: headings, bullet and numbered lists, quotes, code blocks,
/// tables and rules as blocks, with inline emphasis, code and links from Foundation.
struct MuseMarkdown: View {
    let text: String
    /// While streaming: the last this-many characters fade in (the newest words are lightest).
    var fadeTail = 0
    /// While streaming: keeps the finished lines' parse, so each new piece of text parses only what follows them.
    var cache: MarkdownBlocksCache? = nil

    var body: some View {
        let blocks = cache?.blocks(text) ?? Self.blocks(text)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { i, block in
                // Equatable: a block that hasn't changed (all but the growing last one, while streaming) isn't drawn again.
                MarkdownBlockView(block: block, fade: i == blocks.count - 1 ? fadeTail : 0).equatable()
            }
        }
        .textSelection(.enabled)
        // The agent's links open only to websites and mail (audit #48).
        .environment(\.openURL, OpenURLAction { AgentLink.url($0) != nil ? .systemAction : .discarded })
    }

    enum Block: Equatable {
        case paragraph(String)
        case heading(Int, String)
        case bullet(Int, String)
        case numbered(String, String)
        case quote(String)
        case code(String)
        /// A GitHub-style table: the header cells, each column's alignment, then the body rows (each padded
        /// or cut to the header's width).
        case table([String], [HorizontalAlignment], [[String]])
        case rule
    }

    @ViewBuilder fileprivate func view(_ block: Block, fade: Int) -> some View {
        switch block {
        case .paragraph(let s):
            paragraphs(s.components(separatedBy: "\n\n"), fade: fade).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
        case .heading(let level, let s):
            inline(s, fade: fade).font(level <= 1 ? MuseTheme.title : level == 2 ? MuseTheme.headline : .callout.weight(.semibold))
                .padding(.top, 4)
        case .bullet(let indent, let s):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Circle().fill(MuseTheme.accent.opacity(0.7)).frame(width: 5, height: 5).alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1 }
                inline(s, fade: fade).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
            }
            .padding(.leading, CGFloat(indent) * 16)
        case .numbered(let n, let s):
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(n + ".").monospacedDigit().foregroundStyle(MuseTheme.accent).fontWeight(.semibold)
                inline(s, fade: fade).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
            }
        case .quote(let s):
            CopyableBlock(text: Self.plain(s), kind: "quote") {
                inline(s).lineSpacing(3).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, 12)
            .overlay(alignment: .leading) { Capsule().fill(MuseTheme.accent.opacity(0.4)).frame(width: 3) }
        case .code(let s):
            CopyableBlock(text: s, kind: "code") {
                #if os(iOS)
                // A phone is too narrow for most lines, and a sideways scroll shows no sign it's there: wrap, so
                // the whole block can be read before it's copied (the copy keeps the original lines).
                Text(s).font(.system(.callout, design: .monospaced)).fixedSize(horizontal: false, vertical: true)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                #else
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(s).font(.system(.callout, design: .monospaced)).fixedSize()
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                #endif
            }
            .background(MuseTheme.wash.opacity(0.55), in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
        case .table(let header, let alignments, let rows):
            // Measure the actual grid in the bubble, including the current font and padding.
            ViewThatFits(in: .horizontal) {
                table(header, alignments, rows)
                    .overlay(RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous).strokeBorder(MuseTheme.line))
                comparisonCards(header, rows)
            }
        case .rule:
            Divider().padding(.vertical, 4)
        }
    }

    /// Each card keeps the row identity beside its values. Long fields wrap below their labels.
    private func comparisonCards(_ header: [String], _ rows: [[String]]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if rows.isEmpty {
                // While the first row streams in, show just the column names.
                ForEach(header.indices, id: \.self) { c in
                    inline(Self.tableMarkdown(header[c])).font(.callout.weight(.semibold))
                }
            }
            ForEach(rows.indices, id: \.self) { r in
                let row = rows[r]
                VStack(alignment: .leading, spacing: 9) {
                    if let first = row.first, !first.isEmpty {
                        VStack(alignment: .leading, spacing: 3) {
                            if !header[0].isEmpty {
                                inline(Self.tableMarkdown(header[0])).font(.caption).foregroundStyle(.secondary)
                            }
                            inline(Self.tableMarkdown(first)).font(MuseTheme.headline)
                        }
                        if row.count > 1 { Divider() }
                    }
                    ForEach(row.indices, id: \.self) { c in
                        if c != 0 || row[c].isEmpty {
                            let label = inline(Self.tableMarkdown(header[c])).font(.subheadline).foregroundStyle(.secondary)
                            let value = inline(row[c].isEmpty ? "—" : Self.tableMarkdown(row[c])).font(.callout).monospacedDigit()
                            if header[c].isEmpty {
                                value
                            } else {
                                ViewThatFits(in: .horizontal) {
                                    HStack(alignment: .firstTextBaseline, spacing: 0) {
                                        label.fixedSize()
                                        Spacer(minLength: 12)
                                        value.fixedSize()
                                    }
                                    VStack(alignment: .leading, spacing: 3) {
                                        label
                                        value
                                    }
                                }
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(14)
                .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(MuseTheme.line))
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("comparison.row.\(r)")
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func table(_ header: [String], _ alignments: [HorizontalAlignment], _ rows: [[String]]) -> some View {
        Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
            GridRow {
                ForEach(header.indices, id: \.self) { c in
                    tableCell(header[c], alignments[c]).fontWeight(.semibold).gridColumnAlignment(alignments[c])
                }
            }
            Divider()
            ForEach(rows.indices, id: \.self) { r in
                GridRow {
                    ForEach(rows[r].indices, id: \.self) { c in tableCell(rows[r][c], alignments[c]) }
                }
                if r < rows.count - 1 { Divider().opacity(0.5) }
            }
        }
        // Its natural width: the dividers would otherwise stretch the grid, and its columns, to the bubble's width.
        .fixedSize()
        .padding(.vertical, 2)
    }

    /// Text renders Markdown images as inert alt text. Keep an explicit, user-opened
    /// HTTPS link for a standalone image cell without fetching third-party assets.
    static func tableMarkdown(_ s: String) -> String {
        guard s.hasPrefix("!["), s.hasSuffix(")") else { return s }
        let link = String(s.dropFirst())
        guard let parsed = try? AttributedString(markdown: link, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)),
              parsed.runs.count == 1, let url = parsed.runs.first?.link,
              url.scheme?.lowercased() == "https", url.host != nil else { return s }
        return link
    }

    private func tableCell(_ s: String, _ alignment: HorizontalAlignment) -> some View {
        inline(Self.tableMarkdown(s)).font(.callout).monospacedDigit().multilineTextAlignment(alignment == .trailing ? .trailing : alignment == .center ? .center : .leading).fixedSize()
            .padding(.horizontal, 10).padding(.vertical, 6)
    }

    private func inline(_ s: String, fade: Int = 0) -> Text {
        var a = Self.attributed(s)
        let n = min(fade, a.characters.count)
        if n > 0 {
            // Three steps of lightness over the tail: oldest of the new words darkest.
            let end = a.endIndex
            for step in 0..<3 {
                let from = a.characters.index(end, offsetBy: -(n * (3 - step) / 3))
                let to = step == 2 ? end : a.characters.index(end, offsetBy: -(n * (2 - step) / 3))
                guard from < to else { continue }
                a[from..<to].foregroundColor = Color.primary.opacity([0.75, 0.5, 0.25][step])
            }
        }
        return Text(a)
    }

    /// Paragraphs as one Text, so a selection runs across them; a short line between keeps the blocks' spacing.
    private func paragraphs(_ ps: [String], fade: Int) -> Text {
        ps.indices.dropFirst().reduce(inline(ps[0], fade: ps.count == 1 ? fade : 0)) { text, k in
            Text("\(text)\n\(Text("\n").font(.system(size: 5)))\(inline(ps[k], fade: k == ps.count - 1 ? fade : 0))")
        }
    }

    /// A quote as the user would paste it: the words without the Markdown marks, a link's address kept.
    static func plain(_ s: String) -> String {
        guard let a = try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) else { return s }
        let text = a.runs.map { run -> String in
            let words = String(a[run.range].characters)
            guard let url = run.link?.absoluteString, url != words, !url.hasPrefix("mailto:") else { return words }
            return "\(words) (\(url))"
        }.joined()
        return text.replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func blocks(_ text: String) -> [Block] {
        var parser = BlockParser()
        parser.take(text.components(separatedBy: "\n"))
        return parser.finished()
    }

    /// Inline Markdown (emphasis, code, links) of one block's text, parsed once: while a reply streams, every frame
    /// draws its blocks again, and only the growing one has new text.
    static func attributed(_ s: String) -> AttributedString {
        let key = s as NSString
        if let kept = inlineKept.object(forKey: key) { return kept.value }
        #if DEBUG
        inlineParses += 1
        #endif
        let a = (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
        inlineKept.setObject(KeptText(a), forKey: key)
        return a
    }
    final class KeptText { let value: AttributedString; init(_ value: AttributedString) { self.value = value } }
    nonisolated(unsafe) static let inlineKept: NSCache<NSString, KeptText> = { let c = NSCache<NSString, KeptText>(); c.countLimit = 2_000; return c }()
    #if DEBUG
    nonisolated(unsafe) static var inlineParses = 0
    #endif

    /// Splits text into blocks line by line (blocks(_:)); its state can be kept between lines, so a streaming reply
    /// resumes after its finished lines (MarkdownBlocksCache).
    struct BlockParser {
        var result: [Block] = []
        var paragraph: [String] = []
        var code: [String]?
        var inQuote = false

        // Paragraphs a blank line apart are one block, and so are a quote's lines, so each selects as a whole.
        private mutating func flush() {
            guard !paragraph.isEmpty else { return }
            let p = paragraph.joined(separator: "\n")
            if case .paragraph(let before) = result.last { result[result.count - 1] = .paragraph(before + "\n\n" + p) } else { result.append(.paragraph(p)) }
            paragraph = []
        }

        /// Takes `lines` in order. `before(i)` is told before line i is taken, with the state so far.
        mutating func take(_ lines: [String], before: ((Int, BlockParser) -> Void)? = nil) {
            var i = 0
            while i < lines.count {
                before?(i, self)
                let raw = lines[i]
                i += 1
                let line = raw.trimmingCharacters(in: .whitespaces)
                let quoteGoesOn = inQuote
                inQuote = false
                if line.hasPrefix("```") {
                    if let c = code { result.append(.code(c.joined(separator: "\n"))); code = nil } else { flush(); code = [] }
                    continue
                }
                if code != nil { code?.append(raw); continue }
                if line.isEmpty { flush(); continue }
                // A table: a row of cells, then a |---|:---:| line, then rows until a line without a pipe.
                if line.contains("|"), i < lines.count, let alignments = MuseMarkdown.tableAlignments(lines[i]) {
                    let header = MuseMarkdown.tableCells(line)
                    if header.count == alignments.count {
                        flush()
                        i += 1
                        var rows: [[String]] = []
                        while i < lines.count {
                            let next = lines[i].trimmingCharacters(in: .whitespaces)
                            guard !next.isEmpty, next.contains("|") else { break }
                            let cells = MuseMarkdown.tableCells(next)
                            rows.append(Array((cells + Array(repeating: "", count: header.count)).prefix(header.count)))
                            i += 1
                        }
                        result.append(.table(header, alignments, rows))
                        continue
                    }
                }
                let indent = (raw.prefix(while: { $0 == " " }).count) / 2
                if line.hasPrefix("#") {
                    flush()
                    let level = line.prefix(while: { $0 == "#" }).count
                    result.append(.heading(level, String(line.dropFirst(level)).trimmingCharacters(in: .whitespaces)))
                } else if line.hasPrefix("- ") || line.hasPrefix("* ") || line.hasPrefix("• ") {
                    flush()
                    result.append(.bullet(indent, String(line.dropFirst(2))))
                } else if let dot = line.firstIndex(where: { $0 == "." || $0 == ")" }), dot != line.startIndex,
                          line[..<dot].allSatisfy(\.isNumber), line[line.index(after: dot)...].hasPrefix(" ") {
                    flush()
                    result.append(.numbered(String(line[..<dot]), String(line[line.index(dot, offsetBy: 2)...])))
                } else if line.hasPrefix(">") {
                    flush()
                    let q = String(line.dropFirst()).trimmingCharacters(in: .whitespaces)
                    if quoteGoesOn, case .quote(let before) = result.last { result[result.count - 1] = .quote(before + "\n" + q) } else { result.append(.quote(q)) }
                    inQuote = true
                } else if line == "---" || line == "***" {
                    flush()
                    result.append(.rule)
                } else {
                    paragraph.append(line)
                }
            }
        }

        /// The blocks, with an unclosed code block and the last paragraph ended.
        func finished() -> [Block] {
            var p = self
            if let c = p.code { p.result.append(.code(c.joined(separator: "\n"))) }
            p.flush()
            return p.result
        }
    }

    /// A table row's cells: the outer pipes are optional, `\|` is a pipe inside a cell, and `<br>` (as some models
    /// write) is a line break in it.
    static func tableCells(_ line: String) -> [String] {
        var s = line.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("|") { s.removeFirst() }
        if s.hasSuffix("|") && !s.hasSuffix("\\|") { s.removeLast() }
        var cells: [String] = [], cell = "", escaped = false
        for ch in s {
            if escaped { cell.append(ch == "|" ? "|" : "\\\(ch)"); escaped = false }
            else if ch == "\\" { escaped = true }
            else if ch == "|" { cells.append(cell.trimmingCharacters(in: .whitespaces)); cell = "" }
            else { cell.append(ch) }
        }
        if escaped { cell.append("\\") }
        cells.append(cell.trimmingCharacters(in: .whitespaces))
        return cells.map { $0.replacingOccurrences(of: #"\s*<br\s*/?>\s*"#, with: "\n", options: [.regularExpression, .caseInsensitive]) }
    }

    /// The column alignments when `line` is a table's delimiter row (`|---|:--:|--:|`), otherwise nil.
    static func tableAlignments(_ line: String) -> [HorizontalAlignment]? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.contains("-"), trimmed.contains("|") || trimmed.hasPrefix(":") || trimmed.hasPrefix("-") else { return nil }
        var out: [HorizontalAlignment] = []
        for cell in tableCells(trimmed) {
            let left = cell.hasPrefix(":"), right = cell.hasSuffix(":")
            let dashes = cell.dropFirst(left ? 1 : 0).dropLast(right && cell.count > 1 ? 1 : 0)
            guard !dashes.isEmpty, dashes.allSatisfy({ $0 == "-" }) else { return nil }
            out.append(left && right ? .center : right ? .trailing : .leading)
        }
        return out
    }
}

// MARK: - Long system text, collapsed by default

/// Prompts, tool input and output, instructions: tucked behind a quiet control, and nicely formatted when
/// opened (labeled fields for flat JSON objects, pretty JSON for nested ones, Markdown for prose).
struct MuseDetails: View {
    let title: String
    let text: String
    var initiallyOpen = false
    @State private var open: Bool?

    var body: some View {
        let isOpen = open ?? initiallyOpen
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.snappy(duration: 0.25)) { open = !isOpen }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "chevron.right").font(.caption2.weight(.bold)).rotationEffect(.degrees(isOpen ? 90 : 0))
                    Text(title)
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(isOpen ? "Hide \(title)" : "Show \(title)")
            if isOpen {
                MuseFormattedText(text: text)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(MuseTheme.canvas, in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous).strokeBorder(MuseTheme.line))
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
    }
}

struct MuseFormattedText: View {
    let text: String

    var body: some View {
        switch Self.parse(text) {
        case .fields(let fields):
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 6) {
                ForEach(fields, id: \.0) { key, value in
                    GridRow {
                        Text(Self.humanize(key)).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                        Text(value).font(.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        case .json(let pretty):
            ScrollView([.horizontal, .vertical]) {
                Text(pretty).font(.system(.caption, design: .monospaced)).textSelection(.enabled).fixedSize()
            }
            .frame(maxHeight: 260)
        case .prose(let s):
            ScrollView { MuseMarkdown(text: s).font(.callout).frame(maxWidth: .infinity, alignment: .leading) }
                .frame(maxHeight: 320)
        }
    }

    enum Shape { case fields([(String, String)]), json(String), prose(String) }

    static func parse(_ text: String) -> Shape {
        guard let data = text.data(using: .utf8), let object = try? JSONSerialization.jsonObject(with: data) else {
            return .prose(text)
        }
        if let dict = object as? [String: Any], !dict.isEmpty,
           dict.values.allSatisfy({ $0 is String || $0 is NSNumber }) {
            return .fields(dict.keys.sorted().map { ($0, display(dict[$0]!)) })
        }
        guard let pretty = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys]),
              let s = String(data: pretty, encoding: .utf8) else { return .prose(text) }
        return .json(s)
    }

    /// A field's value as read: a JSON true or false is "Yes" or "No", not NSNumber's "1" ("Another account: 1",
    /// seen 2026-12-01).
    static func display(_ value: Any) -> String {
        if let n = value as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() { return n.boolValue ? "Yes" : "No" }
        return "\(value)"
    }

    static func humanize(_ key: String) -> String {
        var out = ""
        for c in key {
            if c == "_" || c == "-" { out.append(" ") } else if c.isUppercase, !out.isEmpty { out.append(" "); out.append(Character(c.lowercased())) } else { out.append(c) }
        }
        return out.prefix(1).uppercased() + out.dropFirst()
    }
}

// MARK: - Cards in the chat

/// The frame every chat card shares: a tinted icon tile, a title, the card's own content. Once done, a card
/// with a receipt folds to one quiet line ("✓ Connected Google as you@gmail.com ›") that opens it again.
struct MuseChatCard<Content: View>: View {
    let title: String
    let symbol: String
    /// Connection ids whose logos replace the symbol tile (a card for those services).
    var logos: [String] = []
    /// A tile drawn by the caller in place of the symbol (a logo the server keeps).
    var tile: AnyView?
    var tint: Color = MuseTheme.accent
    var done = false
    var receipt: String?
    var receiptSymbol = "checkmark.circle.fill"
    @ViewBuilder let content: Content
    @State private var expanded = false

    var body: some View {
        if done, let receipt, !expanded {
            Button { withAnimation(.snappy(duration: 0.3)) { expanded = true } } label: {
                HStack(spacing: 8) {
                    Image(systemName: receiptSymbol).foregroundStyle(receiptSymbol == "checkmark.circle.fill" ? MuseTheme.sage : .secondary)
                    Text(.init(receipt)).lineLimit(1).truncationMode(.tail)
                    Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(.tertiary)
                }
                .font(.callout)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 12).padding(.vertical, 7)
                .background(MuseTheme.wash.opacity(0.4), in: Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityHint("Shows the card")
            .transition(.opacity.combined(with: .scale(scale: 0.98, anchor: .leading)))
        } else {
            card.transition(.opacity)
        }
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                if !done, let tile {
                    tile.frame(width: 34, height: 34)
                } else if !done && !logos.isEmpty {
                    HStack(spacing: 4) { ForEach(logos, id: \.self) { ConnectionIcon(id: $0, size: 34) } }
                } else {
                    Image(systemName: done ? "checkmark" : symbol)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(done ? MuseTheme.sage : tint)
                        .frame(width: 34, height: 34)
                        .background((done ? MuseTheme.sage : tint).opacity(0.14), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .contentTransition(.symbolEffect(.replace))
                }
                Text(.init(title)).font(MuseTheme.headline).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                if done && receipt != nil {
                    Button { withAnimation(.snappy(duration: 0.3)) { expanded = false } } label: {
                        Image(systemName: "chevron.up").font(.caption.weight(.bold)).foregroundStyle(.tertiary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Fold")
                }
            }
            content
                .font(.callout)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .museCard()
        .accessibilityElement(children: .contain)
    }
}

/// A small, quiet line inside a card: a done state, an explanation.
struct MuseFootnote: View {
    let text: String
    var body: some View { Text(.init(text)).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
}

/// A sheet in the app's own look (the vault, connectors, mail): a header, the content (fields in a card), and
/// Cancel and the main action under them, in a centered column. Escape cancels; Return runs the action.
struct MuseSheet<Content: View>: View {
    let symbol: String
    let title: String
    let note: String
    var noteSymbol: String?
    var actionTitle: String?
    var canAct = true
    var busy = false
    var error: String?
    var minHeight: CGFloat = 420
    var action: () -> Void = {}
    @ViewBuilder let content: Content
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScrollView {
            VStack(spacing: 20) {
                VStack(spacing: 10) {
                    Image(systemName: symbol)
                        .font(.system(size: 22, weight: .semibold))
                        .foregroundStyle(MuseTheme.accent)
                        .frame(width: 52, height: 52)
                        .background(MuseTheme.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    Text(title).font(MuseTheme.title).multilineTextAlignment(.center)
                    Group {
                        if let noteSymbol { Label(note, systemImage: noteSymbol) } else { Text(note) }
                    }
                    .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                }
                content.textFieldStyle(MuseFieldStyle())
                if let error { Text(error).font(.callout).foregroundStyle(MuseTheme.danger).multilineTextAlignment(.center) }
                HStack(spacing: 12) {
                    Button("Cancel") { dismiss() }
                        .buttonStyle(MuseSecondaryButtonStyle())
                        .keyboardShortcut(.cancelAction)
                    Spacer()
                    if busy { ProgressView().controlSize(.small) }
                    if let actionTitle {
                        Button(actionTitle, action: action)
                            .buttonStyle(MusePrimaryButtonStyle())
                            .keyboardShortcut(.defaultAction)
                            .disabled(!canAct || busy)
                    }
                }
            }
            .frame(maxWidth: 420)
            .padding(24)
            .frame(maxWidth: .infinity)
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(MuseTheme.canvas)
        .museAppearance()
        #if os(macOS)
        .frame(minWidth: 440, idealWidth: 480, minHeight: minHeight)
        #endif
    }
}

// MARK: - Buttons, headers, pills

public struct MusePrimaryButtonStyle: ButtonStyle {
    public init() {}
    @Environment(\.isEnabled) private var enabled
    public func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.callout.weight(.semibold))
            .padding(.horizontal, 16).padding(.vertical, 9)
            .museMinTarget()
            .foregroundStyle(MuseTheme.accentInk)
            .background(MuseTheme.accent.opacity(enabled ? 1 : 0.35), in: Capsule())
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.snappy(duration: 0.15), value: configuration.isPressed)
            .contentShape(Capsule())
    }
}

public struct MuseSecondaryButtonStyle: ButtonStyle {
    let tint: Color
    /// `tint: MuseTheme.danger` for a destructive action that stands apart (Close browser).
    public init(tint: Color = MuseTheme.accent) { self.tint = tint }
    @Environment(\.isEnabled) private var enabled
    public func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.callout.weight(.medium))
            .padding(.horizontal, 14).padding(.vertical, 9)
            .museMinTarget()
            .foregroundStyle(tint.opacity(enabled ? 1 : 0.4))
            .background((tint == MuseTheme.accent ? MuseTheme.wash : tint.opacity(0.12)).opacity(configuration.isPressed ? 0.6 : 1), in: Capsule())
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.snappy(duration: 0.15), value: configuration.isPressed)
            .contentShape(Capsule())
    }
}

/// A text-only action, for Undo, Dismiss and the like.
public struct MuseQuietButtonStyle: ButtonStyle {
    public init() {}
    public func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.callout.weight(.medium))
            .foregroundStyle(MuseTheme.accent.opacity(configuration.isPressed ? 0.6 : 1))
            .padding(.vertical, 6)
            .museMinTarget()
            .contentShape(Rectangle())
    }
}

extension View {
    /// At least 44 pt tall on the iPhone, the smallest target a finger hits reliably.
    @ViewBuilder func museMinTarget() -> some View {
        #if os(iOS)
        frame(minHeight: 44)
        #else
        self
        #endif
    }

    /// An icon-only button's label: 44 × 44 pt to tap on the iPhone.
    @ViewBuilder func museIconTarget() -> some View {
        #if os(iOS)
        frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        #else
        self
        #endif
    }
}

struct MuseSectionHeader: View {
    let title: String
    let subtitle: String
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(MuseTheme.display)
            Text(subtitle).font(.callout).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 8).padding(.bottom, 4)
    }
}

struct MuseStatusPill: View {
    let title: String
    let symbol: String
    var tint: Color = MuseTheme.accent
    var body: some View {
        Label(title, systemImage: symbol).font(.caption.weight(.semibold))
            .padding(.horizontal, 9).padding(.vertical, 4)
            .foregroundStyle(tint).background(tint.opacity(0.12), in: Capsule())
    }
}

/// A row of filter chips (Library kinds). Icons and titles when they fit; titles only on narrow screens.
struct MuseChips<Value: Hashable>: View {
    let options: [(Value, String, String)]   // value, title, symbol
    @Binding var selection: Value
    var body: some View {
        ViewThatFits(in: .horizontal) {
            row(icons: true, padding: 12)
            row(icons: false, padding: 10)
            ScrollView(.horizontal, showsIndicators: false) { row(icons: false, padding: 10) }
        }
    }

    private func row(icons: Bool, padding: CGFloat) -> some View {
        HStack(spacing: 6) {
            ForEach(options, id: \.0) { value, title, symbol in
                let on = value == selection
                Button {
                    withAnimation(.snappy(duration: 0.2)) { selection = value }
                } label: {
                    Group {
                        if icons { Label(title, systemImage: symbol) } else { Text(title) }
                    }
                    .font(.subheadline.weight(.medium))
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.horizontal, padding).padding(.vertical, 7)
                    .foregroundStyle(on ? MuseTheme.accentInk : .primary)
                    .background(on ? AnyShapeStyle(MuseTheme.accent) : AnyShapeStyle(MuseTheme.surface), in: Capsule())
                    .overlay(Capsule().strokeBorder(on ? .clear : MuseTheme.line))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(title)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(.vertical, 2)
    }
}

/// The app's labels: the icon, a small gap, the text (MuseAppearance). A toolbar's icon-only buttons say so
/// themselves (`.labelStyle(.iconOnly)`).
struct MuseLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(alignment: .center, spacing: 6) {
            configuration.icon
            configuration.title
        }
    }
}

/// One block of MuseMarkdown. Equatable, so SwiftUI draws it again only when its text or fade changed.
struct MarkdownBlockView: View, Equatable {
    let block: MuseMarkdown.Block
    let fade: Int
    var body: some View { MuseMarkdown(text: "").view(block, fade: fade) }
}

/// A streaming reply's block split, kept between its frames: the state after its last finished line (one with
/// the next line complete too, which a table's look-ahead reads) is kept, and new text that starts with those
/// lines is parsed only from there. Gives exactly MuseMarkdown.blocks(_:) for any text.
final class MarkdownBlocksCache {
    /// The text up to the kept state: whole lines, each with its "\n".
    private var prefix = ""
    private var state = MuseMarkdown.BlockParser()
    private var last: (text: String, blocks: [MuseMarkdown.Block])?
    #if DEBUG
    /// Lines parsed so far (tests).
    private(set) var linesParsed = 0
    #endif

    func blocks(_ text: String) -> [MuseMarkdown.Block] {
        if let last, last.text == text { return last.blocks }
        var parser = MuseMarkdown.BlockParser()
        var base = ""
        if !prefix.isEmpty, text.utf8.starts(with: prefix.utf8) {
            parser = state
            base = prefix
        }
        let rest = String(decoding: text.utf8.dropFirst(base.utf8.count), as: UTF8.self)
        let lines = rest.components(separatedBy: "\n")
        #if DEBUG
        linesParsed += lines.count
        #endif
        // Lines 0...i must be whole (the last line may still grow): the state before line i is kept when i < count - 1.
        var keptAt = 0
        var kept: MuseMarkdown.BlockParser?
        parser.take(lines) { i, s in
            if i < lines.count - 1 { keptAt = i; kept = s }
        }
        if let kept, keptAt > 0 {
            prefix = base + lines[0..<keptAt].joined(separator: "\n") + "\n"
            state = kept
        } else if base.isEmpty {
            prefix = ""
            state = MuseMarkdown.BlockParser()
        }
        let blocks = parser.finished()
        last = (text, blocks)
        return blocks
    }
}
