// Settings → Alpha features (docs/localmuse/alpha-features.md, decisions of 2026-11-27): each alpha feature with an
// Alpha badge, a line on what it does and a switch, for this assistant (all its devices follow). Off, a feature is
// nowhere in the apps (FriendsGate) and does nothing on the server; its data waits until it's back on. On, from
// here, it just happens (announced to every device); the assistant itself can only ask, with an Ask-only card.
import LocalMuseCore
import SwiftUI

struct AlphaFeaturesSection: View {
    let session: Session
    @State private var error: String?

    var body: some View {
        Section {
            ForEach(AlphaFeatures.configurable(in: session.info)) { f in
                Toggle(isOn: .init(get: { f.enabled }, set: { on in
                    error = nil
                    Task {
                        do { try await session.setAlpha(f.id, enabled: on) } catch { self.error = error.localizedDescription }
                    }
                })) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(f.title)
                            AlphaBadge()
                        }
                        Text(f.description).font(.caption).foregroundStyle(.secondary)
                    }
                }
                .disabled(!session.isConnected || (f.id == "cua" && session.isGuestHere))
                .accessibilityIdentifier("alpha.\(f.id)")
                if f.id == "cua", session.desktopOn {
                    if let host = session.macHost {
                        if !session.thisDeviceIsHost || session.onHostedAssistant {
                            Toggle("Allow this assistant to control this Mac", isOn: Binding(
                                get: { session.macUse.desktop },
                                set: { value in Task {
                                    do { try await session.setDesktopAllowed(value) } catch { self.error = error.localizedDescription }
                                } }
                            ))
                        }
                        if !session.macUse.allowed { Text("First allow the assistant in Settings → This Mac.") }
                        if session.desktopAllowed {
                            Text("KrewBot installs a verified Cua Driver on this Mac. Allow Accessibility and Screen Recording for KrewBot in System Settings, then reopen KrewBot if prompted. macOS then asks to let KrewBot bypass its private window picker (again about once a month), to let KrewBot control the Finder, and to let it use your Desktop, Documents and Downloads folders (to check a file it renamed): click Allow, so none comes up during a task.")
                                .font(.caption).foregroundStyle(.secondary)
                            DesktopPermissions(host: host)
                            Button("Retry driver setup") { Task {
                                do { try await session.setDesktopAllowed(true) } catch { self.error = error.localizedDescription }
                            } }
                        }
                    } else {
                        Text("Open KrewBot on the Mac and allow this assistant in Alpha features.").font(.caption)
                    }
                }
            }
            if let error { Text(error).foregroundStyle(MuseTheme.danger) }
        } footer: {
            Text("Alpha features are still being built: they may change, break or go away. Off, a feature does nothing and isn't shown anywhere; what it kept waits until you turn it back on. This is for this assistant, on all its devices.").leadingFooter()
        }
    }
}

private struct DesktopPermissions: View {
    let host: MacHost
    @Environment(\.scenePhase) private var phase
    @State private var permissions: [MacPermission] = []
    /// macOS's prompts deactivate KrewBot, restarting the task below before they're answered: ask each once.
    @State private var asked: Set<String> = []

    var body: some View {
        Group {
            permission("accessibility", "Accessibility")
            permission("screen-recording", "Screen Recording")
            permission("automation-finder", "Finder control")
            permission("folder-desktop", "Desktop folder")
            permission("folder-documents", "Documents folder")
            permission("folder-downloads", "Downloads folder")
        }
        .task(id: phase) {
            guard phase == .active else { return }
            let current = await host.desktopPermissions()
            if !Task.isCancelled { permissions = current }
            // macOS's picker-bypass prompt comes now, while the person is here, not during a task.
            if current.first(where: { $0.id == "screen-recording" })?.state == .on { await host.primeScreenCapture() }
            // So do macOS's prompts for the Finder (Cua renames files through it) and the folders it checks, one by one.
            while !Task.isCancelled, let ask = MacPermission.desktopAsk(permissions.filter { !asked.contains($0.id) }) {
                asked.insert(ask)
                await host.openPermission(ask)
                let after = await host.desktopPermissions()
                if !Task.isCancelled { permissions = after }
            }
        }
    }

    private func permission(_ id: String, _ title: String) -> some View {
        let granted = permissions.first { $0.id == id }?.state == .on
        return Button {
            Task { await host.openPermission(id) }
        } label: {
            if granted { Label("\(title) granted", systemImage: "checkmark.circle") }
            else { Text("Allow \(title)") }
        }
        .accessibilityIdentifier("cua.permission.\(id)")
    }
}

struct AlphaBadge: View {
    var body: some View {
        Text("Alpha")
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 6).padding(.vertical, 1)
            .foregroundStyle(MuseTheme.accent)
            .overlay(Capsule().strokeBorder(MuseTheme.accent.opacity(0.6)))
            .accessibilityLabel("Alpha feature")
    }
}

/// Where Friends was, once it's turned off (from another device, while its page was open).
struct FriendsOffView: View {
    let openSettings: () -> Void

    var body: some View {
        VStack(spacing: 16) {
            MuseEmptyState(title: "Friends is off", symbol: "person.2", detail: FriendsGate.offMessage)
            Button(AlphaFeatures.openSettingsButton, action: openSettings).buttonStyle(.borderedProminent)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(MuseTheme.canvas)
    }
}
