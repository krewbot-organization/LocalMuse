// Local notifications shared by both apps: alerts from the server (a scheduled task finished, something
// urgent from the check-in) and, on the iPhone, reminders scheduled locally from each reminder's
// upcoming fire times so they fire exactly (design §12). Tapping one opens its chat.
import LocalMuseCore
import UserNotifications
import SwiftUI

/// Which assistant a notification is from, with several paired: a tap switches to it first, its id keeps its
/// notifications apart from the others' (and its reminders in step with its own schedules only), and `name`, when
/// set (the apps set it once there are several), is shown on it.
public struct NotificationSource: Equatable, Sendable {
    public var id: String
    public var name: String?
    public init(id: String, name: String?) {
        self.id = id
        self.name = name
    }

    func apply(to content: UNMutableNotificationContent) {
        content.userInfo[NotificationKeys.assistant] = id
        content.threadIdentifier = id
        if let name { content.subtitle = name }
    }
}

public enum LocalNotifications {
    /// Reminders from before several assistants (no source): any sync replaces them.
    private static let reminderPrefix = "reminder-"
    private static func reminderPrefix(_ source: NotificationSource?) -> String {
        source.map { "reminder@\($0.id)/" } ?? reminderPrefix
    }
    /// A notification's id, kept apart per assistant (approval ids, for one, are each assistant's own).
    private static func identifier(_ id: String, _ source: NotificationSource?) -> String {
        source.map { "\($0.id)/\(id)" } ?? id
    }

    public static func alert(_ a: LocalMuseCore.Alert, from source: NotificationSource? = nil) { deliver(alertRequest(a, from: source)) }

    static func alertRequest(_ a: LocalMuseCore.Alert, from source: NotificationSource? = nil) -> UNNotificationRequest {
        let content = UNMutableNotificationContent()
        content.title = a.title
        content.body = a.body
        content.sound = .default
        content.userInfo = ["chatId": a.chatId].merging(a.browserId.map { ["browserId": $0] } ?? [:]) { $1 }
            .merging(a.friendId.map { ["friendId": $0] } ?? [:]) { $1 }
        source?.apply(to: content)
        return UNNotificationRequest(identifier: identifier("alert-\(a.messageId ?? UUID().uuidString)", source), content: content, trigger: nil)
    }

    /// An approval waiting (the Mac, once per new one), still waiting (4 h) or expiring today, on either device;
    /// tapping it opens the approval's chat.
    public static func approval(_ a: Approval, reminder reason: ReminderReason? = nil, from source: NotificationSource? = nil) {
        deliver(approvalRequest(a, reminder: reason, from: source))
    }

    static func approvalRequest(_ a: Approval, reminder reason: ReminderReason?, from source: NotificationSource? = nil) -> UNNotificationRequest {
        let content = UNMutableNotificationContent()
        // Said by what it's for (the body), not its number.
        content.title = switch reason {
        case nil: "Approval needed"
        case .expiryDay: "An approval expires today"
        case .fourHours, .unknown: "An approval is still waiting"
        }
        content.body = a.action
        content.sound = .default
        content.userInfo = ["chatId": a.chatId]
        source?.apply(to: content)
        return UNNotificationRequest(identifier: identifier("approval-\(a.id)\(reason.map { "-\($0.rawValue)" } ?? "")", source),
                                     content: content, trigger: nil)
    }

    /// The iPhone: the app was suspended before a message got through. Tapping it sends it again.
    public static func unsent(chatId: String, from source: NotificationSource? = nil) { deliver(unsentRequest(chatId: chatId, from: source)) }

    static func unsentRequest(chatId: String, from source: NotificationSource? = nil) -> UNNotificationRequest {
        let content = UNMutableNotificationContent()
        content.body = "Your message wasn't sent. Tap to send."
        content.sound = .default
        content.userInfo = ["chatId": chatId, "unsent": true]
        source?.apply(to: content)
        return UNNotificationRequest(identifier: identifier("unsent", source), content: content, trigger: nil)
    }

