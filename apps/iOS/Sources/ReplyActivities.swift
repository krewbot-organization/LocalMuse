import ActivityKit
import LocalMuseCore
import UIKit

/// One face for this assistant. Reconnects discover work even when no local activity survived.
@MainActor
final class ReplyActivities {
    typealias Live = Activity<ReplyAttributes>
    private weak var session: Session?
    private var refresh: Task<Void, Never>?
    private var listeners: [String: Task<Void, Never>] = [:]
    private var legacy = false
    private var dismissed = false
    private var observed: Live?

    init(session: Session) { self.session = session }
    deinit {
        refresh?.cancel()
        for task in listeners.values { task.cancel() }
    }

    private var current: [Live] {
        Live.activities.filter { $0.attributes.serverId == session?.credentials.serverId }
    }

    func start(_ message: Message) {
        dismissed = false
        // Start synchronously so locking during the lookup doesn't prevent the request.
        if legacy || current.isEmpty { request(chatId: message.chatId, messageId: message.id) }
        reconcile(chat: nil)
    }

    private func request(chatId: String, messageId: String) {
        guard ActivityAuthorizationInfo().areActivitiesEnabled, let session,
              UIApplication.shared.applicationState == .active,
              !current.contains(where: { $0.attributes.messageId == messageId }) else { return }
        let attributes = ReplyAttributes(serverId: session.credentials.serverId, chatId: chatId,
                                         messageId: messageId, started: Date(),
                                         assistantName: session.info?.assistantName ?? session.credentials.name,
                                         avatarColor: session.avatarColor)
        let content = ActivityContent(state: ReplyAttributes.ContentState(phase: "working"), staleDate: nil)
        do {
            follow(try Live.request(attributes: attributes, content: content, pushType: session.pushAddress == nil ? nil : .token))
        } catch {
            if session.pushAddress != nil, let local = try? Live.request(attributes: attributes, content: content, pushType: nil) {
                follow(local)
            }
        }
    }

    func reconcile(chat: String?) {
        refresh?.cancel()
        refresh = Task { [weak self] in
            guard let self, let session else { return }
            let lives = current
            for id in Array(listeners.keys) where !lives.contains(where: { $0.id == id }) {
                listeners.removeValue(forKey: id)?.cancel()
            }
            if observed?.activityState == .dismissed { dismissed = true; observed = nil }
            do {
                let work = try await session.ongoingWork(address: address(lives.first?.pushToken))
                try Task.checkCancellation()
                legacy = false
                guard let chatId = work.chatId else {
                    dismissed = false
                    observed = nil
                    for live in lives { await end(live) }
                    return
                }
                if let live = lives.first {
                    follow(live)
                    for extra in lives.dropFirst() { await end(extra) }
                } else if !dismissed {
                    request(chatId: chatId, messageId: UUID().uuidString)
                }
            } catch ConnectionError.rpc(-32601, _) {
                guard !Task.isCancelled else { return }
                legacy = true
                for live in lives where chat == nil || live.attributes.chatId == chat {
                    follow(live)
                    let a = live.attributes
                    let phase = await session.replyPhase(a.messageId, chatId: a.chatId, address: address(live.pushToken))
                    guard !Task.isCancelled else { return }
                    if phase == "inactive" { await end(live) }
                    else if let phase { await live.update(ActivityContent(state: .init(phase: phase), staleDate: nil)) }
                }
            } catch { /* Retry on the next session change. */ }
        }
    }

    private func end(_ live: Live) async {
        listeners.removeValue(forKey: live.id)?.cancel()
        await live.end(nil, dismissalPolicy: .immediate)
    }

    private func follow(_ live: Live) {
        observed = live
        guard listeners[live.id] == nil else { return }
        listeners[live.id] = Task { [weak self] in
            for await _ in live.pushTokenUpdates {
                guard !Task.isCancelled else { return }
                self?.reconcile(chat: nil)
            }
        }
    }

    private func address(_ token: Data?) -> PushTokenParams? {
        guard let token, let a = session?.pushAddress else { return nil }
        return PushTokenParams(token: token.map { String(format: "%02x", $0) }.joined(),
                               environment: a.environment, topic: a.topic)
    }
}
