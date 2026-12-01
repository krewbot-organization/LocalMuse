// The outbox (decision of 2026-11-12, "outbox"): a message sent while the assistant is connecting, waking,
// dozing or offline waits here, in memory, and goes out in order as soon as the session connects. From the
// person's side a wake is transparent: the message shows at once ("sending"), Muse shows she's typing, and
// the reply is just a little slower. Each message waits at most `outboxTimeout` (60 s) from when it was sent;
// then it's "Not delivered" with Retry (a fresh 60 s) or Delete. An error that means pairing again fails the
// whole queue at once.
//
// Exactly once: every message carries its own `clientMsgId`, and the server's messages.send returns the
// first message for an id it already has (no second turn), so a send that may have reached the server is
// simply sent again with the same id.
//
// After a relaunch, a self-hosted assistant's unsent text comes back as the chat's composer draft (kept in
// `draftStore`, UserDefaults, per server and chat), never sent by itself. A hosted assistant's messages still
// sending (waiting while it wakes) are saved whole (cloud D122): after a relaunch they show as sending again and
// go out once it's up, with the same `clientMsgId`, so each is sent once.
import Foundation

/// A message in the outbox, shown in its chat after the real messages.
public struct OutgoingMessage: Identifiable, Equatable, Sendable {
    public enum Status: Equatable, Sendable {
        case sending
        /// Not delivered (timed out, refused, or the device needs pairing again): `reason` says why.
        case failed(reason: String)
    }

    /// The `clientMsgId` it's sent with.
    public let id: String
    public let chatId: String
    public let text: String
    public let attachments: [Attachment]
    public let createdAt: Date
    public internal(set) var status: Status
    /// The person's message, kept across a relaunch (D122): what's sent again.
    struct Saved: Codable {
        let id: String
        let chatId: String
        let text: String
        let attachments: [Attachment]
        let createdAt: Date
    }

    /// Bumped by Retry: a deadline set for an earlier try doesn't fail this one.
    var attempt = 0
    /// A send call is under way.
    var inFlight = false
    /// Its deadline passed while a send was under way: it fails if that send doesn't get through (U6).
    var overdue = false
    /// It failed because this device needs pairing again: the app offers Pair, not Retry (U6).
    public internal(set) var needsPairing = false
    /// Sent to a hosted assistant: while sending, it's kept whole across a relaunch (D122).
    var hosted = false

    /// How it shows in the chat: the person's own message.
    public var message: Message {
        let files = attachments.map {
            Part.attachment(AttachmentPart(attachmentId: $0.id, name: $0.name, mime: $0.mime, size: $0.size, kind: $0.kind))
        }
        return Message(id: "outbox-\(id)", chatId: chatId, author: .user, createdAt: Int64(createdAt.timeIntervalSince1970 * 1000),
                       status: .complete, parts: files + (text.isEmpty ? [] : [.text(TextPart(text: text))]), error: nil)
    }

    public var isSending: Bool { status == .sending }

    /// Not sent for the monthly limit (D96): sending again can't work before the reset, so it isn't offered (UX-23).
    public var isMonthlyLimit: Bool {
        if case .failed(let reason) = status { return reason.hasPrefix(RelayError.monthlyLimitPrefix) }
        return false
    }
}

extension Session {
    /// D70: why a hosted assistant's message wasn't sent when its wake failed.
    public static let couldntStartText = "Couldn't start your assistant. Try again."

    /// The wake's own reason when it's final (the monthly limit, a full device kind), otherwise "Couldn't start
    /// your assistant".
    func wakeFailure(_ e: ConnectionError) -> String {
        e.stopsRetrying ? describe(e) : Self.couldntStartText
    }

    /// Some message is still on its way (the iPhone keeps trying in the background, D70).
    public var hasSending: Bool { outbox.values.contains { $0.contains(where: \.isSending) } }

    /// Every message in the outbox, sending or not delivered.
    public var outboxIds: Set<String> { Set(outbox.values.flatMap { $0.map(\.id) }) }

