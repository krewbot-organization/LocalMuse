import LocalMuseCore
import SwiftUI
#if os(iOS)
import UIKit
#else
import AppKit
#endif

// MARK: - The browser (design §14)

/// A live view of one browser: its screencast, and take-over (the user's clicks, scrolls and typing go
/// to the page while the agent waits) with hand-back. The bar under the page is always there, so taking
/// over or handing back never resizes the page.
struct BrowserView: View {
    let session: Session
    let browserId: String
    /// The pointer gesture in progress on the live view.
    @State private var gesture: PointerState?
    @State private var error: String?
    @State private var busy = false
    @State private var confirmClose = false
    /// The user's input, each sent at once and in order without waiting for the last reply (BrowserInputQueue).
    @State private var inputs: BrowserInputQueue?
    /// Mac: the page has the keyboard (after a click on it).
    @FocusState private var pageFocused: Bool
    #if os(macOS)
    /// Mac: where the pointer is on the page (in page pixels, with the scale), for the trackpad and wheel.
    @State private var hover: (at: CGPoint, scale: Double)?
    @State private var wheel: Any?
    #endif
    /// iPhone: the keyboard is up for the page (the newest tap landed on something that takes typing, and the
    /// user hasn't lowered it since).
    @State private var keyboard = PageKeyboardState()
    /// iPhone: the keyboard's top and the last tap, in the window, to keep the tapped spot above the keyboard.
    @State private var keyboardTop = CGFloat.infinity
    @State private var tapY: CGFloat = 0
    /// iPhone: text is selected on the page (the edit menu offers Copy), and the edit menu to show.
    @State private var selected = false
    @State private var menu: PageMenu?
    /// iPhone: the last tap, in the live view: another one there soon after is a double tap, and in a field a
    /// tap on the cursor (the edit menu offers Paste).
    @State private var lastTap: (at: CGPoint, time: Date)?
    /// iPhone: the live view zoomed in by a pinch (1 to 4, owner 2026-12-03), and moved by dragging while zoomed;
    /// only the picture: the page itself keeps its size. `pinchFrom`: the zoom and pan when the pinch started.
    @State private var zoom: CGFloat = 1
    @State private var pan: CGSize = .zero
    @State private var pinchFrom: (zoom: CGFloat, pan: CGSize)?

    private var browser: BrowserInfo? { session.browsers.first { $0.id == browserId } }

    var body: some View {
        if let b = browser {
            VStack(spacing: 0) {
                header(b)
                Divider()
                GeometryReader { g in
                    let frame = g.frame(in: .global)
                    // The page keeps its size under the iPhone keyboard: it moves up just enough to show the
                    // tapped spot, and the bar rides on the keyboard.
                    let over = max(0, frame.maxY - keyboardTop)
                    // 120: the bar's height (button and two lines); 60: room under the tapped spot for what's typed.
                    let lift = over > 0 ? min(over, max(0, tapY + 60 - (keyboardTop - 120))) : 0
                    VStack(spacing: 0) {
                        screen(b, lift: lift).offset(y: -lift).frame(maxWidth: .infinity, maxHeight: .infinity).clipped()
                        bar(b).offset(y: -over).zIndex(1)
                    }
                    .animation(.snappy, value: over)
                }
                #if os(iOS)
                .ignoresSafeArea(.keyboard)
                .background(PageKeyboard(up: keyboard.up, browserId: b.id, selected: selected, menu: menu, down: { if keyboard.up { keyboard.lowered() } }) { enqueue($0) })
                .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { n in
                    let end = n.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect ?? .null
                    keyboardTop = end.isNull || end.minY >= UIScreen.main.bounds.height ? .infinity : end.minY
                }
                .onChange(of: b.takenOver) { _, mine in if !mine { keyboard.lowered() } }
                #endif
            }
            .navigationTitle(b.title.isEmpty ? "Browser" : b.title)
            #if os(macOS)
            // The trackpad and the mouse wheel scroll the page under the pointer (a list inside it too).
            .onAppear {
                wheel = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { e in
                    guard let hover, browser?.takenOver == true, e.scrollingDeltaY != 0 else { return e }
                    let dy = -e.scrollingDeltaY * (e.hasPreciseScrollingDeltas ? hover.scale : 40)
                    enqueue(BrowserInput(id: browserId, kind: .scroll, x: hover.at.x, y: hover.at.y, deltaY: dy))
                    return nil
                }
            }
            .onDisappear { wheel.map(NSEvent.removeMonitor); wheel = nil }
            #endif
            // Watching lasts as long as this task: until the view goes or the connection changes. (A view
            // that goes and comes back at once, as a pushed one can, overlaps its watches; the session counts them.)
            .task(id: "\(browserId)-\(session.isConnected)") {
                guard session.isConnected else { return }
                do { try await session.watchBrowser(browserId) } catch {
                    self.error = error.localizedDescription
                    return
                }
                while !Task.isCancelled { try? await Task.sleep(for: .seconds(3600)) }
                await session.unwatchBrowser(browserId)
            }
        } else {
            ContentUnavailableView("Browser closed", systemImage: "globe")
        }
    }

    private func header(_ b: BrowserInfo) -> some View {
        HStack(spacing: 8) {
            Image(systemName: b.takenOver ? "hand.raised.fill" : "globe").foregroundStyle(b.takenOver ? .orange : .secondary)
                .accessibilityHidden(true)
            Text(b.url).font(.caption.monospaced()).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
            Spacer()
            if busy { ProgressView().controlSize(.small) }
            // Closing stands apart from taking over and handing back (the bar), and asks first.
            Button("Close", systemImage: "xmark") { confirmClose = true }
                .buttonStyle(MuseSecondaryButtonStyle(tint: MuseTheme.danger))
                .help("Close this browser")
                .accessibilityLabel("Close browser")
                .confirmationDialog("Close this browser?", isPresented: $confirmClose, titleVisibility: .visible) {
                    Button("Close browser", role: .destructive) { act { try await session.closeBrowser(b.id) } }
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text("The page closes for the assistant too. Anything not saved on it is lost.")
                }
        }
        .padding(8)
    }