    /// Background delivery never initiates a permission prompt.
    public static func deliver(_ request: UNNotificationRequest) {
        Task {
            let center = UNUserNotificationCenter.current()
            guard await center.notificationSettings().authorizationStatus != .notDetermined else { return }
            try? await center.add(request)
        }
    }

    /// How one asked for from another device went ("Remind me on my Mac"): delivered; asking (never asked:
    /// macOS asks now, and it shows once allowed); off (said no, then or before).
    public enum AskedDelivery: Equatable { case delivered, asking, off }
    /// While macOS's question is up: every one asked meanwhile, each delivered once it's allowed.
    @MainActor static var waitingForPermission: [UNNotificationRequest]?

    /// As `deliver`, for one asked for from another device, saying how it went (that device says why). Never waits
    /// for the person to answer macOS's question.
    @MainActor
    public static func deliverUnlessOff(_ request: UNNotificationRequest, status: () async -> UNAuthorizationStatus = {
        await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }) async -> AskedDelivery {
        switch await status() {
        case .denied:
            return .off
        case .notDetermined:
            guard waitingForPermission == nil else {
                waitingForPermission?.append(request)
                return .asking
            }
            waitingForPermission = [request]
            Task { @MainActor in
                let center = UNUserNotificationCenter.current()
                let allowed = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) == true
                let waiting = waitingForPermission ?? []
                waitingForPermission = nil
                if allowed { for r in waiting { try? await center.add(r) } }
            }
            return .asking
        default:
            try? await UNUserNotificationCenter.current().add(request)
            return .delivered
        }
    }

    /// Makes the pending reminder notifications of one assistant (`source`) match its schedules: one per upcoming fire
    /// time of each active reminder (iOS keeps at most 64 pending, so the soonest win; `limit` shares them out between
    /// several assistants). The other assistants' reminders are left alone; ones from before several are replaced.
    public static func syncReminders(_ schedules: [Schedule], from source: NotificationSource? = nil, limit: Int = 60, now: Date = Date()) async {
        let center = UNUserNotificationCenter.current()
        let wanted = reminderRequests(schedules, from: source, now: now, limit: limit)
        let mine = reminderPrefix(source)
        let pending = await center.pendingNotificationRequests().map(\.identifier).filter { $0.hasPrefix(mine) || $0.hasPrefix(reminderPrefix) }
        let wantedIds = Set(wanted.map(\.identifier))
        center.removePendingNotificationRequests(withIdentifiers: pending.filter { !wantedIds.contains($0) })
        for r in wanted where !pending.contains(r.identifier) { try? await center.add(r) }
    }

    /// Forgetting an assistant: its pending reminders go.
    public static func removeReminders(from source: NotificationSource) async {
        let center = UNUserNotificationCenter.current()
        let prefix = reminderPrefix(source)
        center.removePendingNotificationRequests(withIdentifiers: await center.pendingNotificationRequests().map(\.identifier).filter { $0.hasPrefix(prefix) })
    }

    static func reminderRequests(_ schedules: [Schedule], from source: NotificationSource? = nil, now: Date, limit: Int = 60) -> [UNNotificationRequest] {
        let times = schedules
            .filter { $0.kind == .reminder && !$0.paused }
            .flatMap { s in s.upcoming.map { (s, $0) } }
            .filter { $0.1.date > now }
            .sorted { $0.1 < $1.1 }
            .prefix(limit)
        return times.map { s, at in
            let content = UNMutableNotificationContent()
            content.title = s.title
            if let prompt = s.prompt, !prompt.isEmpty { content.body = prompt }
            content.sound = .default
            content.userInfo = ["chatId": s.chatId]
            source?.apply(to: content)
            let parts = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: at.date)
            return UNNotificationRequest(identifier: "\(reminderPrefix(source))\(s.id)-\(at)", content: content,
                                         trigger: UNCalendarNotificationTrigger(dateMatching: parts, repeats: false))
        }
    }
}

/// Shows notifications while the app is open and turns a tap into "open this chat".
public final class NotificationRouter: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {
    public static let shared = NotificationRouter()