    /// "Tap to send" (D70): a chat's messages that weren't sent go out again.
    public func retryUnsent(in chatId: String) {
        for item in outbox[chatId] ?? [] where !item.isSending && !item.needsPairing { retry(item.id, in: chatId) }
    }
}

extension Session {
    /// What the person sends from a chat's composer: shown at once, sent now if connected, otherwise as soon
    /// as the session connects (sending wakes a dozing assistant and retries an offline one).
    public func enqueue(_ text: String, in chatId: String, attachments: [Attachment] = []) {
        var item = OutgoingMessage(id: UUID().uuidString, chatId: chatId, text: text, attachments: attachments, createdAt: Date(), status: .sending,
                                   hosted: isHosted)
        if case .offline(let e) = state, e.needsPairing {
            item.status = .failed(reason: describe(e))
            item.needsPairing = true
        }
        outbox[chatId, default: []].append(item)
        outboxChanged()
        guard item.isSending else { return }
        armDeadline(item)
        deliver()
    }

    /// "Retry" on a message that wasn't delivered: back in the outbox with a fresh deadline.
    public func retry(_ id: String, in chatId: String) {
        guard let i = outbox[chatId]?.firstIndex(where: { $0.id == id }), outbox[chatId]![i].status != .sending else { return }
        outbox[chatId]![i].status = .sending
        outbox[chatId]![i].attempt += 1
        outbox[chatId]![i].overdue = false
        outbox[chatId]![i].needsPairing = false
        let item = outbox[chatId]![i]
        outboxChanged()
        if case .offline(let e) = state, e.needsPairing { return failOutbox(describe(e)) }
        armDeadline(item)
        deliver()
    }

    /// Deletes a message from the outbox (one that wasn't delivered, or is still waiting).
    public func discard(_ id: String, in chatId: String) {
        outbox[chatId]?.removeAll { $0.id == id }
        if outbox[chatId]?.isEmpty == true { outbox[chatId] = nil }
        outboxChanged()
    }

    /// A message of this chat is waiting to go out (Muse shows she's typing meanwhile).
    public func isSending(in chatId: String) -> Bool { outbox[chatId]?.contains(where: \.isSending) ?? false }

    /// Send what's waiting now if connected; otherwise connect (waking a dozing assistant).
    func deliver() {
        guard state == .connected, let c = connection else {
            switch state {
            case .dozing: wake()
            case .offline(let e) where !e.needsPairing: retryNow() // now, not after the backoff
            default: break // connecting: it's sent once connected
            }
            return
        }
        for chatId in outbox.keys where !draining.contains(chatId) { drain(chatId, over: c) }
    }

    /// Sends a chat's waiting messages one at a time, in order, while this connection lasts.
    private func drain(_ chatId: String, over c: Connection) {
        draining.insert(chatId)
        Task {
            defer { draining.remove(chatId) }
            while state == .connected, connection === c,
                  let item = outbox[chatId]?.first(where: { $0.isSending && !$0.inFlight }) {
                setInFlight(item.id, chatId, true)
                do {
                    let m = try await c.send(chatId, text: item.text, attachmentIds: item.attachments.map(\.id), clientMsgId: item.id)
                    discard(item.id, in: chatId) // delivered, even if its deadline passed meanwhile
                    upsert(m)
                } catch ConnectionError.rpc(_, let message) {
                    // The server said no: sending it again as it is won't help.
                    setInFlight(item.id, chatId, false)
                    fail(item.id, chatId, reason: message)
                } catch {
                    // The connection went: the next connection sends it again (with the same id, so once), unless its
                    // deadline passed while this send was under way.
                    setInFlight(item.id, chatId, false)
                    if outbox[chatId]?.first(where: { $0.id == item.id })?.overdue == true { failUnreachable(item.id, chatId) }
                    return
                }
            }
        }
    }

    private func setInFlight(_ id: String, _ chatId: String, _ on: Bool) {
        guard let i = outbox[chatId]?.firstIndex(where: { $0.id == id }) else { return }
        outbox[chatId]![i].inFlight = on
    }