    /// Take over, or the big Hand back while the user has it. Both states are laid out (one hidden), so the
    /// bar's height, and the page's size, never change.
    private func bar(_ b: BrowserInfo) -> some View {
        ZStack {
            if b.takenOver {
                barContent(mine: true, b)
                barContent(mine: false, b).hidden()
            } else {
                barContent(mine: true, b).hidden()
                barContent(mine: false, b)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 6)
        .frame(maxWidth: .infinity)
        .background(.bar)
        .overlay(alignment: .top) { Divider() }
    }

    /// The button with its caption beside it when there's room (the Mac), under it otherwise.
    private func barContent(mine: Bool, _ b: BrowserInfo) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) { barItems(mine: mine, b, wide: true) }
            VStack(spacing: 4) { barItems(mine: mine, b, wide: false) }
        }
        .font(.caption)
    }

    @ViewBuilder private func barItems(mine: Bool, _ b: BrowserInfo, wide: Bool) -> some View {
        let caption = error ?? (mine ? "You're in control. The assistant waits until you hand it back or send it a message."
                                     : "The assistant is using this browser. Take over to click and type.")
        Group {
            if mine {
                Button { act { try await session.handBackBrowser(b.id) } } label: {
                    Label("Hand back to KrewBot", systemImage: "arrow.uturn.backward").frame(maxWidth: wide ? nil : 420)
                }
                .buttonStyle(MusePrimaryButtonStyle())
                .accessibilityIdentifier("browser.handBack")
            } else {
                Button { act { try await session.takeOverBrowser(b.id) } } label: {
                    Label("Take over", systemImage: "hand.raised").frame(maxWidth: wide ? nil : 420)
                }
                .buttonStyle(MuseSecondaryButtonStyle())
                .accessibilityIdentifier("browser.takeOver")
            }
        }
        .fixedSize(horizontal: wide, vertical: false)
        Text(caption)
            .foregroundStyle(error == nil ? Color.secondary : MuseTheme.danger)
            .multilineTextAlignment(wide ? .leading : .center)
            .lineLimit(wide ? 1 : 2, reservesSpace: true)
            .fixedSize(horizontal: wide, vertical: false)
    }

    @ViewBuilder private func screen(_ b: BrowserInfo, lift: CGFloat) -> some View {
        if session.pausedBrowsers.contains(browserId) {
            // Nobody used it on a still page for 10 minutes: the stream stopped until a tap (design §14).
            Button { act { try await session.resumeBrowser(browserId) } } label: {
                ZStack {
                    if let frame = session.frameSlot(browserId).picture, let image = platformImage(frame) {
                        image.resizable()
                            .aspectRatio(CGFloat(frame.width) / CGFloat(max(frame.height, 1)), contentMode: .fit)
                            .opacity(0.5)
                    }
                    BrowserPausedLabel()
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("browser.resume")
        } else if let frame = session.frameSlot(browserId).picture, let image = platformImage(frame) {
            image
                .resizable()
                .aspectRatio(CGFloat(frame.width) / CGFloat(max(frame.height, 1)), contentMode: .fit)
                // The last picture, at once, until the live one comes (design §14).
                .opacity(frame.live ? 1 : 0.5)
                .overlay { if !frame.live { ProgressView() } }
                #if os(iOS)
                .scaleEffect(zoom)
                .offset(pan)
                #endif
                .overlay {
                    GeometryReader { g in
                        let scale = Double(frame.width) / Double(max(g.size.width, 1))
                        Color.clear
                            .contentShape(Rectangle())
                            #if os(iOS)
                            .gesture(pointer(b, scale: scale, size: g.size, top: g.frame(in: .global).minY + lift, origin: g.frame(in: .global).origin))
                            .simultaneousGesture(pinch(size: g.size))
                            #else
                            .gesture(pointer(b, scale: scale, top: g.frame(in: .global).minY + lift, origin: g.frame(in: .global).origin))
                            #endif
                            #if os(macOS)
                            // Typing goes straight to the page once it's been clicked.
                            .focusable()
                            .focused($pageFocused)
                            .focusEffectDisabled()
                            .onContinuousHover { phase in
                                if case .active(let p) = phase { hover = (CGPoint(x: p.x * scale, y: p.y * scale), scale) } else { hover = nil }
                            }
                            .onKeyPress(phases: [.down, .repeat]) { press in
                                guard b.takenOver else { return .ignored }
                                // ⌘A, ⌘C, ⌘X, ⌘V, as in a browser window. (The Edit menu's own commands never
                                // reach this view: its items stay off, and the keys come here.)
                                if press.modifiers == .command, let kind = Self.edits[press.key.character] {
                                    if kind == .paste { paste(b) } else { edit(b, kind) }
                                    return .handled
                                }
                                guard let input = Self.input(press, browserId: b.id) else { return .ignored }
                                enqueue(input)
                                return .handled
                            }
                            // Right-click, as in a browser window.
                            .contextMenu {
                                if b.takenOver {
                                    Button("Cut") { edit(b, .cut) }
                                    Button("Copy") { edit(b, .copy) }
                                    Button("Paste") { paste(b) }
                                    Divider()
                                    Button("Select All") { edit(b, .selectAll) }
                                }
                            }
                            #endif
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                // VoiceOver can't read a video of the page: say what it is and who's using it, and offer
                // scrolling while the user has it.
                .accessibilityElement()
                .accessibilityLabel("Live view of \(b.title.isEmpty ? b.url : b.title)")
                .accessibilityValue(b.takenOver ? "You're in control" : "The assistant is using it")
                .accessibilityHint(b.takenOver ? "Tap a field on the page, then type. Swipe up or down with three fingers to scroll the page." : "Take over to use it yourself.")
                .accessibilityAddTraits([.isImage, .updatesFrequently])
                .accessibilityIdentifier("browser.live")
                .accessibilityScrollAction { edge in
                    guard b.takenOver else { return }
                    let page = Double(frame.height) * 0.8
                    switch edge {
                    case .top: enqueue(BrowserInput(id: b.id, kind: .scroll, deltaY: -page))
                    case .bottom: enqueue(BrowserInput(id: b.id, kind: .scroll, deltaY: page))
                    default: break
                    }
                }
        } else {
            ProgressView("Loading the page…").frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    #if os(macOS)
    /// A mouse, as in a browser window: the button goes down where it's pressed, dragging selects text (or
    /// drags a slider), a double or triple click selects a word or a paragraph, and the button comes up where
    /// it's let go. The trackpad and wheel scroll (see `wheel`).
    private func pointer(_ b: BrowserInfo, scale: Double, top: CGFloat, origin: CGPoint) -> some SwiftUI.Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .local)
            .onChanged { v in
                guard b.takenOver else { return }
                let clicks = min(max(NSApp.currentEvent?.clickCount ?? 1, 1), 3)
                guard var g = gesture else {
                    gesture = PointerState(start: v.startLocation)
                    pageFocused = true
                    enqueue(BrowserInput(id: b.id, kind: .down, x: v.startLocation.x * scale, y: v.startLocation.y * scale, clicks: clicks))
                    return
                }
                if hypot(v.location.x - g.last.x, v.location.y - g.last.y) >= 2 {
                    g.last = v.location
                    gesture = g
                    enqueue(BrowserInput(id: b.id, kind: .move, x: v.location.x * scale, y: v.location.y * scale))
                }
            }
            .onEnded { v in
                defer { gesture = nil }
                guard b.takenOver, gesture != nil else { return }
                let clicks = min(max(NSApp.currentEvent?.clickCount ?? 1, 1), 3)
                enqueue(BrowserInput(id: b.id, kind: .up, x: v.location.x * scale, y: v.location.y * scale, clicks: clicks))
            }
    }

    static let edits: [Character: BrowserInput.Kind] = ["a": .selectAll, "c": .copy, "x": .cut, "v": .paste]

    /// Copy, Cut or Select All on the page, from a ⌘ shortcut or right-click.
    private func edit(_ b: BrowserInfo, _ kind: BrowserInput.Kind) {
        guard b.takenOver else { return }
        enqueue(BrowserInput(id: b.id, kind: kind))
    }

    /// The Mac's clipboard into the page, as a browser pastes (the page's own paste handler first).
    private func paste(_ b: BrowserInfo) {
        guard b.takenOver, let text = NSPasteboard.general.string(forType: .string) else { return }
        // The server takes up to 5,000 characters a call.
        var rest = Substring(text)
        while !rest.isEmpty {
            enqueue(BrowserInput(id: b.id, kind: .paste, text: String(rest.prefix(5000))))
            rest = rest.dropFirst(5000)
        }
    }
    #else
    /// One gesture for everything a mouse does on the page: a tap clicks; moving right away scrolls;
    /// holding still a moment presses the button and keeps it down until release (Press & Hold), and
    /// moving while held drags (slider captchas). `top` is where the page's top is in the window, unlifted.
    /// Like Safari: a long press on text selects the word (a press and hold anywhere else, so Press & Hold
    /// checks still work), holding and dragging selects, a double tap selects a word, and a tap on the cursor
    /// in a field shows Paste. `origin` is where the live view is in the window, for the edit menu.
    private func pointer(_ b: BrowserInfo, scale: Double, size: CGSize, top: CGFloat, origin: CGPoint) -> some SwiftUI.Gesture {
        // Where a point of the live view is on the page, through the zoom.
        func page(_ p: CGPoint) -> (x: Double, y: Double) {
            let c = CGPoint(x: size.width / 2, y: size.height / 2)
            return (((p.x - c.x - pan.width) / zoom + c.x) * scale, ((p.y - c.y - pan.height) / zoom + c.y) * scale)
        }
        return DragGesture(minimumDistance: 0, coordinateSpace: .local)
            .onChanged { v in
                if gesture == nil {
                    var started = PointerState(start: v.startLocation)
                    started.panFrom = pan
                    gesture = started
                    gesture = started
                    // Still pressed and not scrolling after a moment: the button goes down there.
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(300))
                        guard b.takenOver, let now = gesture, now.id == started.id, !now.scrolling, !now.held, !now.pinched else { return }
                        gesture?.held = true
                        let at = page(now.start)
                        enqueue(BrowserInput(id: b.id, kind: .down, x: at.x, y: at.y))
                    }
                }
                guard var g = gesture, !g.pinched else { return }
                let moved = hypot(v.location.x - g.start.x, v.location.y - g.start.y)
                if g.held {
                    // A drag: send moves, a few points apart.
                    if hypot(v.location.x - g.last.x, v.location.y - g.last.y) >= 4 {
                        g.last = v.location
                        let at = page(v.location)
                        enqueue(BrowserInput(id: b.id, kind: .move, x: at.x, y: at.y))
                    }
                } else if moved > 12 {
                    g.scrolling = true
                }
                // Zoomed in: a drag moves the picture (the page scrolls past its edge, when it's let go).
                if g.scrolling && zoom > 1 {
                    pan = clamped(CGSize(width: g.panFrom.width + v.translation.width, height: g.panFrom.height + v.translation.height), size: size)
                }
                gesture = g
            }
            .onEnded { v in
                defer { gesture = nil }
                guard b.takenOver, let g = gesture, !g.pinched else { return }
                let at = CGPoint(x: origin.x + v.location.x, y: origin.y + v.location.y)
                if g.held {
                    let dragged = g.last != g.start
                    let up = page(v.location), start = page(g.start)
                    enqueue(BrowserInput(id: b.id, kind: .up, x: up.x, y: up.y), menuAt: dragged ? at : nil)
                    // Held still: on text, the word there is selected.
                    if !dragged { enqueue(BrowserInput(id: b.id, kind: .word, x: start.x, y: start.y), menuAt: at) }
                } else if g.scrolling {
                    // Zoomed: only what went past the picture's edge scrolls the page.
                    let past = zoom > 1 ? g.panFrom.height + v.translation.height - pan.height : v.translation.height
                    if abs(past) > 1 { enqueue(BrowserInput(id: b.id, kind: .scroll, deltaY: -past / zoom * scale)) }
                } else {
                    // Where the tap is in the window, to lift the page above the keyboard if it comes up.
                    tapY = top + g.start.y
                    let near = lastTap.map { hypot($0.at.x - g.start.x, $0.at.y - g.start.y) < 24 } ?? false
                    let double = near && Date().timeIntervalSince(lastTap!.time) < 0.4
                    lastTap = double ? nil : (g.start, Date())
                    // A second tap: a double click (selects a word); in a field with the keyboard up, on the cursor.
                    let start = page(g.start)
                    enqueue(BrowserInput(id: b.id, kind: .click, x: start.x, y: start.y, clicks: double ? 2 : 1),
                            menuAt: double || (near && keyboard.up) ? at : nil)
                }
            }
    }

    /// Pinch to zoom the live view in (to 4×) around the fingers, and back out; at 1× it's as it was.
    private func pinch(size: CGSize) -> some SwiftUI.Gesture {
        MagnifyGesture()
            .onChanged { v in
                // Two fingers: whatever the first one started isn't a tap, press or scroll on the page.
                gesture?.pinched = true
                let from = pinchFrom ?? (zoom, pan)
                if pinchFrom == nil { pinchFrom = from }
                let z = min(max(from.zoom * v.magnification, 1), 4)
                // The spot under the fingers stays under them.
                let p = CGPoint(x: v.startLocation.x - size.width / 2, y: v.startLocation.y - size.height / 2)
                zoom = z
                pan = clamped(CGSize(width: p.x - (p.x - from.pan.width) * z / from.zoom,
                                     height: p.y - (p.y - from.pan.height) * z / from.zoom), size: size)
            }
            .onEnded { _ in
                pinchFrom = nil
                if zoom < 1.05 { withAnimation(.snappy) { zoom = 1; pan = .zero } }
            }
    }

    /// The picture never shows past its edges.
    private func clamped(_ offset: CGSize, size: CGSize) -> CGSize {
        let w = (zoom - 1) * size.width / 2, h = (zoom - 1) * size.height / 2
        return CGSize(width: min(max(offset.width, -w), w), height: min(max(offset.height, -h), h))
    }

    #endif

    /// Sends the user's input at once, in order, without waiting for the reply to the last (BrowserInputQueue).
    /// After a tap the iPhone keyboard follows the page: up on a field, down elsewhere (PageKeyboardState).
    private func enqueue(_ input: BrowserInput, menuAt: CGPoint? = nil) {
        let q = inputs ?? BrowserInputQueue { [session] input, sent in try await session.browserInput(input, sent: sent) }
        inputs = q
        // A click, or a press let go: its reply says whether the page now takes typing.
        let tap = input.kind == .click || input.kind == .up ? keyboard.tapped() : nil
        q.enqueue(input) { result in
            switch result {
            case .success(let r):
                if let typing = r.typing, let tap { keyboard.replied(tap: tap, typing: typing) }
                // What the page copied goes on this device's clipboard, as in a browser here.
                if let copied = r.copied { copyToClipboard(copied) }
                if let s = r.selected { selected = s }
                if let menuAt, r.selected == true || r.typing == true { menu = PageMenu(at: menuAt) }
                error = nil
            case .failure(let e): error = e.localizedDescription
            }
        }
    }

    private func act(_ work: @escaping () async throws -> Void) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await work() } catch { self.error = error.localizedDescription }
        }
    }

    #if os(macOS)
    /// A key pressed on the page: text as typed, named keys (with their modifiers) as keys. Other ⌘ shortcuts
    /// stay the app's (⌘A, ⌘C, ⌘X and ⌘V are the page's: see `edits`).
    static func input(_ press: KeyPress, browserId: String) -> BrowserInput? {
        // The Mac's ⌫ types U+007F, not KeyEquivalent.delete (U+0008).
        let named: String? = switch press.key {
        case _ where press.characters == "\u{7F}": "Backspace"
        case .return: "Enter"
        case .delete: "Backspace"
        case .deleteForward: "Delete"
        case .tab: "Tab"
        case .escape: "Escape"
        case .upArrow: "ArrowUp"
        case .downArrow: "ArrowDown"
        case .leftArrow: "ArrowLeft"
        case .rightArrow: "ArrowRight"
        case .home: "Home"
        case .end: "End"
        case .pageUp: "PageUp"
        case .pageDown: "PageDown"
        default: nil
        }
        let m = press.modifiers
        if let named {
            let mods = [(EventModifiers.control, "Control"), (.option, "Alt"), (.command, "Meta"), (.shift, "Shift")].filter { m.contains($0.0) }.map(\.1)
            return BrowserInput(id: browserId, kind: .key, key: (mods + [named]).joined(separator: "+"))
        }
        if m.contains(.command) { return nil }
        if m.contains(.control) { return press.characters.isEmpty ? nil : BrowserInput(id: browserId, kind: .key, key: "Control+\(press.key.character)") }
        // Other keys with no printable character (F-keys, control characters) aren't text.
        let printable = press.characters.unicodeScalars.allSatisfy { !CharacterSet.controlCharacters.contains($0) && !(0xF700...0xF8FF).contains($0.value) }
        return press.characters.isEmpty || !printable ? nil : BrowserInput(id: browserId, kind: .text, text: press.characters)
    }
    #endif
}

