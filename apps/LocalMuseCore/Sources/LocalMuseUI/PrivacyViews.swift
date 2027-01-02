import LocalMuseCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Settings → Privacy & Security: what you set to Always (permissions model of 2026-11-15)

/// The user's Always choices, each with "Back to Ask".
struct AlwaysRows: View {
    let session: Session
    @State private var busy: String?
    @State private var error: String?

    var body: some View {
        ForEach(session.alwaysChoices) { choice in
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(choice.label).fixedSize(horizontal: false, vertical: true)
                    Text("Always, since \(choice.createdAt.date, style: .date)").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if busy == choice.id { ProgressView().controlSize(.small) }
                Button("Back to Ask") {
                    busy = choice.id
                    Task {
                        defer { busy = nil }
                        do { try await session.backToAsk(choice) } catch { self.error = error.localizedDescription }
                    }
                }
                .buttonStyle(MuseSecondaryButtonStyle())
                .disabled(busy != nil || !session.isConnected)
                .accessibilityIdentifier("privacy.always.backToAsk")
            }
        }
        if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
    }
}

/// "Set to Always by you": only the user's own choices, made with Always allow on a card. A connection's
/// writes that run without asking are their own section, since their levels live in the connection.
struct AlwaysSection: View {
    let session: Session

    /// "Gmail: Send emails": a connection's write capabilities at Always (by default or set by the user).
    private var connectionAlways: [String] {
        session.connections.filter(\.connected).flatMap { c in
            c.permissions.filter { $0.kind == .write && $0.value == .allow }.map { "\(c.name): \($0.title)" }
        }
    }

    var body: some View {
        Section {
            if session.alwaysChoices.isEmpty {
                Text("Nothing yet. When the assistant asks, Always allow on the card puts that kind of action here.")
                    .font(.callout).foregroundStyle(.secondary)
            } else {
                AlwaysRows(session: session)
            }
        } header: {
            Text("Set to Always by you")
        } footer: {
            Text("These run without asking. Back to Ask makes them ask again. The assistant can't add or remove any.").leadingFooter()
        }
        .task(id: session.isConnected) { await session.loadAlwaysChoices() }
        // A connection's levels live in the connection (decisions of 2026-11-15): shown here, changed there.
        if !connectionAlways.isEmpty {
            Section {
                ForEach(connectionAlways, id: \.self) { Text($0) }
            } header: {
                Text("Always in Connections")
            } footer: {
                Text("What connections may do without asking. Change it in Settings → Connections.").leadingFooter()
            }
        }
    }
}

// MARK: - Settings → Privacy & Security: the Mac's permissions and power (design §13)

/// Every macOS permission KrewBot may ask for, with its state as the Mac reads it without asking. On the
/// Mac each row opens where it's changed (or shows macOS's own prompt); on the iPhone the list is the Mac's,
/// read-only.
struct MacPermissionsSection: View {
    let session: Session
    @State private var result: MacPermissionsResult?
    @State private var loading = false
    @State private var busy: String?
    /// The row whose System Settings pane was just opened: its instruction stands out.
    @State private var opened: String?

    private var onMac: Bool { session.macHost != nil }

