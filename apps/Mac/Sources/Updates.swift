// Updates for the DMG app, by Sparkle: once a day KrewBot reads the update feed (SUFeedURL, an appcast on the
// updates Worker, docs/releasing.md). A newer build downloads by itself (SUAutomaticallyUpdate); Sparkle checks it
// was signed with our update key (SUPublicEDKey) and the same Developer ID, and hands it here rather than showing
// its own window: the sidebar and Settings say it's ready, with the notes and Restart (LocalMuseUI's AppUpdate),
// as a team chat app does. Restart installs it and opens KrewBot again; otherwise it installs when KrewBot quits.
// Check for Updates… (the KrewBot menu, the menu bar's menu, Settings) still shows Sparkle's window.
// Only an official DMG has the key (mac-dmg.yml): any other build doesn't look for updates.
// Three channels, one feed each on the same server: /dev/appcast.xml (every release), /beta/ and /prod/ (what was
// promoted there, publish-update.yml). SUFeedURL is prod's; this Mac reads its channel's (KrewBot.updateChannel,
// Settings → Advanced → About). A new install's channel is decided once, before the first check, by comparing its
// version with each feed's current one (AppUpdate.decidedChannel); a Mac saved as "dev" before that is decided
// again, once. Until it's decided, no check runs: a feed that doesn't answer (or answers 404) means the next launch
// tries again, never a check of dev, which installs by itself.
import AppKit
import Combine
import LocalMuseUI
import Sparkle
import SwiftUI

@MainActor
final class Updates: NSObject, SPUUpdaterDelegate {
    static let shared = Updates()

    /// Sparkle is quitting KrewBot to put the new version in place: no "Quit KrewBot?" question.
    private(set) var installing = false
    /// Nil when this build has no update feed or key.
    private(set) var controller: SPUStandardUpdaterController?
    /// Sparkle started: the channel is decided.
    private var started = false
    /// What the window shows (nil when this build doesn't update). Made at once, so the first window has it.
    let state: AppUpdate? = configured ? AppUpdate(appVersion: appVersion) : nil

    var updater: SPUUpdater? { controller?.updater }

    /// Starts checking (at launch). The first check waits a while after launch, then once a day.
    func start() {
        guard controller == nil, let state else { return }
        state.checkNow = { [weak self] in self?.checkNow() }
        controller = SPUStandardUpdaterController(startingUpdater: false, updaterDelegate: self, userDriverDelegate: nil)
        // Sparkle starts once the channel is decided, so a new install's first check never reads the wrong feed.
        Task { _ = await startOnceDecided() }
    }

    /// Starts Sparkle once the channel is decided (deciding it first when needed); false while the feeds don't answer.
    private func startOnceDecided() async -> Bool {
        guard let controller else { return false }
        if started { return true }
        if Self.undecided, !(await Self.decideChannel()) { return false } // no check this time: the next launch tries again
        if !started {
            started = true
            controller.startUpdater()
        }
        return true
    }

    static var configured: Bool {
        let info = Bundle.main.infoDictionary ?? [:]
        return !((info["SUFeedURL"] as? String) ?? "").isEmpty && !((info["SUPublicEDKey"] as? String) ?? "").isEmpty
    }

    /// "0.1.0-dev.10 (202611260447)": the released version, and the build number Sparkle compares.
    static var appVersion: String {
        let info = Bundle.main.infoDictionary ?? [:]
        let version = info["CFBundleShortVersionString"] as? String ?? "?"
        return (info["CFBundleVersion"] as? String).map { "\(version) (\($0))" } ?? version
    }

    /// Not started yet (the feeds didn't answer at launch): decided first, then checked; still no answer, nothing.
    func checkNow() {
        Task { if await startOnceDecided() { controller?.checkForUpdates(nil) } }
    }

    /// The prod feed with another channel's folder: …/prod/appcast.xml → …/beta/appcast.xml.
    nonisolated static func feed(_ channel: String) -> URL? {
        (Bundle.main.infoDictionary?["SUFeedURL"] as? String).flatMap(URL.init(string:))?
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent(channel).appendingPathComponent("appcast.xml")
    }