#if os(iOS)
/// The iPhone keyboard for the page: each key goes straight to it, with no text box in between. It also
/// shows the edit menu over the page (Cut, Copy, Paste, Select All), as Safari does over a page.
private struct PageKeyboard: UIViewRepresentable {
    /// A value, not a binding: SwiftUI updates the view only when what it's given changes.
    let up: Bool
    let browserId: String
    /// Text is selected on the page: the menu offers Copy (and Cut, in a field).
    let selected: Bool
    /// The edit menu to show, where (in the window).
    let menu: PageMenu?
    /// The keyboard went down (Done, or swiped away; also when lowered because `up` turned false).
    let down: () -> Void
    let send: (BrowserInput) -> Void

    func makeUIView(context: Context) -> Catcher { Catcher() }

    func updateUIView(_ v: Catcher, context: Context) {
        v.send = send
        v.browserId = browserId
        v.selected = selected
        v.resigned = down
        // After this update: becoming first responder mid-update is ignored.
        DispatchQueue.main.async {
            if up, !v.isFirstResponder { v.becomeFirstResponder() } else if !up, v.isFirstResponder { v.resignFirstResponder() }
            if let menu, menu.id != v.shown {
                v.shown = menu.id
                v.lastAt = v.convert(menu.at, from: nil)
                v.menu.presentEditMenu(with: UIEditMenuConfiguration(identifier: nil, sourcePoint: v.lastAt!))
            }
        }
    }

