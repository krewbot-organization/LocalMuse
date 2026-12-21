// Settings → Privacy & Security (design §13, decisions of 2026-11-15): every macOS permission or access
// KrewBot may ask for in some flow, each read without asking (nothing here shows a prompt; only `open`
// does, when the user taps a permission macOS never asked about). The server relays this list to the
// iPhone, which shows it read-only. The Mac tools check here first (`granted`) and ask with a card instead
// of letting macOS prompt mid-task.
import AppKit
import ApplicationServices
import Contacts
import CoreGraphics
import CoreServices
import EventKit
import Foundation
import LocalMuseCore
import ServiceManagement
import UserNotifications

@MainActor
enum MacPermissions {
    private static let privacy = "x-apple.systempreferences:com.apple.preference.security"
    private static func pane(_ anchor: String) -> String { "\(privacy)?\(anchor)" }
    private static func howTo(_ path: String, allowFirst: Bool = false) -> String {
        (allowFirst ? "Allow it here the first time. After that: " : "") + "System Settings → \(path) → KrewBot: on to allow, off to stop."
    }
    static let chromeInspect = "chrome://inspect/#remote-debugging"

    /// The apps KrewBot drives with Apple events (osascript, so the permission is KrewBot's).
    static let automation: [(id: String, app: String, bundle: String, purpose: String)] = [
        ("automation-notes", "Notes", "com.apple.Notes", "Searches, reads and creates notes when you ask."),
        ("automation-messages", "Messages", "com.apple.MobileSMS", "Sends the messages you approve (with Messages turned on)."),
        ("automation-finder", "Finder", "com.apple.finder", "Reads the Finder selection when you add it to a Quick Ask, and renames files in a desktop task."),
        ("automation-chrome", "Google Chrome", "com.google.Chrome", "Opens Chrome's remote-debugging page while setting up your Chrome."),
    ]

