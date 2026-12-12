// Quick Ask (design §13, decisions of 2026-11-07): a global hotkey (⌥Space by default, registered with
// Carbon so it needs no Accessibility permission) opens a floating panel.
import AppKit
import Carbon.HIToolbox
import LocalMuseCore
import LocalMuseUI
import SwiftUI

/// The shortcuts Quick Ask can use (picked in the menu bar).
enum QuickAskShortcut: String, CaseIterable, Identifiable {
    // None of these is a macOS shortcut (⌃Space switches input source, ⌥⌘Space opens Finder search).
    case optionSpace, shiftOptionSpace, shiftCommandSpace, off
    var id: String { rawValue }

    var title: String {
        switch self {
        case .optionSpace: "⌥ Space"
        case .shiftOptionSpace: "⇧⌥ Space"
        case .shiftCommandSpace: "⇧⌘ Space"
        case .off: "Off"
        }
    }

    var modifiers: UInt32? {
        switch self {
        case .optionSpace: UInt32(optionKey)
        case .shiftOptionSpace: UInt32(shiftKey | optionKey)
        case .shiftCommandSpace: UInt32(shiftKey | cmdKey)
        case .off: nil
        }
    }

    static var current: QuickAskShortcut {
        get { UserDefaults.standard.string(forKey: "quickAskShortcut").flatMap(QuickAskShortcut.init) ?? .optionSpace }
        set { UserDefaults.standard.set(newValue.rawValue, forKey: "quickAskShortcut") }
    }
}

/// A system-wide hotkey through Carbon's RegisterEventHotKey.
final class HotKey {
    private var ref: EventHotKeyRef?
    private var handler: EventHandlerRef?
    private let action: () -> Void

    init(action: @escaping () -> Void) {
        self.action = action
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, _, data in
            guard let data else { return noErr }
            Unmanaged<HotKey>.fromOpaque(data).takeUnretainedValue().action()
            return noErr
        }, 1, &spec, Unmanaged.passUnretained(self).toOpaque(), &handler)
    }

    /// False when another app already owns the shortcut.
    @discardableResult
    func set(_ shortcut: QuickAskShortcut) -> Bool {
        if let ref { UnregisterEventHotKey(ref) }
        ref = nil
        guard let mods = shortcut.modifiers else { return true }
        let id = EventHotKeyID(signature: OSType(0x4C4D5141), id: 1) // "LMQA"
        return RegisterEventHotKey(UInt32(kVK_Space), mods, id, GetApplicationEventTarget(), 0, &ref) == noErr
    }

    deinit {
        if let ref { UnregisterEventHotKey(ref) }
        if let handler { RemoveEventHandler(handler) }
    }
}

/// A panel that floats over every app and can take typing.
final class QuickAskPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    // Esc is handled by the view (it continues in the app).
}

@MainActor
@Observable
final class QuickAskController {
    /// The shortcut couldn't be registered (another app has it); the menu bar says so.
    private(set) var shortcutTaken = false
    @ObservationIgnored private var panel: QuickAskPanel?
    @ObservationIgnored private var hotKey: HotKey?
    @ObservationIgnored private var resignObserver: NSObjectProtocol?
    /// Touch ID's dialog is up (the app lock): it takes focus, and the panel stays open under it.
    @ObservationIgnored private var checkingBiometrics = false
    /// The app that was in front when Quick Ask opened (for "Front window").
    @ObservationIgnored private var previousApp: NSRunningApplication?
    @ObservationIgnored var session: () -> Session?
    @ObservationIgnored var openChat: (String?) -> Void

    init(session: @escaping () -> Session?, openChat: @escaping (String?) -> Void) {
        self.session = session
        self.openChat = openChat
    }

    func install() {
        hotKey = HotKey { [weak self] in Task { @MainActor in self?.toggle() } }
        shortcutTaken = !(hotKey?.set(QuickAskShortcut.current) ?? true)
    }

    func setShortcut(_ s: QuickAskShortcut) {
        QuickAskShortcut.current = s
        shortcutTaken = !(hotKey?.set(s) ?? true)
    }

    func toggle() {
        if let panel, panel.isVisible { close() } else { show() }
    }

    func show() {
        guard let session = session() else { return }
        previousApp = NSWorkspace.shared.frontmostApplication
        let context = QuickAskContext(
            frontWindow: { [previousApp] in try await Screenshot.frontWindow(app: previousApp?.localizedName) },
            finderSelection: { try await Self.finderSelection() },
            clipboard: { NSPasteboard.general.string(forType: .string) })
        let view = QuickAskView(session: session, context: context) { [weak self] chatId in
            if let chatId {
                self?.close(returnFocus: false)
                self?.openChat(chatId)
            } else {
                self?.close()
            }
        } checkingBiometrics: { [weak self] checking in
            self?.checkingBiometrics = checking
            if !checking {
                NSApp.activate(ignoringOtherApps: true)
                self?.panel?.makeKeyAndOrderFront(nil)
            }
        }
        let panel = QuickAskPanel(contentRect: NSRect(x: 0, y: 0, width: 620, height: 120),
                                  styleMask: [.titled, .fullSizeContentView, .nonactivatingPanel, .resizable], backing: .buffered, defer: false)
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isMovableByWindowBackground = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.isReleasedWhenClosed = false
        panel.standardWindowButton(.closeButton)?.isHidden = true
        panel.standardWindowButton(.miniaturizeButton)?.isHidden = true
        panel.standardWindowButton(.zoomButton)?.isHidden = true
        // The view draws its own rounded, frosted panel.
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        let host = NSHostingView(rootView: view)
        host.sizingOptions = [.preferredContentSize]
        panel.contentView = host
        // On the screen with the pointer, centred, a little above the middle.
        let mouse = NSEvent.mouseLocation
        if let screen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main {
            let f = screen.visibleFrame
            let size = host.fittingSize
            panel.setFrameTopLeftPoint(NSPoint(x: f.midX - size.width / 2, y: f.maxY - f.height * 0.22))
        }
        self.panel?.close()
        self.panel = panel
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        // Clicking anywhere else puts it away.
        resignObserver = NotificationCenter.default.addObserver(forName: NSWindow.didResignKeyNotification, object: panel, queue: .main) { [weak self] _ in
            Task { @MainActor in if self?.checkingBiometrics == false { self?.close(returnFocus: false) } }
        }
    }

    /// Puts the panel away and, unless the user moved on to something else, gives focus back.
    func close(returnFocus: Bool = true) {
        if let resignObserver { NotificationCenter.default.removeObserver(resignObserver) }
        resignObserver = nil
        panel?.close()
        panel = nil
        if returnFocus, let previousApp, previousApp.bundleIdentifier != Bundle.main.bundleIdentifier { previousApp.activate() }
    }

    private static func finderSelection() async throws -> [String] {
        let out = try await Script.run("""
        on run argv
          set out to ""
          tell application "Finder"
            repeat with x in (get selection)
              set out to out & POSIX path of (x as alias) & linefeed
            end repeat
          end tell
          return out
        end run
        """, [])
        return out.split(separator: "\n").map(String.init)
    }
}