    final class Catcher: UIView, UIKeyInput, UIEditMenuInteractionDelegate {
        var send: (BrowserInput) -> Void = { _ in }
        var resigned: () -> Void = {}
        var browserId = ""
        var selected = false
        var shown: UUID?
        /// Where the menu was last shown (in this view).
        var lastAt: CGPoint?
        lazy var menu: UIEditMenuInteraction = {
            let m = UIEditMenuInteraction(delegate: self)
            addInteraction(m)
            return m
        }()
        override var canBecomeFirstResponder: Bool { true }
        /// A Done button over the keyboard: it lowers it (a new tap on a field brings it back).
        private lazy var doneBar: UIToolbar = {
            let bar = UIToolbar(frame: CGRect(x: 0, y: 0, width: 320, height: 44))
            let done = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in _ = self?.resignFirstResponder() })
            bar.items = [UIBarButtonItem(systemItem: .flexibleSpace), done]
            bar.sizeToFit()
            return bar
        }()
        override var inputAccessoryView: UIView? { doneBar }
        // The keyboard can't see the page's text: no autocorrect or automatic capitals on top of it.
        var autocorrectionType = UITextAutocorrectionType.no
        var autocapitalizationType = UITextAutocapitalizationType.none
        var spellCheckingType = UITextSpellCheckingType.no
        var smartQuotesType = UITextSmartQuotesType.no
        var smartDashesType = UITextSmartDashesType.no
        var smartInsertDeleteType = UITextSmartInsertDeleteType.no
        /// Always: Delete stays on (the page decides whether there's anything to delete).
        var hasText: Bool { true }
        func insertText(_ text: String) {
            send(text == "\n" ? BrowserInput(id: browserId, kind: .key, key: "Enter") : BrowserInput(id: browserId, kind: .text, text: text))
        }
        func deleteBackward() { send(BrowserInput(id: browserId, kind: .key, key: "Backspace")) }
        override func resignFirstResponder() -> Bool {
            let r = super.resignFirstResponder()
            resigned()
            return r
        }

        // The edit menu's actions. With the keyboard up (a field has focus) they're the system's own, so Paste
        // reads the clipboard without iOS asking "Allow Paste?"; on the page, Copy and Select All.
        override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
            switch action {
            case #selector(copy(_:)): selected
            case #selector(cut(_:)): selected && isFirstResponder
            case #selector(paste(_:)): isFirstResponder && UIPasteboard.general.hasStrings
            case #selector(selectAll(_:)): true
            default: false
            }
        }
        override func copy(_ sender: Any?) { send(BrowserInput(id: browserId, kind: .copy)) }
        override func cut(_ sender: Any?) { send(BrowserInput(id: browserId, kind: .cut)) }
        override func selectAll(_ sender: Any?) {
            send(BrowserInput(id: browserId, kind: .selectAll))
            // As in Safari, the menu comes back for what's now selected (Copy, Cut).
            guard let at = lastAt else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                self?.menu.presentEditMenu(with: UIEditMenuConfiguration(identifier: nil, sourcePoint: at))
            }
        }
        override func paste(_ sender: Any?) {
            // The server takes up to 5,000 characters a call.
            var rest = Substring(UIPasteboard.general.string ?? "")
            while !rest.isEmpty {
                send(BrowserInput(id: browserId, kind: .paste, text: String(rest.prefix(5000))))
                rest = rest.dropFirst(5000)
            }
        }

        func editMenuInteraction(_ i: UIEditMenuInteraction, menuFor configuration: UIEditMenuConfiguration, suggestedActions: [UIMenuElement]) -> UIMenu? {
            if isFirstResponder { return UIMenu(children: suggestedActions) }
            var actions: [UIMenuElement] = []
            if selected { actions.append(UIAction(title: "Copy") { [weak self] _ in self?.copy(nil) }) }
            actions.append(UIAction(title: "Select All") { [weak self] _ in self?.selectAll(nil) })
            return UIMenu(children: actions)
        }
    }
}
#endif