    var body: some View {
        Section {
            if let result, !result.connected {
                Text("Your Mac isn't connected. Open KrewBot on it to see what macOS lets it do.")
                    .font(.callout).foregroundStyle(.secondary)
            } else if let result, result.permissions.isEmpty {
                Text("Your Mac's KrewBot can't list them. Update it to see them here.").font(.callout).foregroundStyle(.secondary)
            } else if let result {
                ForEach(result.permissions) { row($0) }
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
            Button(loading ? "Checking…" : "Check again") { Task { await load() } }
                .buttonStyle(MuseSecondaryButtonStyle())
                .disabled(loading || (!onMac && !session.isConnected))
                .accessibilityIdentifier("privacy.permissions.reload")
        } header: {
            Text(onMac ? "This Mac's permissions" : "Your Mac's permissions")
        } footer: {
            Text(onMac
                 ? "What macOS lets KrewBot do. Only macOS can change these (except Start at login): a switch shows macOS's question if it never asked, otherwise opens the place to flip it. Nothing is asked until a task needs it."
                 : "What macOS lets KrewBot do on your Mac. They belong to the Mac: change them there, in KrewBot's Settings.").leadingFooter()
        }
        .task(id: session.isConnected) { await load() }
        #if os(macOS)
        // Coming back from System Settings: show what changed there.
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in Task { await load() } }
        #else
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in Task { await load() } }
        #endif
    }

    /// A switch that mirrors macOS. KrewBot can't flip macOS permissions: tapping shows macOS's prompt when
    /// it never asked, otherwise opens the right pane with how to flip it there. Start at login is a real
    /// switch. A state that can't be read is a label, not a switch.
    private func row(_ p: MacPermission) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            if p.state == .unknown || p.state == .asks {
                HStack {
                    Text(p.name)
                    Spacer()
                    Text(label(p.state)).font(.caption).foregroundStyle(.secondary)
                }
            } else {
                Toggle(isOn: .init(get: { p.state == .on }, set: { on in tap(p, on: on) })) {
                    HStack(spacing: 6) {
                        Text(p.name)
                        if p.state == .notAsked { Text("Not asked yet").font(.caption).foregroundStyle(.secondary) }
                        if busy == p.id { ProgressView().controlSize(.small) }
                    }
                }
                .disabled(!onMac || busy != nil)
            }
            Text(p.purpose).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if let detail = p.detail {
                Text(detail).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if opened == p.id {
                Label(p.id == "chrome-debugging" ? "Chrome is open: \(p.howTo)" : "System Settings is open: \(p.howTo)", systemImage: "hand.point.right")
                    .font(.caption).foregroundStyle(MuseTheme.accent).fixedSize(horizontal: false, vertical: true)
            } else {
                Text(p.howTo).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if onMac, p.state == .unknown || p.state == .asks, p.settingsUrl != nil {
                Button("Open Settings") { tap(p, on: true) }
                    .buttonStyle(MuseSecondaryButtonStyle()).controlSize(.small).disabled(busy != nil)
            }
        }
        .accessibilityIdentifier("privacy.permission.\(p.id)")
    }

    private func tap(_ p: MacPermission, on: Bool) {
        guard let mac = session.macHost else { return }
        busy = p.id
        Task {
            if p.canToggle == true {
                await mac.setPermission(p.id, on: on)
            } else {
                // macOS's own prompt when it never asked; otherwise its pane, and how to flip it there.
                if p.canRequest != true { opened = p.id }
                await mac.openPermission(p.id)
            }
            busy = nil
            await load()
        }
    }

    private func load() async {
        guard onMac || session.isConnected else { return }
        loading = true
        defer { loading = false }
        if let r = try? await session.macPermissions() { result = r }
    }

    private func label(_ s: MacPermission.State) -> String {
        switch s {
        case .on: "On"
        case .off: "Off"
        case .notAsked: "Not asked yet"
        case .asks: "Asks each time"
        case .unknown: "Can't tell"
        }
    }

}

/// settings.json `power`: the Mac running KrewBot stays awake while plugged in. Any device changes it; the
/// Mac app holds it. Not shown for a server no Mac runs (a container, a hosted assistant).
struct PowerSection: View {
    let session: Session
    @State private var error: String?

    var body: some View {
        if session.info?.headless == false, session.isHosted == false, let power = session.info?.power {
            Section {
                Toggle("Keep the Mac awake on power", isOn: .init(
                    get: { power.keepAwake },
                    set: { on in set { try await session.setPower(keepAwake: on) } }))
                    .accessibilityIdentifier("privacy.keepAwake")
                Toggle("Don't let the disk sleep", isOn: .init(
                    get: { power.keepDiskAwake },
                    set: { on in set { try await session.setPower(keepDiskAwake: on) } }))
                    .accessibilityIdentifier("privacy.keepDiskAwake")
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            } header: {
                Text("While the Mac is plugged in")
            } footer: {
                Text("Keep the Mac awake: it doesn't go to sleep while plugged in, so your iPhone can always reach your assistant and schedules run on time. The screen still turns off; closing a laptop's lid still sleeps it. Don't let the disk sleep: its disks keep spinning, for a drive you keep files on. On battery the Mac sleeps as usual.").leadingFooter()
            }
            .disabled(!session.isConnected)
        }
    }

    private func set(_ work: @escaping () async throws -> Void) {
        error = nil
        Task {
            do { try await work() } catch { self.error = error.localizedDescription }
        }
    }
}
