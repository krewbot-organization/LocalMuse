// The Mac app's own updates, shown in its window as other apps do (a team chat app's "Restart to update"): the
// update downloads by itself, then a row at the bottom of the sidebar says it's ready, with the notes and Restart;
// Settings → Advanced → About shows the app's version and the same. The Mac app fills this in (Mac/Sources/
// Updates.swift, by Sparkle) and sets it in the environment; elsewhere it's nil and nothing shows.
import Observation
import SwiftUI

@MainActor
@Observable
public final class AppUpdate {
    /// This app's version, as released ("0.1.0-dev.10").
    public let appVersion: String
    /// Downloaded and waiting: its version and notes. Restart installs it and opens KrewBot again.
    public private(set) var readyVersion: String?
    public private(set) var readyNotes: String?
    /// "Up to date", "Checking…": the last check that someone started here.
    public var status: String?
    @ObservationIgnored private var restartNow: (() -> Void)?
    @ObservationIgnored public var checkNow: () -> Void = {}

    public init(appVersion: String) {
        self.appVersion = appVersion
    }

    public func ready(version: String, notes: String?, restart: @escaping () -> Void) {
        readyVersion = version
        readyNotes = notes
        restartNow = restart
        status = nil
    }

    public func restart() { restartNow?() }
}

public extension EnvironmentValues {
    @Entry var appUpdate: AppUpdate?
}

#if os(macOS)
/// At the bottom of the Mac's sidebar, above Devices and Settings, once an update is ready.
struct UpdateReadyRow: View {
    let update: AppUpdate
    @State private var showingNotes = false

    var body: some View {
        if let version = update.readyVersion {
            HStack(spacing: 8) {
                Button { showingNotes = true } label: {
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Update ready").font(.callout.weight(.semibold))
                        Text("KrewBot \(version)").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("What's new")
                Button("Restart") { update.restart() }
                    .buttonStyle(MusePrimaryButtonStyle())
                    .controlSize(.small)
                    .accessibilityIdentifier("update.restart")
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(MuseTheme.accent.opacity(0.10), in: RoundedRectangle(cornerRadius: 9))
            .padding(.bottom, 4)
            .popover(isPresented: $showingNotes, arrowEdge: .trailing) {
                UpdateNotes(update: update, version: version)
            }
        }
    }
}

private struct UpdateNotes: View {
    let update: AppUpdate
    let version: String

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("KrewBot \(version)").font(.headline)
            ScrollView {
                Text(update.readyNotes ?? "Fixes and improvements.")
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            }
            .frame(maxHeight: 260)
            Text("KrewBot closes and opens again in a few seconds. Your assistant picks up where it left off.")
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Spacer()
                Button("Restart to Update") { update.restart() }.buttonStyle(MusePrimaryButtonStyle())
            }
        }
        .padding(16)
        .frame(width: 340)
    }
}

/// Settings → Advanced → About, on the Mac: the app's version, and its update.
struct AppVersionRows: View {
    let update: AppUpdate

    var body: some View {
        LabeledContent("App", value: update.appVersion)
        if let version = update.readyVersion {
            LabeledContent("KrewBot \(version) is ready") {
                Button("Restart to Update") { update.restart() }.buttonStyle(MusePrimaryButtonStyle())
            }
        } else {
            LabeledContent(update.status ?? "Updates come by themselves, once a day.") {
                Button("Check for Updates…") { update.checkNow() }.buttonStyle(MuseSecondaryButtonStyle())
            }
        }
    }
}
#endif