/// The agent needs the user in a browser (a captcha, a code, a choice): opens the live view with the user in
/// control, the same screen as the browser's row in the sidebar (a sheet only where there's no navigation,
/// e.g. Quick Ask). While the user has it, the card says so and offers Hand back.
struct BrowserCard: View {
    let session: Session
    let card: CardPart
    @Environment(\.museNavigate) private var navigate
    @State private var open = false
    @State private var saving = false

    var body: some View {
        if let info = card.browser {
            let live = session.browsers.first { $0.id == info.id }
            let mine = live?.takenOver == true
            MuseChatCard(title: mine ? "The browser is yours" : "I need you in the browser", symbol: mine ? "hand.raised" : "globe",
                         done: card.done == true, receipt: info.signup == nil ? "You handed the browser back" : nil) {
                Text(info.reason).foregroundStyle(.secondary)
                if info.botCheck == true, card.done != true, live != nil {
                    #if os(iOS)
                    Text("Tap Open browser to solve it.").font(.callout).foregroundStyle(.secondary)
                    #else
                    Text("Solve it in the Chrome window, or with Open browser.").font(.callout).foregroundStyle(.secondary)
                    #endif
                }
                if card.done == true, let site = info.signup {
                    Button("Add this login to the vault…", systemImage: "person.badge.key") { saving = true }
                        .buttonStyle(MuseSecondaryButtonStyle())
                        .disabled(!session.isConnected)
                        .sheet(isPresented: $saving) {
                            VaultEntryForm(session: session, request: VaultRequest(name: vaultName(site), kind: .login, site: site), messageId: nil) { _ in }
                        }
                } else if let live {
                    HStack {
                        Button("Open browser", systemImage: "globe") {
                            Task {
                                if !live.takenOver { try? await session.takeOverBrowser(live.id) }
                                if let navigate { navigate(.browser(live.id)) } else { open = true }
                            }
                        }
                        .buttonStyle(MusePrimaryButtonStyle())
                        if mine {
                            Button("Hand back", systemImage: "arrow.uturn.backward") { Task { try? await session.handBackBrowser(live.id) } }
                                .buttonStyle(MuseSecondaryButtonStyle())
                        }
                    }
                } else {
                    Text("That browser is closed.").font(.caption).foregroundStyle(.secondary)
                }
            }
            .sheet(isPresented: $open, onDismiss: { handBackIfTaken(info.id) }) {
                #if os(macOS)
                // A Mac sheet's toolbar is a stock push-button bar: the app's own footer instead.
                VStack(spacing: 0) {
                    BrowserView(session: session, browserId: info.id)
                    Divider()
                    HStack {
                        Spacer()
                        Button("Done") { open = false }.buttonStyle(MuseSecondaryButtonStyle())
                    }
                    .padding(12)
                }
                .museAppearance()
                .frame(minWidth: 700, minHeight: 520)
                #else
                NavigationStack {
                    BrowserView(session: session, browserId: info.id)
                        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { open = false } } }
                }
                #endif
            }
        }
    }
}

extension BrowserCard {
    /// Done on Quick Ask's sheet is "I'm finished": it gives the browser back, so the agent isn't left waiting.
    func handBackIfTaken(_ id: String) {
        guard session.browsers.first(where: { $0.id == id })?.takenOver == true else { return }
        Task { try? await session.handBackBrowser(id) }
    }
}

/// Before the assistant's first browser: start it from one of the user's Chrome profiles (logins,
/// history, extensions) or fresh. The server copies the profile; the user's own Chrome is untouched.
struct BrowserProfileCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    @State private var selected: String?
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        if let info = card.profile, info.pick == true {
            ProfilePickCard(session: session, messageId: messageId, card: card, info: info)
        } else if let info = card.profile {
            let use = info.use == true
            MuseChatCard(title: use ? "Which Chrome profile should I use?" : "Start my browser from your Chrome?",
                         symbol: "person.crop.rectangle.stack.fill", done: card.done == true,
                         receipt: use ? "Using your Chrome profile “\(info.chosen ?? "")”"
                             : info.chosen == "fresh" ? "Started the browser fresh" : "Imported your Chrome profile “\(info.chosen ?? "")”") {
                if card.done == true {
                    Label(use ? "Using “\(info.chosen ?? "")”" : info.chosen == "fresh" ? "Started fresh" : "Imported “\(info.chosen ?? "")”",
                          systemImage: "checkmark.circle")
                        .foregroundStyle(MuseTheme.sage)
                } else {
                    Text(use
                         ? "Several profiles are open in your Chrome. I'll work in windows of my own in the one you pick, signed in where you are. Your tabs aren't touched."
                         : "Sites trust a browser with a history, and you'd already be logged in. I get a copy of the profile: its logins, history and extensions. Your own Chrome isn't changed.")
                        .foregroundStyle(.secondary)
                    Picker("Chrome profile", selection: Binding(get: { selected ?? info.profiles.first?.dir ?? "" }, set: { selected = $0 })) {
                        ForEach(info.profiles) { p in
                            Text(p.email.map { "\(p.name) — \($0)" } ?? p.name).tag(p.dir)
                        }
                    }
                    #if os(macOS)
                    .pickerStyle(.radioGroup)
                    #else
                    .pickerStyle(.menu)
                    #endif
                    .disabled(busy)
                    HStack {
                        Button(use ? "Use this profile" : "Import profile") { choose(selected ?? info.profiles.first?.dir) }
                            .buttonStyle(MusePrimaryButtonStyle())
                            .disabled(busy || !session.isConnected || info.profiles.isEmpty)
                        if !use {
                            Button("Start fresh") { choose(nil) }
                                .buttonStyle(MuseSecondaryButtonStyle())
                                .disabled(busy || !session.isConnected)
                        }
                        if busy { ProgressView().controlSize(.small) }
                    }
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
        }
    }

    private func choose(_ dir: String?) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await session.chooseBrowserProfile(dir, answering: messageId) } catch { self.error = error.localizedDescription }
        }
    }
}