    private func fail(_ id: String, _ chatId: String, reason: String, needsPairing: Bool = false) {
        guard let i = outbox[chatId]?.firstIndex(where: { $0.id == id }) else { return }
        outbox[chatId]![i].status = .failed(reason: reason)
        outbox[chatId]![i].needsPairing = needsPairing
        outboxChanged() // not sent: no longer goes out by itself after a relaunch (D122)
    }

    private func failUnreachable(_ id: String, _ chatId: String) {
        fail(id, chatId, reason: isHosted ? Self.couldntStartText : "\(info?.assistantName ?? credentials.name) couldn't be reached.")
    }

    /// After `outboxTimeout` it's "Not delivered", but not while a send is under way: that one may still get
    /// through (it's failed if it doesn't).
    private func armDeadline(_ item: OutgoingMessage, hosted: Bool? = nil) {
        // A hosted assistant's message waits as long as its wake may (D70: until the gateway answers).
        let (id, chatId, attempt) = (item.id, item.chatId, item.attempt)
        let timeout = (hosted ?? isHosted) ? max(outboxTimeout, hostedWakeGrace) : outboxTimeout
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
            guard let self, let i = self.outbox[chatId]?.firstIndex(where: { $0.id == id }),
                  self.outbox[chatId]![i].attempt == attempt, self.outbox[chatId]![i].isSending else { return }
            // The Mac is asleep: it waits for it to wake (sleep Q4), with a fresh deadline from then.
            if self.macAsleep { return self.armDeadline(self.outbox[chatId]![i]) }
            if self.outbox[chatId]![i].inFlight {
                self.outbox[chatId]![i].overdue = true
                return
            }
            self.failUnreachable(id, chatId)
        }
    }

    /// The device needs pairing again: nothing waiting can go out.
    func failOutbox(_ reason: String) {
        for (chatId, items) in outbox {
            for item in items where item.isSending { fail(item.id, chatId, reason: reason, needsPairing: true) }
        }
    }

    /// Nothing waiting will go out by itself (a wake that failed): each says why, with Retry. A send under way may
    /// still get through: it's failed only if it doesn't (as a deadline does).
    func failSending(_ reason: String) {
        for (chatId, items) in outbox {
            for item in items where item.isSending {
                if item.inFlight { overdue(item.id, chatId) } else { fail(item.id, chatId, reason: reason) }
            }
        }
    }

    private func overdue(_ id: String, _ chatId: String) {
        guard let i = outbox[chatId]?.firstIndex(where: { $0.id == id }) else { return }
        outbox[chatId]![i].overdue = true
    }

    /// The server has a user message of ours: it's delivered, so it leaves the outbox now rather than showing
    /// twice. By its `clientMsgId`, whatever the item's state (a send cut off by a dropped connection whose
    /// message the reload then brought showed twice, 2026-12-01); an older server's, by a send under way with
    /// the same text.
    func outboxSaw(_ m: Message) {
        guard m.author == .user, let items = outbox[m.chatId] else { return }
        let mine = m.clientMsgId.flatMap { id in items.firstIndex { $0.id == id } }
        guard let i = mine ?? items.firstIndex(where: { $0.inFlight && $0.text == m.text }) else { return }
        let id = outbox[m.chatId]![i].id
        discard(id, in: m.chatId)
    }

    // MARK: - unsent text across launches

    private var draftKey: String { "LocalMuse.unsent.\(credentials.serverId)" }
    /// A hosted assistant's messages still sending (D122), whole.
    private var savedKey: String { "LocalMuse.sending.\(credentials.serverId)" }
    /// What each chat's message box held, not sent yet.
    private var typedKey: String { "LocalMuse.typed.\(credentials.serverId)" }
    /// How many attachments each chat's outbox held, which don't survive a relaunch.
    private var attachmentsKey: String { "LocalMuse.unsentAttachments.\(credentials.serverId)" }
    /// Every key above, for forgetting the assistant.
    var unsentKeys: [String] { [draftKey, savedKey, typedKey, attachmentsKey] }

    /// On launch: last run's messages still sending to a hosted assistant are sending again (D122): they go out
    /// once it's up. Other unsent messages become composer drafts (never sent by themselves); their attachments
    /// don't come back: the chat says how many to add again (U6).
    func restoreUnsent() {
        if let data = draftStore?.data(forKey: savedKey), let saved = try? JSONDecoder().decode([OutgoingMessage.Saved].self, from: data) {
            for m in saved {
                let item = OutgoingMessage(id: m.id, chatId: m.chatId, text: m.text, attachments: m.attachments, createdAt: m.createdAt,
                                           status: .sending, hosted: true)
                outbox[m.chatId, default: []].append(item)
                armDeadline(item, hosted: true)
            }
        }
        typedDrafts = draftStore?.dictionary(forKey: typedKey) as? [String: String] ?? [:]
        if let dropped = draftStore?.dictionary(forKey: attachmentsKey) as? [String: Int] {
            droppedAttachments = dropped.filter { $0.value > 0 }
            draftStore?.removeObject(forKey: attachmentsKey)
        }
        guard let saved = draftStore?.dictionary(forKey: draftKey) as? [String: String], !saved.isEmpty else { return }
        for (chatId, text) in saved {
            let draft = [drafts[chatId], text].compactMap { $0 }.joined(separator: "\n\n")
            drafts[chatId] = draft
            restoredDrafts[chatId] = draft
        }
    }

    /// What's typed in a chat's message box and not sent: a beta tester lost a draft each time they left the chat
    /// (B8, 2026-11-25). The composer starts from it and writes every change back; sending clears it.
    public func typed(in chatId: String) -> String { typedDrafts[chatId] ?? "" }

    public func setTyped(_ text: String, in chatId: String) {
        let kept = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : text
        guard typedDrafts[chatId] != kept else { return }
        typedDrafts[chatId] = kept
        if typedDrafts.isEmpty { draftStore?.removeObject(forKey: typedKey) } else { draftStore?.set(typedDrafts, forKey: typedKey) }
    }

    /// The chat has said its dropped attachments: forget them.
    public func dismissDroppedAttachments(in chatId: String) {
        droppedAttachments[chatId] = nil
    }

    /// A restored draft a composer has taken is the composer's now.
    func draftsChanged() {
        let still = restoredDrafts.filter { drafts[$0.key] == $0.value }
        guard still != restoredDrafts else { return }
        restoredDrafts = still
        saveUnsent()
    }

    private func outboxChanged() { saveUnsent() }

    /// Keeps a hosted assistant's messages still sending whole (D122), and the text of every other message still
    /// in the outbox (and restored drafts not yet taken).
    private func saveUnsent() {
        guard let draftStore else { return }
        let resent = { (m: OutgoingMessage) in m.hosted && m.isSending }
        let saved = outbox.values.flatMap { $0.filter(resent) }.sorted { $0.createdAt < $1.createdAt }
            .map { OutgoingMessage.Saved(id: $0.id, chatId: $0.chatId, text: $0.text, attachments: $0.attachments, createdAt: $0.createdAt) }
        if saved.isEmpty { draftStore.removeObject(forKey: savedKey) } else { draftStore.set(try? JSONEncoder().encode(saved), forKey: savedKey) }
        var out = restoredDrafts
        for (chatId, all) in outbox {
            let items = all.filter { !resent($0) }
            let text = items.map(\.text).filter { !$0.isEmpty }.joined(separator: "\n\n")
            guard !text.isEmpty else { continue }
            out[chatId] = [out[chatId], text].compactMap { $0 }.joined(separator: "\n\n")
        }
        if out.isEmpty { draftStore.removeObject(forKey: draftKey) } else { draftStore.set(out, forKey: draftKey) }
        let files = outbox.mapValues { $0.filter { !resent($0) }.reduce(0) { $0 + $1.attachments.count } }.filter { $0.value > 0 }
        if files.isEmpty { draftStore.removeObject(forKey: attachmentsKey) } else { draftStore.set(files, forKey: attachmentsKey) }
    }
}
