// The notification service extension (design §16): an alert the relay pushed for the published app arrives as
// "New activity in KrewBot" (the relay's fixed text) with `sealed`, the real alert sealed to this phone's push key for that assistant.
// It opens it with the keys in the Keychain group it shares with the app, and shows the title and body only when
// the assistant it's paired with signed it for this phone, recently (SignedAlert, contract C3); a tap opens the
// chat (switching first to that assistant, when the phone has several). Otherwise (no key yet, another key, a bad or old signature, too slow) the phone shows the fixed text.
import LocalMuseCore
import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
    private var handler: ((UNNotificationContent) -> Void)?
    private var fallback: UNNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        handler = contentHandler
        fallback = request.content
        guard let content = request.content.mutableCopy() as? UNMutableNotificationContent else { return contentHandler(request.content) }
        let opened = SignedAlert.content(content.userInfo, store: KeychainRelayPushStore(accessGroup: PushKey.sharedAccessGroup()))
        if let title = opened.title, let body = opened.body {
            content.title = title
            content.body = body
            // Several assistants on this phone: which one it's from, and each one's alerts grouped together.
            if let subtitle = opened.subtitle { content.subtitle = subtitle }
            if let thread = opened.thread { content.threadIdentifier = thread }
        }
        // `sealed` stays: the app checks it again when it's tapped (this extension may not have run).
        var info = opened.userInfo
        if let sealed = request.content.userInfo["sealed"] { info["sealed"] = sealed }
        content.userInfo = info
        handler = nil
        contentHandler(content)
    }

    /// Out of time: the fixed text the relay sent.
    override func serviceExtensionTimeWillExpire() {
        if let handler, let fallback { handler(fallback) }
        handler = nil
    }
}