/// The user's own Chrome with several profiles (decisions of 2026-11-15): tick the ones KrewBot may use.
/// Each site then opens in the ticked one signed in to it, which means reading which sites each has cookies
/// for: the card says so, and ticking is the yes. "Just one profile" declines (nothing read).
struct ProfilePickCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    let info: BrowserProfileInfo
    @State private var ticked: Set<String> = []
    @State private var busy = false
    @State private var error: String?

    private var receipt: String {
        info.chosen == "none" ? "Working in one Chrome profile" : "Using your Chrome profiles \(info.chosen ?? "")"
    }

    var body: some View {
        MuseChatCard(title: "Which Chrome profiles may I use?", symbol: "person.crop.rectangle.stack.fill",
                     done: card.done == true, receipt: receipt) {
            if card.done == true {
                Label(receipt, systemImage: "checkmark.circle").foregroundStyle(MuseTheme.sage)
            } else {
                Text("You have several Chrome profiles. I can open each site in the one that's signed in to it. To know which, I'd look at which sites each ticked profile has cookies for: only site names and times, never their contents, and only on this Mac. Tick the profiles that are yours.")
                    .foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(info.profiles) { p in
                        Toggle(isOn: Binding(get: { ticked.contains(p.dir) },
                                             set: { on in if on { ticked.insert(p.dir) } else { ticked.remove(p.dir) } })) {
                            Text(p.email.map { "\(p.name) — \($0)" } ?? p.name)
                        }
                        #if os(macOS)
                        .toggleStyle(.checkbox)
                        #endif
                    }
                }
                .disabled(busy)
                HStack {
                    Button("Use ticked profiles") { pick(info.profiles.map(\.dir).filter(ticked.contains)) }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .disabled(busy || !session.isConnected || ticked.isEmpty)
                    Button("Just one profile") { pick([]) }
                        .buttonStyle(MuseSecondaryButtonStyle())
                        .disabled(busy || !session.isConnected)
                    if busy { ProgressView().controlSize(.small) }
                }
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
    }

    private func pick(_ dirs: [String]) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await session.pickBrowserProfiles(dirs, answering: messageId) } catch { self.error = error.localizedDescription }
        }
    }
}

/// The first time a task needs a browser and the user's Chrome isn't set up (design §14, decisions of
/// 2026-11-14): everything it still needs in one list, each with why. Open Mac Settings walks through it
/// (the server opens each in turn and the list shrinks as they're granted); the task carries on by itself.
/// Don't approve switches to KrewBot's own browser. On the iPhone: finish on the Mac.
struct ChromeSetupCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    let info: ChromeAccessInfo
    @State private var busy = false
    @State private var started = false
    @State private var checked = false
    @State private var error: String?

    private static let items: [(key: String, title: String, why: String)] = [
        ("debugging", "Chrome's remote debugging switch", "Chrome lets no app use it until this is on. Chrome opens the page: turn on “Allow remote debugging for this browser instance”. macOS may first ask whether KrewBot may control Chrome: click OK."),
        ("accessibility", "Accessibility for KrewBot", "Chrome asks “Allow remote debugging?” each time KrewBot starts; this lets KrewBot click Allow itself. Turn KrewBot on in the list."),
    ]

    var body: some View {
        MuseChatCard(title: "Use your Chrome", symbol: "globe.badge.chevron.backward", done: card.done == true, receipt: receipt) {
            if card.done == true {
                Label(receipt, systemImage: info.outcome == "dismissed" ? "xmark.circle" : "checkmark.circle")
                    .foregroundStyle(info.outcome == "dismissed" ? .secondary : MuseTheme.sage)
            } else {
                Text("This needs a browser. I'll use your Chrome, which sites trust and where you're already signed in. It needs:")
                    .foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Self.items, id: \.key) { item in
                        let missing = (info.missing ?? []).contains(item.key)
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Image(systemName: missing ? "circle" : "checkmark.circle.fill")
                                .foregroundStyle(missing ? Color.secondary : MuseTheme.sage)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.title).fontWeight(.medium)
                                if missing { Text(item.why).font(.callout).foregroundStyle(.secondary) }
                            }
                        }
                    }
                }
                #if os(iOS)
                Text("This is done on your Mac: this card is there too.").font(.callout).foregroundStyle(.secondary)
                HStack {
                    RemindOnMacButton(session: session, messageId: messageId, error: $error)
                    Button("Use KrewBot's own browser") { act("use-own") }.buttonStyle(MuseSecondaryButtonStyle())
                    if busy { ProgressView().controlSize(.small) }
                }
                .disabled(busy || !session.isConnected)
                #else
                if started {
                    Text("Settings open one at a time. I'll carry on by myself once it's all on.").font(.callout).foregroundStyle(.secondary)
                }
                if checked && !busy, !stillMissing.isEmpty {
                    Text("Still missing: \(stillMissing). It's explained above.").font(.callout).foregroundStyle(.secondary)
                }
                HStack {
                    Button(started ? "Open Mac Settings again" : "Open Mac Settings") { act("open-settings") }
                        .buttonStyle(MusePrimaryButtonStyle())
                    Button("Check again") { act("retry") }.buttonStyle(MuseSecondaryButtonStyle())
                    Button("Don't approve") { act("use-own") }.buttonStyle(MuseSecondaryButtonStyle())
                    if busy { ProgressView().controlSize(.small) }
                }
                .disabled(busy || !session.isConnected)
                #endif
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
        }
    }

    private var receipt: String {
        switch info.outcome {
        case "ready": "Your Chrome is set up"
        case "use-own": "Using KrewBot's own browser"
        case "dismissed": "Not needed any more"
        default: "Chrome access fixed"
        }
    }

    private var stillMissing: String {
        Self.items.filter { (info.missing ?? []).contains($0.key) }.map(\.title).joined(separator: " and ")
    }

    private func act(_ action: String) {
        busy = true
        error = nil
        if action == "open-settings" { started = true }
        if action == "retry" { checked = true }
        Task {
            defer { busy = false }
            do { try await session.browserAccess(action, answering: messageId) } catch { self.error = error.localizedDescription }
        }
    }
}