    /// Called on the main thread after a tap left its action in `AppActions` (the Mac brings its main window
    /// forward: it may be closed while the app runs in the menu bar).
    @MainActor public var onOpen: (() -> Void)?

    /// Install before the app finishes launching: a tap that launched the app is delivered then, and only to a
    /// delegate already set.
    public func install() { UNUserNotificationCenter.current().delegate = self }

    // The completion-handler forms, each handler called on the main thread: iOS calls these on a background
    // queue, and its handler for a tap updates the app's snapshot in UIKit, which aborts off the main thread
    // (the `async` forms return there: a tap that launched the app crashed it).
    public func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                       withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        DispatchQueue.main.async { completionHandler([.banner, .sound, .list]) }
    }

    public func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                       withCompletionHandler completionHandler: @escaping () -> Void) {
        let request = response.notification.request
        tapped(request.content.userInfo, isPush: request.trigger is UNPushNotificationTrigger, then: completionHandler)
    }

    /// The push keys, to check a push's signed alert again when it's tapped: set where the relay delivers pushes
    /// (the published iPhone app); a self-built app's pushes come straight from its own server.
    public var pushStore: RelayPushStore?

    /// A tap on a notification with this `userInfo` (from `LocalNotifications`, the Mac's reminders or the
    /// notification service extension): its action for RootView, which carries it out once the main chat is known
    /// (also when the tap launched the app), then `done`, both on the main thread. A notification without a chat
    /// opens the app as it is.
    func tapped(_ info: [AnyHashable: Any], isPush: Bool = false, then done: @escaping () -> Void) {
        // A push acts only on what its signed alert says: the relay can skip the extension (or it ran out of time).
        let info = isPush ? pushStore.map { SignedAlert.content(info, store: $0).userInfo } ?? info : info
        let action = AppAction(notification: info)
        let assistant = (info[NotificationKeys.assistant] as? String).flatMap { $0.isEmpty ? nil : $0 }
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                // From one of several assistants: the app switches to it first (AssistantList), where RootView runs it.
                if let action { AppActions.shared.pending = action }
                if let assistant { AppActions.shared.pendingAssistant = assistant }
                self.onOpen?()
            }
            done()
        }
    }

    /// `tapped(_:then:)`, awaited.
    func tapped(_ info: [AnyHashable: Any], isPush: Bool = false) async {
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in tapped(info, isPush: isPush) { c.resume() } }
    }
}

/// Only a new capability on an already synchronized device can offer notifications.
struct NotificationOffer: View {
    let session: Session
    @AppStorage("krewbot.notificationOfferDismissed") private var dismissed = false
    private var testOffer: Bool {
        #if DEBUG
        UITestServer.credentials() != nil && ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_NOTIFICATION"] == "1"
        #else
        false
        #endif
    }
    @State private var show = false

    private var sources: Set<String>? {
        guard session.isConnected else { return nil }
        var ids = Set(session.schedules.filter { !$0.paused }.map(\.id))
        ids.formUnion(session.trackingItems.filter { $0.state == .open }.map(\.id))
        ids.formUnion(session.accounts.filter { $0.status == .ok }.map(\.id))
        ids.formUnion(session.connectors.filter { $0.enabled && $0.status == .ok }.map(\.id))
        return ids
    }

    var body: some View {
        Group {
            if show && (!dismissed || testOffer) {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Want a heads-up when something needs your attention?")
                    HStack {
                        Button("Enable notifications") {
                            show = false
                            guard !testOffer else { return }
                            dismissed = true
                            Task {
                                _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
                            }
                        }
                        .buttonStyle(MusePrimaryButtonStyle())
                        Button("Not now") { show = false; if !testOffer { dismissed = true } }
                    }
                }
                .padding(14)
                .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 18))
                .padding(.top, 10)
            }
        }
        .onChange(of: sources) { before, after in
            guard !dismissed || testOffer, let before, let after, !after.isSubset(of: before) else { return }
            if testOffer { show = true; return }
            Task { show = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus == .notDetermined }
        }
    }
}
