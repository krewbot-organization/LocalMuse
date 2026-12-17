import ActivityKit
import LocalMuseCore
import UIKit

/// A separate activity token for each accepted message. Never replace the device's alert token.
@MainActor
final class ReplyActivities {
    typealias Live = Activity<ReplyAttributes>
    private weak var session: Session?
    private var listeners: [String: Task<Void, Never>] = [:]

    init(session: Session) { self.session = session }
    deinit { for task in listeners.values { task.cancel() } }

    func start(_ message: Message) {
        // A lock during the first status lookup would prevent ActivityKit from starting.
        guard ActivityAuthorizationInfo().areActivitiesEnabled, let session,
              UIApplication.shared.applicationState == .active,
              !Live.activities.contains(where: { $0.attributes.messageId == message.id && $0.attributes.serverId == session.credentials.serverId })
        else { return }
        let attributes = ReplyAttributes(serverId: session.credentials.serverId, chatId: message.chatId,
                                         messageId: message.id, started: Date(),
                                         assistantName: session.info?.assistantName ?? session.credentials.name,
                                         avatarColor: session.avatarColor)
        let content = ActivityContent(state: ReplyAttributes.ContentState(phase: "working"), staleDate: Date().addingTimeInterval(120))
        do {
            let live = try Live.request(attributes: attributes, content: content, pushType: session.pushAddress == nil ? nil : .token)
            follow(live)
        } catch {
            // Local progress still works when ActivityKit refuses a push token.
            if session.pushAddress != nil, let local = try? Live.request(attributes: attributes, content: content, pushType: nil) {
                follow(local)
            }
        }
    }

    func reconcile(chat: String?) {
        guard let session else { return }
        let current = Live.activities
        for id in Array(listeners.keys) where !current.contains(where: { $0.id == id }) {
            listeners.removeValue(forKey: id)?.cancel()
        }
        for live in current where live.attributes.serverId == session.credentials.serverId &&
            (chat == nil || live.attributes.chatId == chat) {
            follow(live)
        }
    }

    private func follow(_ live: Live) {
        listeners[live.id]?.cancel()
        listeners[live.id] = Task { [weak self] in
            await self?.refresh(live, token: live.pushToken)
            guard !Task.isCancelled, self?.session?.pushAddress != nil else { return }
            for await token in live.pushTokenUpdates {
                guard !Task.isCancelled else { return }
                await self?.refresh(live, token: token)
            }
        }
    }

    private func refresh(_ live: Live, token: Data?) async {
        guard let session else { return }
        let address = token.flatMap { data -> PushTokenParams? in
            guard let a = session.pushAddress else { return nil }
            return PushTokenParams(token: data.map { String(format: "%02x", $0) }.joined(),
                                   environment: a.environment, topic: a.topic)
        }
        let phase = await session.replyPhase(live.attributes.messageId, chatId: live.attributes.chatId, address: address)
        guard !Task.isCancelled else { return }
        if phase == "inactive" {
            listeners.removeValue(forKey: live.id)?.cancel()
            await live.end(nil, dismissalPolicy: .immediate)
        } else if let phase {
            // A confirmed unchanged phase also renews the stale deadline after resume.
            await live.update(ActivityContent(state: .init(phase: phase), staleDate: Date().addingTimeInterval(120)))
        }
    }
}