/// The user's own Chrome can't be used right now: why, and the way out (turn its switch on, try again,
/// or use KrewBot's own browser).
struct BrowserAccessCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        if let info = card.chrome, info.problem == "setup" {
            ChromeSetupCard(session: session, messageId: messageId, card: card, info: info)
        } else if let info = card.chrome {
            MuseChatCard(title: title(info.problem), symbol: "globe.badge.chevron.backward", done: card.done == true,
                         receipt: info.outcome == "use-own" ? "Switched to KrewBot's own browser" : "Chrome access fixed") {
                if card.done == true {
                    Label(info.outcome == "use-own" ? "Using KrewBot's own browser" : "Trying your Chrome again", systemImage: "checkmark.circle")
                        .foregroundStyle(MuseTheme.sage)
                } else {
                    Text(explanation(info.problem)).foregroundStyle(.secondary)
                    #if os(iOS)
                    // Everything but KrewBot's own browser happens at the Mac: no buttons that act there unseen.
                    if info.problem != "not-installed" {
                        Text("This is done on your Mac.").font(.callout).foregroundStyle(.secondary)
                    }
                    HStack {
                        if info.problem != "not-installed" {
                            RemindOnMacButton(session: session, messageId: messageId, error: $error)
                        }
                        Button("Use KrewBot's own browser") { act("use-own") }.buttonStyle(MuseSecondaryButtonStyle())
                        if busy { ProgressView().controlSize(.small) }
                    }
                    .disabled(busy || !session.isConnected)
                    #else
                    HStack {
                        if info.problem == "debugging-off" {
                            Button("Open Chrome setting") { act("open-settings") }.buttonStyle(MusePrimaryButtonStyle())
                        }
                        if info.problem == "blocked-by-macos" {
                            if session.thisDeviceIsHost, let mac = session.macHost {
                                FullDiskAccessButton(mac: mac)
                            } else {
                                // The browser runs on another Mac. Keep the action on that host.
                                Button("Open System Settings") { act("open-settings") }.buttonStyle(MusePrimaryButtonStyle())
                            }
                        }
                        if info.problem != "not-installed" {
                            let afterSetting = info.problem == "debugging-off" || info.problem == "blocked-by-macos"
                            Button(afterSetting ? "Done, try again" : "Try again") { act("retry") }
                                .buttonStyle(afterSetting ? MuseSecondaryButtonStyle() : MuseSecondaryButtonStyle(tint: MuseTheme.accent))
                        }
                        Button("Use KrewBot's own browser") { act("use-own") }.buttonStyle(MuseSecondaryButtonStyle())
                        if busy { ProgressView().controlSize(.small) }
                    }
                    .disabled(busy || !session.isConnected)
                    #endif
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
        }
    }

    private func title(_ problem: String) -> String {
        switch problem {
        case "debugging-off": "Turn on Chrome access"
        case "blocked-by-macos": "Let KrewBot reach Chrome"
        case "not-allowed": "Chrome didn't allow KrewBot"
        case "profile-closed": "Your Chrome profile isn't open"
        case "not-installed": "Google Chrome isn't installed"
        default: "I can't use your Chrome"
        }
    }

    private func explanation(_ problem: String) -> String {
        switch problem {
        case "debugging-off":
            "To browse as you, KrewBot uses your own Chrome. Turn on “Allow remote debugging for this browser instance” on Chrome's chrome://inspect page, then try again. macOS may first ask whether KrewBot may control Chrome: click OK."
        case "blocked-by-macos":
            "Chrome's remote debugging is on, but macOS won't let KrewBot read Chrome's folder, which says how to connect. In System Settings → Privacy & Security → Full Disk Access, turn on KrewBot, then try again."
        case "not-allowed":
            "Chrome asked “Allow remote debugging?” and it wasn't allowed. Try again and click Allow in Chrome on your Mac, or use KrewBot's own browser (it has its own logins)."
        case "profile-closed":
            "The Chrome profile I work in isn't open. Open that profile in Chrome on your Mac and try again, or use KrewBot's own browser."
        case "not-installed":
            "I browse with your Chrome when it's installed. Without it, KrewBot's own browser works too (it has its own logins)."
        default:
            "Your Chrome can't be used right now."
        }
    }

    private func act(_ action: String) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await session.browserAccess(action, answering: messageId) } catch { self.error = error.localizedDescription }
        }
    }
}

/// The vault name a site's login is saved under: shop.example.com → shop-example-com (as the server names it).
private func vaultName(_ site: String) -> String {
    let slug = site.lowercased().map { $0.isLetter || $0.isNumber ? $0 : "-" }
    return String(String(slug).trimmingCharacters(in: CharacterSet(charactersIn: "-")).prefix(64))
}

/// A form that sets a password (a reset or change) is showing in the agent's browser: the user types the new
/// one once; the server fills every new-password field (and the current one, saved or typed), submits it and
/// saves it in the vault. The agent never sees it. Sign-up forms go to the user in the browser instead.
struct NewPasswordCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    @State private var current = ""
    @State private var typeCurrent = false
    @State private var password = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        if let login = card.login {
            let useSaved = login.current == true && login.saved != nil && !typeCurrent
            // No one-line receipt once done: the reminder about Passwords and Chrome stays in view.
            MuseChatCard(title: "New password for **\(login.site)**", symbol: "person.badge.key.fill", done: card.done == true) {
                if card.done == true {
                    Label("Set and saved to the vault", systemImage: "checkmark.circle").foregroundStyle(MuseTheme.sage)
                    Text("If you keep it in Passwords or Chrome too, update it there.").font(.caption).foregroundStyle(.secondary)
                } else {
                    if login.current == true {
                        if useSaved, let saved = login.saved {
                            HStack {
                                Label("Current password: your saved login (\(saved))", systemImage: "key").font(.caption).foregroundStyle(.secondary)
                                Button("Type it instead") { typeCurrent = true }.buttonStyle(.borderless).font(.caption)
                            }
                        } else {
                            SecureField("Current password", text: $current)
                                .textFieldStyle(.roundedBorder)
                                .textContentType(.password)
                        }
                    }
                    // No content type: the system's strong-password suggestion stays off (the person picks their own).
                    SecureField("New password", text: $password)
                        .textFieldStyle(.roundedBorder)
                    HStack {
                        Button("Set password") {
                            submit(BrowserLogin(messageId: messageId, useSaved: useSaved ? true : nil,
                                                password: useSaved || current.isEmpty ? nil : current, newPassword: password))
                        }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .disabled(password.isEmpty || (login.current == true && !useSaved && current.isEmpty) || busy || !session.isConnected)
                        if busy { ProgressView().controlSize(.small) }
                    }
                    Text("KrewBot fills it into the page and saves it in the vault; I never see it.").font(.caption).foregroundStyle(.secondary)
                }
                if card.done != true, let shown = error ?? login.rejected.map({ "\(login.site) said: \($0)" }) {
                    Text(shown).font(.caption).foregroundStyle(MuseTheme.danger)
                }
            }
        }
    }

    private func submit(_ p: BrowserLogin) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await session.browserLogin(p)
                password = ""
                current = ""
            } catch { self.error = error.localizedDescription }
        }
    }
}

/// A login form is showing in the agent's browser: the user picks the saved login or types one; the
/// server fills the page and submits it. The agent never sees it.
struct LoginCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    @State private var username = ""
    @State private var password = ""
    @State private var save = true
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        if let login = card.login {
            MuseChatCard(title: "Log in to **\(login.site)**", symbol: "person.badge.key.fill", done: card.done == true, receipt: "Logged in to **\(login.site)**") {
                if card.done == true {
                    Label("Logged in", systemImage: "checkmark.circle").foregroundStyle(MuseTheme.sage)
                } else {
                    if let saved = login.saved {
                        Button("Use saved login (\(saved))") { submit(BrowserLogin(messageId: messageId, useSaved: true)) }
                            .buttonStyle(MusePrimaryButtonStyle())
                        Text("Or type another:").font(.caption).foregroundStyle(.secondary)
                    }
                    TextField("Username or email", text: $username)
                        .textFieldStyle(.roundedBorder)
                        .autocorrectionDisabled()
                        .textContentType(.username)
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        #endif
                    SecureField("Password", text: $password)
                        .textFieldStyle(.roundedBorder)
                        .textContentType(.password)
                    Toggle("Save for this site", isOn: $save)
                    HStack {
                        Button("Log in") {
                            submit(BrowserLogin(messageId: messageId, username: username, password: password, saveAs: save ? vaultName(login.site) : nil))
                        }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .disabled(password.isEmpty || busy || !session.isConnected)
                        if busy { ProgressView().controlSize(.small) }
                    }
                    Text("KrewBot fills it into the page; I never see it.").font(.caption).foregroundStyle(.secondary)
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
        }
    }

    private func submit(_ p: BrowserLogin) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await session.browserLogin(p)
                password = ""
            } catch { self.error = error.localizedDescription }
        }
    }
}

