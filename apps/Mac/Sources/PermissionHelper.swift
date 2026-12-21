// The helper beside System Settings whenever a permission sends the person there: a small floating panel that says
// what to do in that pane, holds KrewBot.app to drag into the list where macOS needs it added (Accessibility, Screen
// Recording, Full Disk Access), brings the pane back, and shows when it's on.
import AppKit
import LocalMuseUI
import SwiftUI

@MainActor
enum PermissionHelper {
    /// What System Settings shows for each permission: the pane, the steps there, whether KrewBot must be dragged
    /// into its list first, and whether macOS may ask to quit and reopen once it's on.
    struct Guide {
        let pane: String
        let steps: [String]
        var drag = false
        var reopens = false
    }

    private static let addAndSwitch = ["Drag KrewBot.app into the list.", "Turn the switch on."]
    private static let findAndSwitch = ["Find KrewBot in the list.", "Turn the switch on."]
    private static func automation(_ app: String) -> Guide {
        Guide(pane: "Automation", steps: ["Open KrewBot in the list.", "Turn \(app) on."])
    }
    private static func folder(_ name: String) -> Guide {
        Guide(pane: "Files & Folders", steps: ["Open KrewBot in the list.", "Turn \(name) Folder on."])
    }

    static let guides: [String: Guide] = [
        "accessibility": Guide(pane: "Accessibility", steps: addAndSwitch, drag: true),
        "screen-recording": Guide(pane: "Screen & System Audio Recording", steps: addAndSwitch, drag: true, reopens: true),
        "full-disk-access": Guide(pane: "Full Disk Access", steps: addAndSwitch, drag: true, reopens: true),
        "contacts": Guide(pane: "Contacts", steps: findAndSwitch),
        "calendars": Guide(pane: "Calendars", steps: ["Find KrewBot in the list.", "Turn it on (Full Access, if it asks)."]),
        "reminders": Guide(pane: "Reminders", steps: ["Find KrewBot in the list.", "Turn it on (Full Access, if it asks)."]),
        "automation-notes": automation("Notes"),
        "automation-messages": automation("Messages"),
        "automation-finder": automation("Finder"),
        "automation-chrome": automation("Google Chrome"),
        "folder-desktop": folder("Desktop"),
        "folder-documents": folder("Documents"),
        "folder-downloads": folder("Downloads"),
        "notifications": Guide(pane: "Notifications for KrewBot", steps: ["Turn Allow notifications on."]),
        "paste": Guide(pane: "Paste from Other Apps", steps: ["Find KrewBot in the list.", "Choose Allow."]),
        // Its link opens Privacy & Security itself (there's no deeper one): the list is a step further.
        "local-network": Guide(pane: "Privacy & Security", steps: ["Open Local Network.", "Turn KrewBot on (it's listed once macOS has asked)."]),
        "login-item": Guide(pane: "Login Items & Extensions", steps: ["Find KrewBot in the list.", "Turn it on."]),
    ]
    private static var panel: HelperPanel?

    /// Shows the helper for `id` (one at a time: an open one is reused), top right of the screen under the mouse.
    /// `url` is the pane, for Open System Settings.
    static func show(_ id: String, name: String, url: URL?) {
        guard let guide = guides[id] else { return }
        let panel = panel ?? HelperPanel(contentRect: NSRect(x: 0, y: 0, width: 340, height: 200),
                                         styleMask: [.titled, .fullSizeContentView, .nonactivatingPanel], backing: .buffered, defer: false)
        self.panel = panel
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.isReleasedWhenClosed = false
        for button in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] { panel.standardWindowButton(button)?.isHidden = true }
        let host = NSHostingView(rootView: PermissionHelperView(id: id, name: name, guide: guide, url: url))
        panel.contentView = host
        // As tall as this permission's steps: with no app to drag, it's shorter.
        panel.setContentSize(host.fittingSize)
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

    /// The pane, in front: opening the URL alone can leave System Settings behind KrewBot's window.
    static func openSettings(_ url: URL?) async {
        guard let url else { return }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        _ = try? await NSWorkspace.shared.open(url, configuration: config)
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
    let guide: PermissionHelper.Guide
    let url: URL?
    @State private var granted = false
    private let app = Bundle.main.bundleURL

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: granted ? "checkmark.circle.fill" : "lock.shield")
                    .font(.title2).foregroundStyle(granted ? MuseTheme.sage : MuseTheme.accent)
                Text(granted ? "\(name) is on" : "Turn on \(name)").font(.headline)
            }
            // These two ask macOS first: its prompt comes up over System Settings.
            Text(id == "accessibility" || id == "screen-recording"
                 ? "System Settings is open at \(guide.pane). If macOS asks first, choose Open System Settings."
                 : "System Settings is open at \(guide.pane).")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if guide.drag {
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
                .onTapGesture { NSWorkspace.shared.activateFileViewerSelecting([app]) }
                .help("Drag into the list in System Settings, or click to show it in Finder")
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isButton)
            }
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(guide.steps.enumerated()), id: \.offset) { i, step in
                    Text("\(i + 1). \(step.replacingOccurrences(of: "KrewBot.app", with: app.lastPathComponent))")
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .font(.callout)
            if guide.reopens {
                Text("macOS may ask to quit and reopen KrewBot: choose Quit & Reopen, your assistant carries on.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 10) {
                Spacer()
                // Back to the pane when another window covered it.
                if url != nil {
                    Button("Open System Settings") { Task { await PermissionHelper.openSettings(url) } }
                        .buttonStyle(MuseSecondaryButtonStyle())
                }
                if granted {
                    Button("Done") { PermissionHelper.close() }.buttonStyle(MusePrimaryButtonStyle())
                } else {
                    Button("Done") { PermissionHelper.close() }.buttonStyle(MuseSecondaryButtonStyle())
                }
            }
            .padding(.top, 4)
        }
        .padding(18)
        .frame(width: 340)
        .fixedSize(horizontal: false, vertical: true)
        .task(id: id) {
            while !Task.isCancelled {
                granted = await MacPermissions.read(ids: [id]).first?.state == .on
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }
}