    private static var undecided: Bool {
        AppUpdate.needsDecision(saved: UserDefaults.standard.string(forKey: AppUpdate.channelKey),
                                decidedByVersion: UserDefaults.standard.bool(forKey: AppUpdate.decidedByVersionKey))
    }

    /// Saved only when both feeds answered (200; a 404 is no answer): false otherwise, and nothing is saved.
    private static func decideChannel() async -> Bool {
        func text(_ channel: String) async -> String? {
            guard let url = feed(channel), let (data, response) = try? await URLSession.shared.data(from: url),
                  (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
            return String(decoding: data, as: UTF8.self)
        }
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? ""
        guard let prod = await text("prod"), let beta = await text("beta") else { return false }
        guard undecided else { return true } // decided meanwhile (a check started from the menu)
        let defaults = UserDefaults.standard
        let saved = defaults.string(forKey: AppUpdate.channelKey)
        defaults.set(AppUpdate.decidedChannel(saved: saved, version: version, prodFeed: prod, betaFeed: beta), forKey: AppUpdate.channelKey)
        defaults.set(true, forKey: AppUpdate.decidedByVersionKey)
        return true
    }

    // MARK: - SPUUpdaterDelegate

    /// This Mac's channel's feed (see the top); dev until it's decided.
    nonisolated func feedURLString(for updater: SPUUpdater) -> String? {
        let saved = UserDefaults.standard.string(forKey: AppUpdate.channelKey) ?? "dev"
        return Self.feed(AppUpdate.channels.contains(saved) ? saved : "dev")?.absoluteString
    }

    /// Downloaded by itself and ready: the window says so (true: Sparkle shows nothing of its own). Restart
    /// installs it now; otherwise it goes in when KrewBot quits.
    nonisolated func updater(_ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem,
                             immediateInstallationBlock immediateInstallHandler: @escaping () -> Void) -> Bool {
        let version = item.displayVersionString
        let description = item.itemDescription
        MainActor.assumeIsolated {
            let notes = description.flatMap(Self.plainText)
            state?.ready(version: version, notes: notes) { [weak self] in
                self?.installing = true
                immediateInstallHandler()
            }
        }
        return true
    }

    nonisolated func updater(_ updater: SPUUpdater, willInstallUpdate item: SUAppcastItem) {
        MainActor.assumeIsolated { installing = true }
    }

    nonisolated func updaterWillRelaunchApplication(_ updater: SPUUpdater) {
        MainActor.assumeIsolated { installing = true }
    }

    nonisolated func updaterDidNotFindUpdate(_ updater: SPUUpdater) {
        MainActor.assumeIsolated { state?.status = "Up to date" }
    }

    /// The feed's notes are simple HTML (make-appcast.py): as text for the sidebar's popover.
    private static func plainText(_ html: String) -> String? {
        guard let data = html.data(using: .utf8),
              let text = try? NSAttributedString(data: data, options: [.documentType: NSAttributedString.DocumentType.html,
                                                                       .characterEncoding: String.Encoding.utf8.rawValue],
                                                 documentAttributes: nil).string.trimmingCharacters(in: .whitespacesAndNewlines),
              !text.isEmpty else { return nil }
        return text
    }
}

/// "Check for Updates…" in the KrewBot menu and the menu bar's menu: greyed out while a check is already going.
struct CheckForUpdatesButton: View {
    @StateObject private var state = CheckState()

    var body: some View {
        if Updates.shared.updater != nil {
            Button("Check for Updates…") { Updates.shared.checkNow() }
                .disabled(!state.canCheck)
        }
    }

    @MainActor
    private final class CheckState: ObservableObject {
        @Published var canCheck = false
        init() { Updates.shared.updater?.publisher(for: \.canCheckForUpdates).assign(to: &$canCheck) }
    }
}