/// A browser's picture: a video frame, or its JPEG.
func platformImage(_ frame: BrowserFrame) -> Image? {
    if let cg = frame.image {
        #if os(iOS)
        return Image(uiImage: UIImage(cgImage: cg))
        #else
        return Image(nsImage: NSImage(cgImage: cg))
        #endif
    }
    return platformImage(frame.jpeg)
}

func platformImage(_ data: Data) -> Image? {
    #if os(iOS)
    UIImage(data: data).map { Image(uiImage: $0) }
    #else
    NSImage(data: data).map { Image(nsImage: $0) }
    #endif
}

/// A press on the live view: where it started, and whether it became a scroll or a held button.
/// iPhone: the edit menu to show over the page, at a point in the window.
struct PageMenu: Equatable {
    let id = UUID()
    let at: CGPoint
}

private struct PointerState {
    let id = UUID()
    let start: CGPoint
    var last: CGPoint
    var scrolling = false
    var held = false
    /// iPhone: a second finger came: it's a pinch (zoom), nothing on the page.
    var pinched = false
    /// iPhone: where the zoomed picture was when the drag started.
    var panFrom = CGSize.zero
    init(start: CGPoint) {
        self.start = start
        self.last = start
    }
}

/// Before KrewBot's own browser opens a site the user is signed in to in their own browser (decisions of
/// 2026-11-20): sign it in from there. One profile is proposed; several are listed, the most recently used
/// first. Allow is this time; Always allow is this site from this profile (re-imported when it signs out).
/// Without profiles: the one-time question whether KrewBot may check which profiles are signed in to sites.
/// With `borrow` (decisions of 2026-11-22): the one-time question which profiles KrewBot may borrow a
/// bot-protected site's cookies from, for every site; the profile that used this site last is ticked.
struct SiteLoginCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    @State private var selected: String?
    @State private var ticked: Set<String>?
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        if let info = card.siteLogin {
            let checking = info.profiles == nil
            MuseChatCard(title: info.borrow == true ? "Use your browsers' cookies for sites with bot checks?"
                            : checking ? "Check where you're signed in?" : "Sign in to **\(info.site)**?",
                         symbol: "person.badge.key.fill", done: card.done == true, receipt: receipt(info)) {
                if card.done == true {
                    Label(receipt(info), systemImage: card.declined == true ? "minus.circle" : "checkmark.circle")
                        .foregroundStyle(card.declined == true ? Color.secondary : MuseTheme.sage)
                } else if info.borrow == true, let profiles = info.profiles {
                    let on = ticked ?? Set(profiles.prefix(1).map(\.id))
                    Text("\(info.site) checks whether visitors are bots, and a new browser like mine gets stopped. Your browser has passed that check before. Which profiles may I borrow a site's cookies from when that happens? Never a login, and I'll say each time I do.")
                        .foregroundStyle(.secondary)
                    ForEach(profiles) { p in
                        Toggle(label(p), isOn: Binding(get: { on.contains(p.id) }, set: { v in
                            var s = on
                            if v { s.insert(p.id) } else { s.remove(p.id) }
                            ticked = s
                        }))
                        #if os(macOS)
                        .toggleStyle(.checkbox)
                        #endif
                        .disabled(busy)
                    }
                    HStack {
                        Button("Allow") { borrow(profiles.filter { on.contains($0.id) }) }
                            .buttonStyle(MusePrimaryButtonStyle()).disabled(busy || !session.isConnected || on.isEmpty)
                        notNow
                        if busy { ProgressView().controlSize(.small) }
                    }
                    Text("For every site, from now on. Change it in Settings (browser.borrowFrom).")
                        .font(.caption).foregroundStyle(.secondary)
                } else if checking {
                    Text("I can check which browser profiles are signed in to \(info.site) and other sites I open in the future. I’ll ask before using a profile.")
                        .foregroundStyle(.secondary)
                    HStack {
                        Button("Allow") { answer(nil) }.buttonStyle(MusePrimaryButtonStyle()).disabled(busy || !session.isConnected)
                        notNow
                        if busy { ProgressView().controlSize(.small) }
                    }
                } else if let profiles = info.profiles {
                    if profiles.count == 1, let p = profiles.first {
                        Text("You're signed in to \(info.site) in \(label(p)). My browser can use that login; your browser isn't changed.")
                            .foregroundStyle(.secondary)
                    } else {
                        Text("You're signed in to \(info.site) in several profiles. Which one should my browser use? Your browsers aren't changed.")
                            .foregroundStyle(.secondary)
                        Picker("Profile", selection: Binding(get: { selected ?? profiles.first?.id ?? "" }, set: { selected = $0 })) {
                            ForEach(profiles) { p in Text(label(p)).tag(p.id) }
                        }
                        #if os(macOS)
                        .pickerStyle(.radioGroup)
                        #else
                        .pickerStyle(.menu)
                        #endif
                        .disabled(busy)
                    }
                    let chosen = profiles.first { $0.id == (selected ?? profiles.first?.id) }
                    HStack {
                        Button("Allow") { answer(chosen) }.buttonStyle(MusePrimaryButtonStyle()).disabled(busy || !session.isConnected || chosen == nil)
                        Button("Always allow") { answer(chosen, always: true) }.buttonStyle(MuseSecondaryButtonStyle()).disabled(busy || !session.isConnected || chosen == nil)
                        notNow
                        if busy { ProgressView().controlSize(.small) }
                    }
                    Text("Always allow: \(info.site) from this profile from now on, without asking.")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
        }
    }

    private func label(_ p: SiteLoginInfo.Profile) -> String {
        let name = p.browser == .chrome ? p.name : "\(p.browser.displayName) · \(p.name)"
        return p.email.map { "\(name) — \($0)" } ?? name
    }

    private func receipt(_ info: SiteLoginInfo) -> String {
        if card.declined == true { return "Not now" }
        if info.borrow == true {
            let names = info.borrowed ?? []
            return names.isEmpty ? "No profiles" : "Borrowing from \(names.joined(separator: ", "))"
        }
        if info.profiles == nil { return "Checking where you're signed in" }
        return "Signed in from \(info.chosen ?? "your browser")\(info.always == true ? " (always)" : "")"
    }

    private var notNow: some View {
        DeclineCardButton(session: session, messageId: messageId, error: $error)
            .buttonStyle(MuseSecondaryButtonStyle())
            .disabled(busy || !session.isConnected)
    }

    private func borrow(_ profiles: [SiteLoginInfo.Profile]) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await session.answerBorrow(profiles, answering: messageId) } catch { self.error = error.localizedDescription }
        }
    }

    private func answer(_ profile: SiteLoginInfo.Profile?, always: Bool = false) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await session.answerSiteLogin(profile, always: always, answering: messageId) } catch { self.error = error.localizedDescription }
        }
    }
}
