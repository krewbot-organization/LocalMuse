// The helper beside System Settings for the permissions macOS grants only from a list KrewBot must be in and
// switched on (Accessibility, Screen Recording, Full Disk Access): a small floating panel that says what to do,
// holds KrewBot.app to drag into the list, and shows when it's on.
import AppKit
import LocalMuseUI
import SwiftUI

@MainActor
enum PermissionHelper {
    /// Each one: its name, the pane System Settings opens at, and whether macOS may ask to quit and reopen.
    static let panes: [String: (name: String, pane: String, reopens: Bool)] = [
        "accessibility": ("Accessibility", "Accessibility", false),
        "screen-recording": ("Screen Recording", "Screen & System Audio Recording", true),
        "full-disk-access": ("Full Disk Access", "Full Disk Access", true),
    ]
    private static var panel: HelperPanel?

    /// Shows the helper for `id` (one at a time: an open one is reused), top right of the screen under the mouse.
    static func show(_ id: String) {
        guard let info = panes[id] else { return }
        let panel = panel ?? HelperPanel(contentRect: NSRect(x: 0, y: 0, width: 340, height: 320),
                                         styleMask: [.titled, .fullSizeContentView, .nonactivatingPanel], backing: .buffered, defer: false)
        self.panel = panel
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.isReleasedWhenClosed = false
        for button in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] { panel.standardWindowButton(button)?.isHidden = true }
        panel.contentView = NSHostingView(rootView: PermissionHelperView(id: id, name: info.name, pane: info.pane, reopens: info.reopens))
        let mouse = NSEvent.mouseLocation
        if let screen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main {
            let area = screen.visibleFrame
            panel.setFrameOrigin(NSPoint(x: area.maxX - panel.frame.width - 16, y: area.maxY - panel.frame.height - 16))
        }
        panel.orderFrontRegardless()
    }

    static func close() {
        panel?.orderOut(nil)
        // Ends the view and its checking.
        panel?.contentView = nil
    }
}

/// Floats without bringing KrewBot forward; takes Esc once clicked.
private final class HelperPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override func cancelOperation(_ sender: Any?) { PermissionHelper.close() }
}

private struct PermissionHelperView: View {
    let id: String
    let name: String
    let pane: String
    let reopens: Bool
    @State private var granted = false
    private let app = Bundle.main.bundleURL

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: granted ? "checkmark.circle.fill" : "lock.shield")
                    .font(.title2).foregroundStyle(granted ? MuseTheme.sage : MuseTheme.accent)
                Text(granted ? "\(name) is on" : "Turn on \(name)").font(.headline)
            }
            // These two ask macOS first, whose prompt keeps System Settings where it was until it's answered.
            Text(id == "accessibility" || id == "screen-recording"
                 ? "System Settings opens at \(pane). If macOS asks first, choose Open System Settings."
                 : "System Settings is open at \(pane).")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 12) {
                Image(nsImage: NSWorkspace.shared.icon(forFile: app.path)).resizable().frame(width: 44, height: 44)
                VStack(alignment: .leading, spacing: 2) {
                    Text(app.lastPathComponent).font(.callout.weight(.semibold))
                    Text("Drag to add").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
            }
            .padding(10)
            .background(MuseTheme.wash, in: RoundedRectangle(cornerRadius: 10))
            .contentShape(Rectangle())
            // A real file drag of the app, as from Finder: System Settings' list takes it.
            .onDrag { NSItemProvider(object: app as NSURL) }
            .onTapGesture { reveal() }
            .help("Drag into the list in System Settings, or click to show it in Finder")
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isButton)
            VStack(alignment: .leading, spacing: 4) {
                Text("1. Drag \(app.lastPathComponent) into the list.")
                Text("2. Turn the switch on.")
            }
            .font(.callout)
            if reopens {
                Text("macOS may ask to quit and reopen KrewBot: choose Quit & Reopen, your assistant carries on.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            HStack(spacing: 10) {
                Spacer()
                // The drag is the step; Finder is only the fallback when dragging doesn't work, so it never leads.
                Button("Show in Finder") { reveal() }.buttonStyle(MuseSecondaryButtonStyle())
                if granted {
                    Button("Done") { PermissionHelper.close() }.buttonStyle(MusePrimaryButtonStyle())
                } else {
                    Button("Done") { PermissionHelper.close() }.buttonStyle(MuseSecondaryButtonStyle())
                }
            }
        }
        .padding(18)
        .frame(width: 340, height: 320)
        .task(id: id) {
            while !Task.isCancelled {
                granted = await MacPermissions.read(ids: [id]).first?.state == .on
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    private func reveal() { NSWorkspace.shared.activateFileViewerSelecting([app]) }
}