    static var chromeInstalled: Bool { NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome") != nil }

    /// The list (or only `ids`), read without asking.
    static func read(ids: Set<String>? = nil) async -> [MacPermission] {
        let want = { (id: String) in ids?.contains(id) ?? true }
        var out: [MacPermission] = []
        if want("accessibility") {
            let ax = await accessibility()
            out.append(MacPermission(id: "accessibility", name: "Accessibility",
                                     purpose: "Clicks Chrome's “Allow remote debugging?” for you, so the assistant can use your Chrome.",
                                     state: ax, howTo: howTo("Privacy & Security → Accessibility"),
                                     settingsUrl: pane("Privacy_Accessibility"), canRequest: ax == .off ? true : nil))
        }
        if want("chrome-debugging"), chromeInstalled {
            let (state, detail) = chromeDebugging()
            out.append(MacPermission(id: "chrome-debugging", name: "Chrome remote debugging",
                                     purpose: "Chrome's own switch that lets KrewBot use your Chrome (it asks you to Allow each time KrewBot starts).",
                                     state: state, detail: detail,
                                     howTo: "In Chrome, open \(chromeInspect) and turn remote debugging on to allow, off to stop.",
                                     settingsUrl: chromeInspect))
        }
        if want("full-disk-access") {
            let fda = fullDiskAccess()
            out.append(MacPermission(id: "full-disk-access", name: "Full Disk Access",
                                     purpose: "Reads Messages (once you turn it on), Safari's cookies for an import, and Chrome's folder.",
                                     state: fda,
                                     howTo: "System Settings → Privacy & Security → Full Disk Access → KrewBot: on to allow, off to stop. If KrewBot isn't listed, add it with +.",
                                     settingsUrl: pane("Privacy_AllFiles")))
        }
        for a in automation where want(a.id) && (a.bundle != "com.google.Chrome" || chromeInstalled) {
            let state = await automationState(a.bundle)
            out.append(MacPermission(id: a.id, name: "Automation: \(a.app)", purpose: a.purpose, state: state,
                                     detail: state == .unknown ? "macOS tells only while \(a.app) is open." : nil,
                                     howTo: (state == .notAsked ? "Allow it here the first time. After that: " : "")
                                         + "System Settings → Privacy & Security → Automation → KrewBot → \(a.app): on to allow, off to stop.",
                                     settingsUrl: pane("Privacy_Automation"), canRequest: state == .notAsked ? true : nil))
        }
        for (id, name, purpose, anchor, pathName) in [
            ("contacts", "Contacts", "Looks people up when you ask.", "Privacy_Contacts", "Contacts"),
            ("calendars", "Calendars", "Reads and adds events in Calendar when you ask.", "Privacy_Calendars", "Calendars"),
            ("reminders", "Reminders", "Reads and adds reminders when you ask.", "Privacy_Reminders", "Reminders"),
        ] where want(id) {
            let state = appleState(id)
            out.append(MacPermission(id: id, name: name, purpose: purpose, state: state,
                                     howTo: howTo("Privacy & Security → \(pathName)", allowFirst: state == .notAsked),
                                     settingsUrl: pane(anchor), canRequest: state == .notAsked ? true : nil))
        }
        for f in FolderAccess.folders where want(f.id) {
            // Opening the folder can wait on macOS: off the main actor.
            let state = await withCheckedContinuation { c in DispatchQueue.global().async { c.resume(returning: FolderAccess.shared.state(f.id)) } }
            out.append(MacPermission(id: f.id, name: "\(f.name) folder",
                                     purpose: "Checks that a file was renamed there in a desktop task.",
                                     state: state,
                                     howTo: howTo("Privacy & Security → Files & Folders", allowFirst: state == .notAsked),
                                     settingsUrl: pane("Privacy_FilesAndFolders"), canRequest: state == .notAsked ? true : nil))
        }
        if want("screen-recording") {
            out.append(MacPermission(id: "screen-recording", name: "Screen Recording",
                                     purpose: "Takes a screenshot of a window when you ask the assistant to look at it.",
                                     state: CGPreflightScreenCaptureAccess() ? .on : .off,
                                     howTo: howTo("Privacy & Security → Screen & System Audio Recording"),
                                     settingsUrl: pane("Privacy_ScreenCapture")))
        }
        if want("paste"), #available(macOS 15.4, *) {
            let state: MacPermission.State = switch NSPasteboard.general.accessBehavior {
            case .alwaysAllow: .on
            case .alwaysDeny: .off
            case .ask: .asks
            default: .notAsked
            }
            out.append(MacPermission(id: "paste", name: "Paste from other apps",
                                     purpose: "Reads the clipboard when you ask, or add it to a Quick Ask. macOS asks the first time.",
                                     state: state,
                                     howTo: "System Settings → Privacy & Security → Paste from Other Apps → KrewBot: Allow, Ask or Deny.",
                                     settingsUrl: pane("Privacy_Pasteboard")))
        }
        if want("notifications") {
            let notes: MacPermission.State = switch await UNUserNotificationCenter.current().notificationSettings().authorizationStatus {
            case .authorized, .provisional, .ephemeral: .on
            case .notDetermined: .notAsked
            default: .off
            }
            out.append(MacPermission(id: "notifications", name: "Notifications",
                                     purpose: "Tells you when an approval is waiting, and the assistant's alerts. Asked when the first one goes out.",
                                     state: notes,
                                     howTo: (notes == .notAsked ? "Allow it here the first time. After that: " : "")
                                         + "System Settings → Notifications → KrewBot → Allow notifications: on to allow, off to stop.",
                                     settingsUrl: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(Bundle.main.bundleIdentifier ?? "com.krewbot.mac")",
                                     canRequest: notes == .notAsked ? true : nil))
        }
        if want("keychain-browsers") {
            // Asked once, then remembered by KrewBot (BrowserKeys): the switch turns it on (macOS asks now) or off.
            let state = await withCheckedContinuation { c in DispatchQueue.global().async { c.resume(returning: BrowserKeys.shared.state()) } }
            out.append(MacPermission(id: "keychain-browsers", name: "Keychain: browsers' Safe Storage",
                                     purpose: "Reads the key to a browser's cookies (Chrome, Arc, Brave or Edge) so your assistant's browser can use your logins.",
                                     state: state,
                                     detail: state == .notAsked ? "macOS asks once, the first time it's needed; KrewBot remembers your answer." : nil,
                                     howTo: "The switch here: on asks macOS for Chrome's key now (choose Allow), off stops KrewBot using it. KrewBot keeps the answer, so macOS doesn't ask again. If Chrome's key changes, turn it off and on.",
                                     canToggle: true))
        }
        if want("local-network") {
            out.append(MacPermission(id: "local-network", name: "Local Network",
                                     purpose: "Reaches KrewBot on another machine on your network (when this Mac connects to one).",
                                     state: .unknown, detail: "macOS doesn't tell apps; it asks the first time it's needed.",
                                     howTo: "System Settings → Privacy & Security → Local Network → KrewBot: on to allow, off to stop (listed once macOS has asked).",
                                     settingsUrl: privacy))
        }
        if want("login-item") {
            let status = SMAppService.mainApp.status
            let login: MacPermission.State = switch status {
            case .enabled: .on
            case .notFound: .unknown
            default: .off
            }
            out.append(MacPermission(id: "login-item", name: "Start at login", purpose: "Starts KrewBot when you log in, so the assistant is always there.",
                                     state: login,
                                     detail: status == .requiresApproval ? "Waiting for you to allow it in Login Items." : nil,
                                     howTo: "This switch, or System Settings → General → Login Items & Extensions → KrewBot.",
                                     settingsUrl: "x-apple.systempreferences:com.apple.LoginItems-Settings.extension", canToggle: true))
        }
        return out
    }

