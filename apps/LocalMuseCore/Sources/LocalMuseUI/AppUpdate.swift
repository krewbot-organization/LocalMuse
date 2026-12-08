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

    /// Which feed this Mac updates from (docs/releasing.md): dev gets every release, beta the promoted ones,
    /// prod what's on krewbot.com. Unset until the first check decides it (Updates.swift); Settings changes it.
    nonisolated public static let channelKey = "KrewBot.updateChannel"
    nonisolated public static let channels = ["dev", "beta", "prod"]
    /// Set once the channel was decided by version: a Mac saved as "dev" before that is decided again, once.
    nonisolated public static let decidedByVersionKey = "KrewBot.updateChannelDecidedByVersion"

    /// Whether the feeds must be read before this launch's update check: no channel saved yet, or "dev" saved
    /// before the channel was decided by version (each feed listed only its current version, so a krewbot.com copy
    /// first opened after prod moved on, or a first check that failed, ended up on dev).
    nonisolated public static func needsDecision(saved: String?, decidedByVersion: Bool) -> Bool {
        saved == nil || (saved == "dev" && !decidedByVersion)
    }

    /// The channel once both feeds answered. A new install: prod when its version is at most prod's current one,
    /// else beta when at most beta's, else dev (a GitHub pre-release newer than prod). A Mac saved as "dev": prod
    /// when its version is at most prod's current one, else it stays on dev.
    nonisolated public static func decidedChannel(saved: String?, version: String, prodFeed: String, betaFeed: String) -> String {
        let atMost = { (feed: String) in current(feed).map { !isNewer(version, than: $0) } ?? false }
        if atMost(prodFeed) { return "prod" }
        if saved == nil, atMost(betaFeed) { return "beta" }
        return "dev"
    }

    /// The feed's current version: its first item's (make-appcast.py lists one, the newest first).
    nonisolated static func current(_ feed: String) -> String? {
        guard let start = feed.range(of: "<sparkle:shortVersionString>"),
              let end = feed.range(of: "</sparkle:shortVersionString>", range: start.upperBound..<feed.endIndex) else { return nil }
        let version = feed[start.upperBound..<end.lowerBound].trimmingCharacters(in: .whitespaces)
        return version.isEmpty ? nil : version
    }

    /// Release versions compared as semver: 1.10.0 is newer than 1.9.0, a pre-release (1.2.0-dev.3) older than its
    /// release, and pre-releases by their dot-separated parts (numbers as numbers).
    nonisolated static func isNewer(_ a: String, than b: String) -> Bool {
        func split(_ v: String) -> (core: [Int], pre: [Substring]) {
            let v = v.split(separator: "+", maxSplits: 1).first.map(String.init) ?? v
            let parts = v.split(separator: "-", maxSplits: 1)
            let core = (parts.first ?? "").split(separator: ".").map { Int($0) ?? 0 }
            return (core, parts.count > 1 ? parts[1].split(separator: ".") : [])
        }
        let (x, y) = (split(a), split(b))
        for i in 0..<max(x.core.count, y.core.count) {
            let (p, q) = (i < x.core.count ? x.core[i] : 0, i < y.core.count ? y.core[i] : 0)
            if p != q { return p > q }
        }
        if x.pre.isEmpty || y.pre.isEmpty { return x.pre.isEmpty && !y.pre.isEmpty }
        for (p, q) in zip(x.pre, y.pre) where p != q {
            switch (Int(p), Int(q)) {
            case let (m?, n?): return m > n
            case (nil, _?): return true
            case (_?, nil): return false
            default: return p > q
            }
        }
        return x.pre.count > y.pre.count
    }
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
    @AppStorage(AppUpdate.channelKey) private var channel = "dev"

    var body: some View {
        LabeledContent("App", value: update.appVersion)
        Picker("Updates", selection: $channel) {
            ForEach(AppUpdate.channels, id: \.self) { Text($0.capitalized).tag($0) }
        }
        .accessibilityIdentifier("update.channel")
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
