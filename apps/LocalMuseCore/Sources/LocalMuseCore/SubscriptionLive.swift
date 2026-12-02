// KrewBot Cloud's subscription shown live (D200, the owner: "the subscription page needs to be refreshed live"):
// Settings → Account's subscription rows, the hosted assistants' subscription state (account/status, D197) and the
// Delete account check (D198) update without leaving the page. StoreKit's own changes (Transaction.updates, the
// renewal setting) are read as they come; the App Store's Manage subscription sheet closing and the app coming back
// to the front read StoreKit again. The cloud hears of a change from Apple's notification a few seconds after the
// device does, so after one the account's status is read now and a couple of times shortly after, then left (no
// polling).
import Foundation

@MainActor
public final class SubscriptionLive {
    public static let shared = SubscriptionLive(
        readStore: { await CloudSubscription.shared.reload() },
        readStatus: { try? await KrewBotAccount.shared.refresh() },
        signedIn: { KrewBotAccount.shared.signedIn })

    /// After a change: the account's status read again this long after it (the cloud's notification lands meanwhile).
    var followUps: [Duration] = [.seconds(4), .seconds(15)]
    let readStore: () async -> Void
    let readStatus: () async -> Void
    let signedIn: () -> Bool
    private var following: Task<Void, Never>?
    private var lastForeground: Date?

    init(readStore: @escaping () async -> Void, readStatus: @escaping () async -> Void, signedIn: @escaping () -> Bool) {
        self.readStore = readStore
        self.readStatus = readStatus
        self.signedIn = signedIn
    }

    /// StoreKit told of a change (it's read already): the cloud's view of it, now and shortly after.
    public func storeChanged() { follow(readingStore: false) }

    /// The Manage subscription sheet closed: whatever was changed there, read from StoreKit and the cloud.
    public func sheetClosed() { follow(readingStore: true) }

    /// The app (or the page) is back in front: read once (not again within a few seconds: several views ask).
    public func foreground(now: Date = Date()) {
        if let last = lastForeground, now.timeIntervalSince(last) < 5 { return }
        lastForeground = now
        Task {
            await readStore()
            if signedIn() { await readStatus() }
        }
    }

    /// The status now and at each follow-up; a newer change starts over.
    private func follow(readingStore: Bool) {
        following?.cancel()
        let delays = followUps
        following = Task {
            if readingStore { await readStore() }
            guard signedIn() else { return }
            await readStatus()
            var waited = Duration.zero
            for d in delays {
                try? await Task.sleep(for: d - waited)
                if Task.isCancelled { return }
                waited = d
                await readStatus()
            }
        }
    }
}