    /// Whether a Mac tool may go ahead without macOS prompting (design §13). An Automation target that isn't
    /// running can't say: it's started hidden (the tool would start it anyway) and asked again.
    static func granted(_ kind: String) async -> Bool {
        switch kind {
        case "contacts", "calendars", "reminders": return appleState(kind) == .on
        case "screen-recording": return CGPreflightScreenCaptureAccess()
        default:
            guard let a = automation.first(where: { $0.id == kind }) else { return true }
            var status = await Task.detached { determine(a.bundle, ask: false) }.value
            if status == OSStatus(procNotFound) {
                await launchHidden(a.bundle)
                for _ in 0..<30 where status == OSStatus(procNotFound) {
                    try? await Task.sleep(for: .milliseconds(100))
                    status = await Task.detached { determine(a.bundle, ask: false) }.value
                }
            }
            return status == noErr
        }
    }

    /// Tapping a row (or Allow / Open Mac Settings on a card): macOS's own prompt when it never asked,
    /// otherwise the place where it's changed, with the helper beside it saying what to do there.
    static func open(_ id: String, requestApple: (String) async -> Bool) async {
        let current = await read(ids: [id]).first
        let request = current?.canRequest == true
        let url = current?.settingsUrl.flatMap(URL.init(string:))
        let helper = { if current?.state != .on { PermissionHelper.show(id, name: current?.name ?? id, url: url) } }
        switch id {
        case "accessibility", "screen-recording":
            // The pane first, then macOS's ask: its prompt comes up over System Settings (asked before, Settings covered it).
            // The ask also adds KrewBot to the list, switched off; Screen Recording's state stays CGPreflight's.
            await PermissionHelper.openSettings(url)
            helper()
            if id == "accessibility" {
                let prompt = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
                _ = AXIsProcessTrustedWithOptions([prompt: true] as CFDictionary)
            } else if current?.state != .on {
                _ = CGRequestScreenCaptureAccess()
            }
            return
        case "chrome-debugging":
            // As the server does it (design §14): the page can't be opened as a plain URL.
            _ = try? await Process.output("/usr/bin/osascript", [
                "-e", #"tell application "Google Chrome" to activate"#,
                "-e", #"tell application "Google Chrome" to open location "\#(chromeInspect)""#,
            ])
            return
        case "contacts" where request: _ = await requestApple("apple_contacts"); return
        case "calendars" where request: _ = await requestApple("apple_calendar"); return
        case "reminders" where request: _ = await requestApple("apple_reminders"); return
        case "notifications" where request:
            _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
            return
        case "login-item":
            SMAppService.openSystemSettingsLoginItems()
            helper()
            return
        case _ where request && FolderAccess.folders.contains { $0.id == id }:
            await withCheckedContinuation { c in DispatchQueue.global().async { FolderAccess.shared.ask(id); c.resume() } }
            return
        default:
            if request, let a = automation.first(where: { $0.id == id }) {
                // macOS asks only while the app runs: start it hidden first.
                await launchHidden(a.bundle)
                _ = await Task.detached { determine(a.bundle, ask: true) }.value
                return
            }
        }
        await PermissionHelper.openSettings(url)
        helper()
    }

