// Updates for the DMG app, by Sparkle: once a day KrewBot reads the update feed (SUFeedURL, an appcast on the
// updates Worker, docs/releasing.md). A newer build downloads by itself (SUAutomaticallyUpdate); Sparkle checks it
// was signed with our update key (SUPublicEDKey) and the same Developer ID, and hands it here rather than showing
// its own window: the sidebar and Settings say it's ready, with the notes and Restart (LocalMuseUI's AppUpdate),
// as a team chat app does. Restart installs it and opens KrewBot again; otherwise it installs when KrewBot quits.
// Check for Updates… (the KrewBot menu, the menu bar's menu, Settings) still shows Sparkle's window.
// Only an official DMG has the key (mac-dmg.yml): any other build doesn't look for updates.
// Three channels, one feed each on the same server: /dev/appcast.xml (every release), /beta/ and /prod/ (what was
// promoted there, publish-update.yml). SUFeedURL is prod's; this Mac reads its channel's (KrewBot.updateChannel,
// Settings → Advanced → About). A new install's channel is decided once, before the first check: the most stable
// feed that already lists its version (AppUpdate.firstChannel), dev when none does.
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
    /// What the window shows (nil when this build doesn't update). Made at once, so the first window has it.
    let state: AppUpdate? = configured ? AppUpdate(appVersion: appVersion) : nil

    var updater: SPUUpdater? { controller?.updater }

    /// Starts checking (at launch). The first check waits a while after launch, then once a day.
    func start() {
        guard controller == nil, let state else { return }
        state.checkNow = { [weak self] in self?.checkNow() }
        controller = SPUStandardUpdaterController(startingUpdater: false, updaterDelegate: self, userDriverDelegate: nil)
        // Sparkle starts once the channel is decided, so a new install's first check never reads the wrong feed.
        Task {
            if UserDefaults.standard.string(forKey: AppUpdate.channelKey) == nil { await Self.decideChannel() }
            controller?.startUpdater()
        }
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

    func checkNow() { controller?.checkForUpdates(nil) }

    /// The prod feed with another channel's folder: …/prod/appcast.xml → …/beta/appcast.xml.
    nonisolated static func feed(_ channel: String) -> URL? {
        (Bundle.main.infoDictionary?["SUFeedURL"] as? String).flatMap(URL.init(string:))?
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent(channel).appendingPathComponent("appcast.xml")
    }

    /// Saved only when both feeds answered: offline, this check reads dev and the next launch tries again.
    private static func decideChannel() async {
        func text(_ channel: String) async -> String? {
            guard let url = feed(channel), let (data, response) = try? await URLSession.shared.data(from: url),
                  let status = (response as? HTTPURLResponse)?.statusCode, status == 200 || status == 404 else { return nil }
            return status == 200 ? String(decoding: data, as: UTF8.self) : ""
        }
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? ""
        guard let prod = await text("prod"), let beta = await text("beta") else { return }
        let channel = AppUpdate.firstChannel(version: version, prodFeed: prod, betaFeed: beta)
        if UserDefaults.standard.string(forKey: AppUpdate.channelKey) == nil { UserDefaults.standard.set(channel, forKey: AppUpdate.channelKey) }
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