    /// The ones KrewBot switches itself: Start at login.
    static func set(_ id: String, on: Bool) {
        if id == "login-item" { LoginItem.set(on) }
    }

    // MARK: Reading each one without asking

    /// In a fresh process: this app's own AXIsProcessTrusted() stays stale after the user turns it on (§14).
    private static func accessibility() async -> MacPermission.State {
        guard let out = try? await Process.output("/usr/bin/osascript", ["-l", "JavaScript", "-e",
            #"ObjC.import("ApplicationServices"); $.AXIsProcessTrusted() ? "yes" : "no""#], timeout: 5) else { return .unknown }
        return out == "yes" ? .on : .off
    }

    /// Chrome keeps the switch in its Local State (devtools.remote_debugging.user-enabled), read even while
    /// Chrome is closed; failing that, a DevToolsActivePort file says it's on while Chrome runs.
    private static func chromeDebugging() -> (MacPermission.State, String?) {
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Google/Chrome")
        if let data = try? Data(contentsOf: dir.appendingPathComponent("Local State")),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let devtools = json["devtools"] as? [String: Any]
            let on = (devtools?["remote_debugging"] as? [String: Any])?["user-enabled"] as? Bool ?? false
            return on ? (.on, nil) : (.off, nil)
        }
        if FileManager.default.fileExists(atPath: dir.appendingPathComponent("DevToolsActivePort").path) { return (.on, nil) }
        return (.unknown, "KrewBot can't read Chrome's settings.")
    }

    /// A folder macOS guards until Full Disk Access: listing it works only with it (and never prompts).
    private static func fullDiskAccess() -> MacPermission.State {
        let home = FileManager.default.homeDirectoryForCurrentUser
        for folder in ["Library/Safari", "Library/Mail", "Library/Messages"] {
            let path = home.appendingPathComponent(folder).path
            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: path, isDirectory: &isDir), isDir.boolValue else { continue }
            return (try? FileManager.default.contentsOfDirectory(atPath: path)) != nil ? .on : .off
        }
        return .unknown
    }

    private static func appleState(_ id: String) -> MacPermission.State {
        if id == "contacts" {
            switch CNContactStore.authorizationStatus(for: .contacts) {
            case .authorized, .limited: return .on
            case .notDetermined: return .notAsked
            default: return .off
            }
        }
        switch EKEventStore.authorizationStatus(for: id == "calendars" ? .event : .reminder) {
        case .fullAccess: return .on
        case .notDetermined: return .notAsked
        default: return .off
        }
    }

    private static func automationState(_ bundle: String) async -> MacPermission.State {
        // It can wait on the target app: off the main actor.
        switch await Task.detached(operation: { determine(bundle, ask: false) }).value {
        case noErr: .on
        case OSStatus(errAEEventNotPermitted): .off
        case OSStatus(errAEEventWouldRequireUserConsent): .notAsked
        default: .unknown // procNotFound: the app isn't running
        }
    }

    nonisolated private static func determine(_ bundle: String, ask: Bool) -> OSStatus {
        var target = AEAddressDesc()
        let id = Array(bundle.utf8)
        guard AECreateDesc(typeApplicationBundleID, id, id.count, &target) == noErr else { return OSStatus(procNotFound) }
        defer { AEDisposeDesc(&target) }
        return AEDeterminePermissionToAutomateTarget(&target, typeWildCard, typeWildCard, ask)
    }

    /// Starts an app in the background, hidden, without bringing it forward (checked on this Mac: a target
    /// that answered procNotFound then answers its real state, still without a prompt).
    private static func launchHidden(_ bundle: String) async {
        guard NSRunningApplication.runningApplications(withBundleIdentifier: bundle).isEmpty,
              let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) else { return }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        config.hides = true
        config.addsToRecentItems = false
        _ = try? await NSWorkspace.shared.openApplication(at: url, configuration: config)
    }
}
