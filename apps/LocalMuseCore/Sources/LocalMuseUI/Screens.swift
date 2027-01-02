import CoreImage.CIFilterBuiltins
import LocalMuseCore
import QuickLook
import AuthenticationServices
import SwiftUI

// MARK: - Approvals (design §9)

struct ApprovalCard: View {
    let session: Session
    let approval: Approval
    var compact = false
    private var busy: Bool { session.requests.pending.contains(.approval(approval.id)) }
    @State private var error: String?
    /// A friend answer's draft, edited: Send sends exactly this text (friends.md).
    @State private var text: String?

    var body: some View {
        MuseChatCard(title: approval.status == .pending ? (FriendCard.title(tool: approval.tool) ?? (approval.draft != nil ? "Send this answer?" : "Okay to go ahead?")) : "Request \(approval.status.rawValue)",
                     symbol: "hand.raised.fill", tint: MuseTheme.coral, done: approval.status != .pending && !Self.offersTryAgain(approval, workers: session.workers),
                     receipt: "\(Self.verdict(approval.status))\(approval.expiredReason.map { " (\($0))" } ?? ""): \(approval.action)",
                     receiptSymbol: approval.status == .approved || approval.status == .used ? "checkmark.circle.fill" : "xmark.circle") {
            Text(approval.action)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(MuseTheme.canvas, in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
            // Outside the action's box: that text is the page's, this is the assistant's.
            if let says = approval.saysLine {
                Label { Text(verbatim: says).fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: "text.bubble") }
                    .font(.callout)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("approval.says")
            }
            if approval.status == .pending, let draft = approval.draft {
                TextField("Answer", text: Binding(get: { text ?? draft }, set: { text = $0 }), axis: .vertical)
                    .lineLimit(2...10)
                    .textFieldStyle(MuseFieldStyle())
                    .accessibilityLabel("Answer to send")
                    .disabled(busy)
                // The drafting session found nothing (or failed): say so, rather than an empty field to puzzle over.
                if draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text == nil {
                    Text("Your assistant couldn't draft an answer. Write one to send, or don't send: they'll hear you couldn't answer.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
            if approval.status == .pending {
                if let label = approval.kindLabel {
                    Label(label, systemImage: approval.critical == true ? "lock.shield" : "tag")
                        .font(.caption).foregroundStyle(.secondary)
                        .accessibilityIdentifier("approval.kind")
                }
                if approval.offersFullAccess == true, !session.isGuestHere {
                    Text(approval.tool == "use_file"
                         ? "Use this file copies only this file into the assistant's workspace. Full access lets it work anywhere your account can, until you turn it off in Settings."
                         : "Allow runs only this command outside the sandbox. Full access lets the assistant work anywhere your account can, until you turn it off in Settings.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                // One card (permissions model of 2026-11-15): Allow once / Always allow / Don't allow. Ask-only
                // actions have no Always; nothing here asks for the passcode.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 10) { buttons }
                    VStack(alignment: .leading, spacing: 8) { buttons }
                }
                .disabled(busy || !session.isConnected)
                HStack {
                    if busy { ProgressView().controlSize(.small) }
                    Spacer()
                    if !compact {
                        Text("Expires \(approval.expiresAt.date, style: .relative)").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .disabled(busy || !session.isConnected)
                if approval.offersAlways == true {
                    if let warning = approval.alwaysWarning {
                        Label("Always allow: \(warning)", systemImage: "exclamationmark.triangle")
                            .font(.caption2).foregroundStyle(MuseTheme.danger).fixedSize(horizontal: false, vertical: true)
                    }
                    Text(approval.kind == "connection"
                         ? "Always allow sets this to Always in Settings → Connections, where you can put it back to Ask."
                         : "\(alwaysLabel) stops asking for this. You can put it back to Ask in Settings → Privacy & Security.")
                        .font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                if let details = approval.offersDetails, !details.isEmpty {
                    Text("Always send these details to any site: \(ListFormatter.localizedString(byJoining: details)) go in forms on any site without asking, when the form asks for nothing else and opts you in to nothing. You can take them back in Settings → Privacy & Security.")
                        .font(.caption2).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
            if Self.offersTryAgain(approval, workers: session.workers) {
                // Its page closed before the user decided: the agent can redo that step and ask again.
                Text("Its page closed before you decided. Try again asks the assistant to open the page again and ask you anew.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                HStack {
                    Button("Try again", systemImage: "arrow.clockwise") { retry() }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .accessibilityIdentifier("approval.retry")
                    if busy { ProgressView().controlSize(.small) }
                }
                .disabled(busy || !session.isConnected)
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
    }

    /// An expired card whose page closed: Try again, once (the server says).
    static func offersTryAgain(_ a: Approval, workers: [Worker] = []) -> Bool {
        guard a.status == .expired, a.offersRetry == true else { return false }
        guard let owner = workers.first(where: { $0.id == a.chatId }) else { return true }
        return owner.unended || owner.scheduleId != nil
    }

    private func retry() {
        session.requests.run(.approval(approval.id), error: $error) { try await session.retryApproval(approval.id) }
    }

    /// Driving an app : Always for that app alone, which the sandbox then lets it drive.
    private var alwaysLabel: String {
        if let label = approval.alwaysLabel { return label }
        if approval.kind == "control-apps", let app = approval.scope, !app.isEmpty { return "Always for \(app)" }
        return "Always allow"
    }

    @ViewBuilder private var buttons: some View {
        // A crossing of the sandbox (decisions of 2026-11-15): Allow, or Turn on full access; never Always.
        // A friend's drafted answer (friends.md): Send sends the text as edited above.
        // Friends' cards say what approving does (FriendCard): send, add to your chat, always share.
        Button(FriendCard.approve(tool: approval.tool) ?? (approval.draft != nil ? "Send" : approval.tool == "use_file" ? "Use this file" : approval.offersFullAccess == true ? "Allow" : "Allow once")) { decide(true) }
            .buttonStyle(MusePrimaryButtonStyle())
            .disabled(approval.draft.map { !FriendCard.canSend(text ?? $0) } ?? false)
            .accessibilityIdentifier("approval.once")
        // Turning full access on is the owner's on a shared assistant (security review 2026-12-06).
        if approval.offersFullAccess == true, !session.isGuestHere {
            Button("Turn on full access") { decide(true, fullAccess: true) }
                .buttonStyle(MuseSecondaryButtonStyle())
                .accessibilityIdentifier("approval.fullAccess")
        }
        if approval.offersAlways == true {
            Button(alwaysLabel) { decide(true, always: true) }
                .buttonStyle(MuseSecondaryButtonStyle())
                .accessibilityIdentifier("approval.always")
        }
        // A form of the user's details: those details go in forms on any site from now on.
        if approval.offersDetails?.isEmpty == false {
            Button("Always send these details to any site") { decide(true, details: true) }
                .buttonStyle(MuseSecondaryButtonStyle())
                .accessibilityIdentifier("approval.details")
        }
        Button(FriendCard.reject(tool: approval.tool) ?? (approval.draft != nil ? "Don't send" : "Don't allow"), role: .destructive) { decide(false) }
            .buttonStyle(MuseSecondaryButtonStyle())
            .accessibilityIdentifier("approval.reject")
    }

    static func verdict(_ s: Approval.Status) -> String {
        switch s {
        case .approved: "Approved"
        case .used: "Approval used"
        case .rejected: "Rejected"
        case .expired, .unknown: "Expired"
        case .pending: "Waiting"
        }
    }

    private func decide(_ approve: Bool, fullAccess: Bool = false, always: Bool = false, details: Bool = false) {
        let edited = approval.draft == nil || !approve ? nil : (text ?? approval.draft)
        session.requests.run(.approval(approval.id), error: $error) {
            try await session.decide(approval.id, approve: approve, fullAccess: fullAccess, always: always, text: edited, details: details)
        }
    }
}

struct ApprovalsView: View {
    let session: Session
    let openChat: (String) -> Void

    var body: some View {
        Group {
            if session.pendingApprovals.isEmpty {
                MuseEmptyState(title: "Nothing waiting", symbol: "checkmark.shield", detail: "When I need your OK to send, pay or delete something, it shows up here.")
            } else {
                ScrollView {
                    LazyVStack(spacing: 14) {
                        ForEach(session.pendingApprovals) { a in
                            VStack(alignment: .trailing, spacing: 4) {
                                if let title = session.workerName(a) {
                                    Text(title).font(.caption).foregroundStyle(.secondary)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                }
                                ApprovalCard(session: session, approval: a)
                                Button("Open chat") { openChat(a.parentChatId ?? a.chatId) }.buttonStyle(MuseQuietButtonStyle()).font(.caption)
                            }
                        }
                    }
                    .padding(24)
                    .frame(maxWidth: MuseTheme.column)
                    .frame(maxWidth: .infinity)
                }
            }
        }
        .musePage()
        .navigationTitle("Approvals")
    }
}

// MARK: - Devices (design §4)

struct DevicesView: View {
    let session: Session
    let canAddDevices: Bool
    let onUnpair: (() -> Void)?
    @State private var pairing: PairingCode?
    @State private var error: String?
    @State private var confirmRemove: Device?
    private var account: KrewBotAccount { .shared }

    /// This device is a guest on a hosted assistant: no Add device, no Remove; it can leave (Settings).
    private var thisIsGuest: Bool { session.isGuestHere }
    /// A hosted assistant's owner device sees its devices in two parts, the owner's and the guests'.
    private var clients: [Device] {
        #if os(iOS)
        session.devices.filter { !$0.isHost }
        #else
        session.devices
        #endif
    }
    private var owners: [Device] { clients.filter { !$0.isGuest } }
    private var guests: [Device] { clients.filter(\.isGuest) }
    private var split: Bool { session.onHostedAssistant && !thisIsGuest && !guests.isEmpty }

    #if os(macOS)
    static let signInThere = "On your iPhone, open KrewBot and sign in with Apple"
    static let bringIt = "Bring KrewBot to your iPhone"
    #else
    @Environment(\.museAssistants) private var assistants
    @State private var copied = false
    @State private var copying = false
    @State private var request: UUID?
    @State private var invite = false

    private func copyLink() {
        guard session.canInviteHere, !copying else { return }
        let id = UUID(), original = session.credentials
        request = id
        copying = true
        copied = false
        error = nil
        Task {
            defer { if request == id { copying = false } }
            do {
                if let status = try? await session.relayStatus(), let cap = status.maxDevices,
                   cap.isFull(.iphone, among: session.devices) {
                    if request == id { error = cap.fullMessage(inDevices: true) }
                    return
                }
                guard request == id, session.canInviteHere, assistants?.active === session else { return }
                let code = try await session.createPairingCode()
                guard request == id, session.canInviteHere, assistants?.active === session,
                      session.credentials.sameDevice(as: original), code.expiresAt.date > Date() else { return }
                UIPasteboard.general.setItems([["public.utf8-plain-text": code.link]],
                    options: [.localOnly: true, .expirationDate: code.expiresAt.date])
                copied = true
                try? await Task.sleep(for: .seconds(2))
                if request == id { copied = false }
            } catch is PasscodeCancelled {} catch {
                if request == id { self.error = error.localizedDescription }
            }
        }
    }
    #endif

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if !session.thisDeviceIsHost, let onUnpair { AssistantHomeCard(session: session, onUnpair: onUnpair) }
            // This device past the monthly limit, and the list doesn't have it (not loaded, offline): the step is
            // still one tap away (item 9 of the review of 2026-11-16).
            if session.relayNeedsSignIn != nil, !session.devices.contains(where: { session.isThisDevice($0) }) {
                AwayFromHomeRow(session: session).museCard(padding: 14)
            }
            if split {
                Text("Owner devices").font(MuseTheme.headline).accessibilityIdentifier("devices.owners")
                ForEach(owners) { d in row(d) }
                Text("Guests").font(MuseTheme.headline).padding(.top, 6).accessibilityIdentifier("devices.guests")
                Text("They use \(session.info?.assistantName ?? "your assistant") fully: chats, memory and connected apps.")
                    .font(.caption).foregroundStyle(.secondary)
                ForEach(guests) { d in row(d) }
            } else {
                ForEach(clients) { d in row(d) }
            }
            #if os(iOS)
            if canAddDevices && session.canInviteHere {
                Button(copied ? "Link copied" : "Copy pairing link", systemImage: copied ? "checkmark" : "link") {
                    invite = true
                }
                .buttonStyle(MusePrimaryButtonStyle())
                .disabled(copying)
                .accessibilityIdentifier("devices.copy")
                .confirmationDialog("Invite a device to \(AssistantSummary(session: session).name)?", isPresented: $invite, titleVisibility: .visible) {
                    Button("Copy link", action: copyLink)
                } message: {
                    Text("Anyone who uses this link can access this assistant’s chats, memory and connected apps. Share it privately. It works once and expires in five minutes.")
                }
            }
            #else
            if canAddDevices, !thisIsGuest {
                VStack(spacing: 12) {
                    PairingFlow(session: session, pairing: $pairing, error: $error) { begin in
                        Image(systemName: "qrcode").font(.system(size: 28)).foregroundStyle(MuseTheme.glow)
                        if session.onHostedAssistant, account.signedIn {
                            // Hosted: the owner's other devices sign in with Apple; anyone else uses a code.
                            Text(Self.signInThere).font(MuseTheme.headline).multilineTextAlignment(.center)
                            Text("To share with someone, show a code. They sign in with Apple to use it, and you'll see their email.")
                                .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        } else {
                            Text(Self.bringIt).font(MuseTheme.headline)
                        }
                        Button("Add device", systemImage: "plus", action: begin)
                            .buttonStyle(MusePrimaryButtonStyle())
                            .disabled(!session.isConnected)
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(20)
                .background(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous)
                    .strokeBorder(MuseTheme.accent.opacity(0.3), style: StrokeStyle(lineWidth: 1.5, dash: [6, 5])))
            }
            #endif
            if let error { Text(error).foregroundStyle(MuseTheme.danger) }
        }
        .animation(.snappy, value: pairing?.link)
        // A Settings page now (owner, 2026-12-02): from the top, not centered.
        .frame(maxHeight: .infinity, alignment: .top)
        .museCentered(width: 600)
        .navigationTitle("Devices")
        #if os(iOS)
        .onDisappear { request = nil; copying = false; copied = false }
        .onChange(of: session.canInviteHere) { _, allowed in
            if !allowed { request = nil; copying = false; copied = false }
        }
        // A small title over the page, as the other Settings pages (and Muse's) (owner, 2026-12-03).
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .confirmationDialog(confirmTitle, isPresented: .init(get: { confirmRemove != nil }, set: { if !$0 { confirmRemove = nil } }),
                            titleVisibility: .visible) {
            Button("Remove", role: .destructive) {
                guard let d = confirmRemove, canRemove(d) else { return }
                Task {
                    do {
                        try await session.removeDevice(d)
                        if session.isThisDevice(d) { onUnpair?() }
                    } catch { self.error = error.localizedDescription }
                }
            }
        }
    }

    @ViewBuilder private func devicePills(_ d: Device) -> some View {
        if session.isThisDevice(d) { MuseStatusPill(title: "This device", symbol: "location.fill").fixedSize() }
        if d.isHost { MuseStatusPill(title: "Assistant", symbol: "sparkles").fixedSize() }
    }

    private func row(_ d: Device) -> some View {
            HStack(spacing: 14) {
                Image(systemName: d.platform == .iphone ? "iphone" : d.platform == .mac ? "laptopcomputer" : "server.rack")
                    .font(.system(size: 20))
                    .foregroundStyle(MuseTheme.accent)
                    .frame(width: 46, height: 46)
                    .background(MuseTheme.wash, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                    .overlay(alignment: .bottomTrailing) {
                        if shownConnected(d) {
                            Circle().fill(MuseTheme.sage).frame(width: 12, height: 12)
                                .overlay(Circle().strokeBorder(MuseTheme.surface, lineWidth: 2)).offset(x: 3, y: 3)
                                .accessibilityLabel("Connected")
                        }
                    }
                VStack(alignment: .leading, spacing: 3) {
                    // The name, its pills beside it when they fit, else under it (never broken into syllables).
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 6) {
                            Text(session.deviceLabel(d)).font(MuseTheme.headline).lineLimit(1)
                            devicePills(d)
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            Text(session.deviceLabel(d)).font(MuseTheme.headline).lineLimit(1)
                            HStack(spacing: 6) { devicePills(d) }
                        }
                    }
                    if split, d.isGuest {
                        // The guest's Apple email, so the owner knows who it is.
                        Text(d.emailText ?? "No email shared").font(.caption).foregroundStyle(.secondary)
                            .accessibilityIdentifier("devices.guestEmail")
                    }
                    Text(subtitle(d)).font(.caption).foregroundStyle(.secondary)
                    // Its relay key is known (paired with the relay route, or enrolled since): it reaches the
                    // assistant from anywhere; otherwise only directly. This device can't use the relay
                    // (banned, or no App Attest / DeviceCheck): home only (design §4).
                    switch session.awayFromHome(d) {
                    case .homeOnly:
                        // Hosted: no home network to claim (design §4).
                        if !session.onHostedAssistant {
                            Label("Home network only", systemImage: "house")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Text(session.homeOnlyMessage).font(.caption).foregroundStyle(.secondary)
                        // Banned: this device's full ID, for support to review.
                        if session.relayHomeOnlyReason == AttestError.banned.code, let did = session.relayDeviceId {
                            BanReview(id: did)
                        }
                    case .needsSignIn:
                        AwayFromHomeRow(session: session)
                    case .notYet:
                        Label(session.finishesByItselfMessage, systemImage: "clock")
                            .font(.caption).foregroundStyle(.secondary)
                    case .ready:
                        Label("Away from home: ready", systemImage: "globe").font(.caption).foregroundStyle(MuseTheme.sage)
                    case .directOnly:
                        Label("Direct only", systemImage: "house").font(.caption).foregroundStyle(.secondary)
                    case nil:
                        EmptyView()
                    }
                }
                Spacer(minLength: 0)
                // A guest removes no one; it leaves from Settings.
                if canRemove(d) {
                    Button(role: .destructive) { confirmRemove = d } label: {
                        Image(systemName: "trash").font(.callout).foregroundStyle(.secondary).frame(width: 44, height: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Remove \(session.deviceLabel(d))")
                    .accessibilityLabel("Remove \(session.deviceLabel(d))")
                }
            }
            .museCard(padding: 14)
    }

    private func canRemove(_ d: Device) -> Bool {
        #if os(iOS)
        return session.canInviteHere && !d.isHost && !session.isThisDevice(d) && d.joinedVia != "account"
        #else
        return !d.isHost && !thisIsGuest
        #endif
    }

    private var confirmTitle: String {
        guard let d = confirmRemove else { return "" }
        return session.removeTitle(d)
    }

    /// The list is the assistant's last word: while this device can't reach it, no row says "connected".
    private func shownConnected(_ d: Device) -> Bool {
        d.connected && (session.thisDeviceIsHost || session.state == .connected)
    }

    private func subtitle(_ d: Device) -> String {
        var s = "Paired \(d.pairedAt.date.formatted(date: .abbreviated, time: .omitted))"
        if shownConnected(d) { s += " · connected" } else if let seen = d.lastSeenAt { s += " · last seen \(seen.date.formatted(.relative(presentation: .named)))" }
        return s
    }
}

/// Where this device's assistant runs, from what it kept at pairing, so it shows even when that Mac can't be
/// reached, with the way out that always works: forget it here and pair again (decided 2026-11-15). Reachable, it
/// leaves the Mac's list too.
struct AssistantHomeCard: View {
    let session: Session
    let onUnpair: () -> Void
    @State private var confirm = false

    private var name: String { session.devices.first(where: \.isHost).map(session.deviceLabel) ?? session.credentials.name }
    private var status: (String, Color) {
        if session.macAsleep { return ("Asleep", .secondary) }
        if session.isConnected { return ("Connected", MuseTheme.sage) }
        let since = session.unreachableSince.map { " · since \($0.formatted(.relative(presentation: .named)))" } ?? ""
        return ("Can't be reached\(since)", MuseTheme.danger)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 14) {
                Image(systemName: session.isHosted ? "cloud" : "laptopcomputer")
                    .font(.system(size: 20)).foregroundStyle(MuseTheme.accent)
                    .frame(width: 46, height: 46)
                    .background(MuseTheme.wash, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                VStack(alignment: .leading, spacing: 3) {
                    #if os(iOS)
                    Text(AssistantSummary(session: session).name).font(MuseTheme.headline)
                    Text(AssistantSummary(session: session).place).font(.caption).foregroundStyle(.secondary)
                    #else
                    Text("Your assistant runs on").font(.caption).foregroundStyle(.secondary)
                    Text(name).font(MuseTheme.headline)
                    #endif
                    Label(status.0, systemImage: "circle.fill").font(.caption).foregroundStyle(status.1)
                }
            }
            #if os(macOS)
            Button("Forget and pair again", systemImage: "arrow.triangle.2.circlepath", role: .destructive) { confirm = true }
                .buttonStyle(MuseSecondaryButtonStyle())
            #endif
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .museCard(padding: 14)
        #if os(macOS)
        .pairAgainDialog(session, isPresented: $confirm) {
            Task {
                if session.state == .connected, let me = session.devices.first(where: session.isThisDevice) {
                    try? await session.removeDevice(me.id)
                }
                onUnpair()
            }
        }
        #endif
    }
}

/// The "Add device" QR: valid 5 minutes, single use (design §4), with the time it has left.
struct PairingQR: View {
    let code: PairingCode
    /// It ran out (PairingFlow replaces it, or asks).
    var onExpired: () -> Void = {}
    var onCancel: (() -> Void)?

    var body: some View {
        VStack(spacing: 10) {
            if let image = qrImage(code.link) {
                Image(platformImage: image).interpolation(.none).resizable().scaledToFit().frame(width: 200, height: 200)
                    .padding(14)
                    .background(.white, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
                    .shadow(color: MuseTheme.accent.opacity(0.15), radius: 12, y: 4)
            }
            Text("Scan with the KrewBot app on your iPhone.").font(.callout)
            TimelineView(.periodic(from: .now, by: 1)) { context in
                Text("Works once · expires in \(PairingCodeTimer.countdown(until: code.expiresAt.date, now: context.date))")
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    .accessibilityIdentifier("pairing.countdown")
            }
            HStack(spacing: 14) {
                ShareLink(item: code.link) {
                    Label("Share link instead", systemImage: "square.and.arrow.up").frame(minHeight: 44).contentShape(Rectangle())
                }
                if let onCancel {
                    Button(action: onCancel) { Text("Cancel").frame(minWidth: 44, minHeight: 44).contentShape(Rectangle()) }
                        .buttonStyle(.borderless)
                }
            }
            .font(.caption)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical)
        // One wait per code: when it runs out, say so once.
        .task(id: code.link) {
            let left = code.expiresAt.date.timeIntervalSinceNow
            if left > 0 { try? await Task.sleep(nanoseconds: UInt64(left * 1_000_000_000)) }
            guard !Task.isCancelled else { return }
            onExpired()
        }
    }
}

func qrImage(_ string: String) -> PlatformImage? {
    let filter = CIFilter.qrCodeGenerator()
    filter.message = Data(string.utf8)
    filter.correctionLevel = "M"
    guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)),
          let cg = CIContext().createCGImage(output, from: output.extent) else { return nil }
    return PlatformImage(cgImage: cg)
}

// MARK: - Settings (design §6, §7, §9)

/// The model the user picks and its key, as Settings and the first run edit it.
struct ModelChoice {
    var provider: ModelProvider = .claudeSubscription
    var token = ""
    var model = ""
    var fastModel = ""
    /// What answers on a voice call (alpha voiceCalls); empty: the chats' model. Kept only with the same provider.
    var voiceModel = ""
    /// The provider the assistant uses now, already signed in or with its key saved (Settings): choosing another of
    /// its models keeps that token or key, nothing to paste.
    var saved: ModelProvider?
    /// Your model server: its address, and a key typed to replace the saved one (empty: kept).
    var serverURL = ""
    var serverKey = ""
    /// The model server whose models were listed (its Connect succeeded), and those: only then are its models picked.
    var listedServer: String?
    var serverModels: [CatalogModel] = []
    /// The models picked for the providers switched away from: one provider's model ids don't run on another.
    var parked: [ModelProvider: (model: String, fastModel: String)] = [:]

    private(set) var recommended = Set<ModelProvider>()

    var keepsToken: Bool { saved == provider }
    var serverConnected: Bool { listedServer != nil && listedServer == serverURL.trimmingCharacters(in: .whitespaces) }

    /// Another provider's tile: it starts on its own models (seen: Run on this Mac's "test" in the model server's
    /// fields), and this one's come back when it's picked again.
    mutating func pick(_ p: ModelProvider) {
        guard p != provider else { return }
        token = ""
        parked[provider] = (model, fastModel)
        // A key's models are picked for it (ModelProvider.recommendedModels), here and in the first run alike.
        (model, fastModel) = parked[p] ?? p.recommendedModels(from: []).map { ($0.chats, $0.fast) } ?? ("", "")
        provider = p
    }

    /// Only replace provisional defaults. A saved or previously edited choice belongs to the user.
    mutating func recommend(_ list: [CatalogModel], for p: ModelProvider) {
        guard provider == p, !keepsToken, !list.isEmpty, !recommended.contains(p),
              let fallback = p.recommendedModels(from: []), let live = p.recommendedModels(from: list) else { return }
        recommended.insert(p)
        if model == fallback.chats { model = live.chats }
        if fastModel == fallback.fast { fastModel = live.fast }
    }

    var isComplete: Bool {
        // A ChatGPT plan is connected by signing in (that saves it); once it is, another of its models is a choice.
        (provider != .chatgptSubscription || (keepsToken && !model.trimmingCharacters(in: .whitespaces).isEmpty))
            && (!provider.needsToken || token.trimmingCharacters(in: .whitespaces).count >= 10 || keepsToken)
            && !(provider.needsModel && model.trimmingCharacters(in: .whitespaces).isEmpty)
            && (provider != .modelServer || serverConnected)
    }

    /// The voice calls' model to save: it belongs to the provider in use, so another provider starts on its chats' model.
    var voiceModelToSend: String? {
        let v = voiceModel.trimmingCharacters(in: .whitespaces)
        return keepsToken && !v.isEmpty ? v : nil
    }

    func save(to session: Session) async throws {
        let m = model.trimmingCharacters(in: .whitespaces), f = fastModel.trimmingCharacters(in: .whitespaces)
        // Copied from Terminal, a token often comes with a line break in the middle: none belong in a key.
        let key = token.filter { !$0.isWhitespace }
        let send = provider.needsToken && !key.isEmpty ? key : nil
        if provider == .modelServer { try await saveServer(to: session) }
        try await session.setModel(provider, token: send, model: m.isEmpty ? nil : m, fastModel: f.isEmpty ? nil : f, voiceModel: voiceModelToSend)
    }

    /// The model server's address and key, when they changed (the server checks the address).
    func saveServer(to session: Session) async throws {
        let url = serverURL.trimmingCharacters(in: .whitespaces), key = serverKey.filter { !$0.isWhitespace }
        guard await url != session.info?.localModel?.server?.url || !key.isEmpty else { return }
        try await session.setLocalModelServer(url: url, key: key.isEmpty ? nil : key)
    }
}

/// The provider picker, key and model fields (every provider side by side). `storage` says where the key is
/// kept (Session.keyStorageNote), true for where the assistant runs; nil when the screen says it already.
struct ModelFields: View {
    @Binding var choice: ModelChoice
    var storage: String?
    /// Where the provider's model list comes from (the picker); without one, models are typed. Also what
    /// "Sign in with Claude / ChatGPT" talks to.
    var session: Session?
    /// Signed in with a subscription: the server has set the model.
    var onSignedIn: (() -> Void)? = nil
    /// The model menus are shown above, in Settings (the provider in use): not again here.
    var menusAbove = false
    /// The first run's list (FirstRunView): it picks the provider, so only that provider's fields, and a plan's
    /// sign-in starts at once. Settings keeps every provider as tiles.
    var simple = false

    /// Your model server's models, listed by Connect before its address is saved.
    private var listedModels: [CatalogModel]? { choice.provider == .modelServer && choice.serverConnected ? choice.serverModels : nil }

    var body: some View { fields }

    /// The providers this view offers (the local ones only where they can run); none in the first run's list.
    private var providers: [ModelProvider] {
        simple ? [] : ModelProvider.allCases.filter { !$0.isLocal || LocalModelInfo.offers($0, in: session?.info) }
    }

    /// This Mac can't run a model: its tile is greyed, with the reason.
    private var macUnavailable: String? {
        guard let local = session?.info?.localModel, !local.available else { return nil }
        return local.reason ?? "This Mac can't run a model."
    }

    @ViewBuilder private var fields: some View {
        // The providers as tiles with their logos (a plain menu didn't say whose plan or key goes where).
        // Two even columns on the iPhone; on the Mac as many as fit. Every tile the same height, whether its name
        // takes one line or two, so the grid lines up.
        if !providers.isEmpty {
        LazyVGrid(columns: Self.columns, spacing: 8) {
            ForEach(providers, id: \.self) { p in
                Button { choice.pick(p) } label: {
                    HStack(spacing: 8) {
                        ConnectionIcon(id: p.logo, size: 24)
                        Text(p.label).font(.callout).lineLimit(2).multilineTextAlignment(.leading)
                        Spacer(minLength: 0)
                    }
                    .padding(8)
                    .frame(maxWidth: .infinity, minHeight: 52, maxHeight: 52, alignment: .leading)
                    .background(choice.provider == p ? MuseTheme.wash : MuseTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(choice.provider == p ? MuseTheme.accent : MuseTheme.line, lineWidth: choice.provider == p ? 1.5 : 1))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(p == .macLocal && macUnavailable != nil)
                .opacity(p == .macLocal && macUnavailable != nil ? 0.5 : 1)
                .accessibilityLabel(p.label)
                .accessibilityAddTraits(choice.provider == p ? .isSelected : [])
            }
        }
        if providers.contains(.macLocal), let macUnavailable {
            Text("\(ModelProvider.macLocal.label): \(macUnavailable)").font(.caption).foregroundStyle(.secondary)
        }
        }
        if choice.provider == .macLocal, let local = session?.info?.localModel {
            // Picked here (the provider sheet), saved with Save; the page lists them once it's in use.
            if !(menusAbove && choice.keepsToken) {
                LocalModelList(info: local, selected: choice.model) { choice.model = $0 }
            }
        } else if choice.provider == .modelServer, let session {
            ModelServerFields(session: session, url: $choice.serverURL, key: $choice.serverKey) { choice.listedServer = $0; choice.serverModels = $1 }
        }
        if choice.provider.signsIn, let session {
            // A subscription connects by signing in; the Claude token can still be pasted (a Mac without a browser).
            SignInPanel(session: session, provider: choice.provider, onSignedIn: onSignedIn, startsAtOnce: simple).id(choice.provider)
            if choice.provider == .claudeSubscription {
                DisclosureGroup("Or paste a token from `claude setup-token`") {
                    museSecureField("Paste a token", text: $choice.token)
                }
                .font(.callout)
            }
        } else if choice.provider.needsToken {
            museSecureField(choice.provider == .claudeSubscription ? "Paste a token" : "Paste an API key", text: $choice.token)
        }
        if menusAbove && choice.keepsToken {
            // Shown above, next to "Now using".
        } else if choice.provider.picksFromList, !choice.provider.signsIn || choice.keepsToken {
            // Anthropic's models from a menu: with a Claude subscription once it's signed in, so Opus is a pick
            // rather than a settings.json edit. A ChatGPT plan's the same, once signed in.
            ModelMenu(session: session, provider: choice.provider, title: "Chats", model: $choice.model,
                      defaultModel: choice.provider == .claudeSubscription ? session?.info?.model.engineDefault : choice.provider.defaultModel,
                      defaultNote: choice.provider == .claudeSubscription ? "Claude Code picks" : nil,
                      offersDefault: choice.provider.offersDefaultModel, onCatalog: { choice.recommend($1, for: $0) })
            ModelMenu(session: session, provider: choice.provider, title: "Check-ins, Feed and titles", model: $choice.fastModel,
                      defaultModel: choice.provider.fastModelDefault(chats: choice.model), defaultNote: nil)
        } else if !choice.provider.signsIn && choice.provider != .macLocal && (choice.provider != .modelServer || choice.serverConnected) {
            // A model server's models once it's connected and has listed them; its list is asked again then.
            Group {
                ModelSearchField(session: session, provider: choice.provider, model: $choice.model,
                                 placeholder: choice.provider.defaultModel.map { "Model for chats (default \($0))" } ?? "Model for chats, e.g. gpt-5 or vendor/model",
                                 listed: listedModels, onCatalog: { choice.recommend($1, for: $0) })
                ModelSearchField(session: session, provider: choice.provider, model: $choice.fastModel,
                                 placeholder: "Model for check-ins, Feed and titles (optional)", listed: listedModels)
            }
            .id(choice.provider == .modelServer ? choice.listedServer : nil)
        }
        if choice.provider == .opencodeFree {
            // The limit in plain view, as on the first run's row; the small note under it says the rest.
            Text(ModelProvider.freeModelsLimit).font(.callout).fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("settings.model.freeLimit")
        }
        if let note = choice.provider == .claudeSubscription
            ? (session == nil ? "\(Self.setupTokenHint) " : "") + "Using a subscription in third-party apps is at your own risk under Anthropic's terms."
            : choice.provider == .chatgptSubscription
            ? "A ChatGPT Plus or Pro plan. Using it in third-party apps is at your own risk under OpenAI's terms."
            : choice.provider == .opencodeFree ? ModelProvider.freeModelsNote
            : choice.provider == .macLocal ? LocalModelInfo.privacyNote
            : storage {
            // Markdown, so `claude setup-token` shows as code rather than with its backticks.
            Text(LocalizedStringKey(note)).font(.caption).foregroundStyle(.secondary)
        }
    }
}

extension ModelFields {
    static var columns: [GridItem] {
        #if os(iOS)
        [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)]
        #else
        [GridItem(.adaptive(minimum: 132), spacing: 8)]
        #endif
    }

    /// Where the Claude subscription's token comes from: a phone has no Terminal.
    static var setupTokenHint: String {
        #if os(iOS)
        "Claude subscription: on a computer with Claude Code, run `claude setup-token` in Terminal, then paste the token here."
        #else
        "Claude subscription: run `claude setup-token` in Terminal and paste the result."
        #endif
    }
}

extension Session {
    /// Where the model's plan or key (and other secrets) are kept, said truthfully for where the assistant runs
    /// This Mac's Keychain, the Keychain of the Mac running it, or encrypted on its server.
    var keyStorageNote: String {
        if thisDeviceIsHost { return "Your plan or key stays on this Mac, in the Keychain, and is never given to the assistant." }
        switch info?.headless {
        case false?: return "Your plan or key is kept in the Keychain of the Mac running KrewBot, and never given to the assistant."
        case true?: return "Your plan or key is kept encrypted on the server running \(info?.assistantName ?? "your assistant"), never in its settings, and never given to the assistant."
        case nil: return "Your plan or key is kept where your assistant runs, never in its settings, and never given to the assistant."
        }
    }

    /// The same for a vault entry.
    var vaultStorageNote: String {
        if thisDeviceIsHost { return "Kept in this Mac's Keychain. It isn't shown again after saving." }
        switch info?.headless {
        case false?: return "Kept in the Keychain of the Mac running KrewBot. It isn't shown again after saving."
        default: return "Kept encrypted where your assistant runs. It isn't shown again after saving."
        }
    }
}

/// A model from a provider's short list (Anthropic's; a ChatGPT plan's), or the default. A model saved before that isn't on the list
/// (typed into settings.json) stays a choice, so opening Settings never changes it.
struct ModelMenu: View {
    let session: Session?
    let provider: ModelProvider
    let title: String
    @Binding var model: String
    /// The model used when none is chosen, by ID; or `defaultNote` when the engine picks.
    let defaultModel: String?
    let defaultNote: String?
    /// Whether Default is a choice (not on a ChatGPT plan's chats: it always names a model).
    var offersDefault = true
    /// What Default is called when it isn't a model of its own ("Same as chats", for voice calls).
    var defaultText: String? = nil
    var onCatalog: ((ModelProvider, [CatalogModel]) -> Void)?
    @State private var catalog: [CatalogModel] = []

    private func name(_ id: String) -> String { catalog.first { $0.id == id }?.name ?? ModelProvider.displayName(id) }

    /// "Claude Sonnet 5.5 (default)"; "Default (Claude Code picks)" while it isn't known (before the first reply).
    private var defaultLabel: String {
        if let defaultText { return defaultText }
        if let id = defaultModel { return "\(name(id)) (default)" }
        if let note = defaultNote { return "Default (\(note))" }
        return "Default"
    }

    var body: some View {
        Picker(title, selection: $model) {
            if offersDefault { Text(defaultLabel).tag("") }
            ForEach(catalog) { m in Text(m.name).tag(m.id) }
            let current = model.trimmingCharacters(in: .whitespaces)
            if !current.isEmpty, !catalog.contains(where: { $0.id == current }) { Text(current).tag(model) }
        }
        .accessibilityIdentifier("model.menu.\(title)")
        .task(id: provider) {
            let list = await session?.listModels(provider) ?? []
            guard !Task.isCancelled else { return }
            catalog = list
            onCatalog?(provider, list)
        }
    }
}

/// A model's ID, typed or found by name in the provider's list (OpenRouter's, decision of 2026-11-13): typing
/// shows the matching models, and picking one fills in its ID. A provider with no list keeps the plain field.
/// Each model shows the flags of where it runs (decision of 2026-11-13): from the list (OpenCode), asked for the
/// models on screen (OpenRouter), or the provider's own (one company's service).
struct ModelSearchField: View {
    let session: Session?
    let provider: ModelProvider
    @Binding var model: String
    let placeholder: String
    /// Settings saves a pick at once (a listed model tapped, or an ID typed and Return); the provider sheet doesn't.
    var onPick: ((String) -> Void)? = nil
    /// Models already listed (your model server's, at an address not saved yet) instead of asking the server.
    var listed: [CatalogModel]? = nil
    var onCatalog: ((ModelProvider, [CatalogModel]) -> Void)?
    @State private var catalog: [CatalogModel] = []
    /// OpenRouter models' hosting, by ID, asked as they come on screen.
    @State private var hosting: [String: ModelHosting] = [:]

    private func countries(_ m: CatalogModel) -> [String]? { m.hostedIn ?? hosting[m.id]?.countries ?? provider.hostedIn }
    /// The models on screen whose hosting is still to ask (OpenRouter only).
    private var toAsk: [String] {
        guard provider == .openrouter else { return [] }
        return (matches + (picked.map { [$0] } ?? [])).map(\.id).filter { hosting[$0] == nil }
    }

    private var trimmed: String { model.trimmingCharacters(in: .whitespaces) }
    private var picked: CatalogModel? { catalog.first { $0.id == trimmed } }
    private var matches: [CatalogModel] {
        guard picked == nil else { return [] }
        // A short list (OpenCode's free models) shows whole until something's typed; a long one waits for a search.
        if trimmed.isEmpty { return catalog.count <= 15 ? catalog : [] }
        let words = trimmed.lowercased().split(separator: " ")
        return Array(catalog.filter { m in
            let hay = "\(m.name) \(m.id)".lowercased()
            return words.allSatisfy { hay.contains($0) }
        }.prefix(8))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            museTextField(catalog.isEmpty ? placeholder : "\(placeholder): search \(catalog.count) models", text: $model)
                .onSubmit { onPick?(trimmed) }
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
            if let picked {
                HStack(spacing: 6) {
                    Label(picked.name, systemImage: "checkmark.circle.fill")
                        .font(.caption).foregroundStyle(.secondary)
                    if let c = countries(picked) { HostFlags(countries: c) }
                    if let privacy = picked.privacy { PrivacyTag(privacy: privacy) }
                }
                if let note = picked.privacy?.note { Text(note).font(.caption2).foregroundStyle(.secondary) }
                if let hosts = hosting[picked.id]?.hosts, hosts.count > 1 {
                    Text(HostFlags.hostsLine(hosts)).font(.caption2).foregroundStyle(.secondary)
                }
            } else if catalog.isEmpty, let c = provider.hostedIn {
                HStack(spacing: 4) {
                    Text("Runs in").font(.caption2).foregroundStyle(.secondary)
                    HostFlags(countries: c)
                }
            }
            ForEach(matches) { m in
                Button {
                    model = m.id
                    onPick?(m.id)
                } label: {
                    HStack(spacing: 8) {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(m.name).font(.callout)
                            Text(m.id).font(.caption).foregroundStyle(.secondary)
                            if let note = m.privacy?.note { Text(note).font(.caption2).foregroundStyle(.secondary) }
                        }
                        Spacer(minLength: 0)
                        if let c = countries(m) { HostFlags(countries: c) }
                        if let privacy = m.privacy { PrivacyTag(privacy: privacy) }
                        if m.free, provider != .opencodeFree { // every one of those is free
                            Text("Free").font(.caption2.weight(.semibold))
                                .padding(.horizontal, 6).padding(.vertical, 2)
                                .background(MuseTheme.wash, in: Capsule())
                        }
                    }
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .task(id: provider) {
            hosting = [:]
            if let listed { catalog = listed; return }
            let list = await session?.listModels(provider) ?? []
            guard !Task.isCancelled else { return }
            catalog = list
            onCatalog?(provider, list)
        }
        .task(id: toAsk) {
            guard let session else { return }
            for id in toAsk {
                guard let h = await session.modelHosting(provider, model: id), !Task.isCancelled else { continue }
                hosting[id] = h
            }
        }
    }
}

/// The flags of the countries a model may run in ("EU" is the EU's flag), named in full for VoiceOver and on
/// hover. Nothing when no country is known.
struct HostFlags: View {
    let countries: [String]

    var body: some View {
        if !countries.isEmpty {
            Text(countries.map(Self.flag).joined(separator: " "))
                .font(.caption)
                .fixedSize()
                .help("Runs in \(Self.names(countries))")
                .accessibilityLabel("Runs in \(Self.names(countries))")
        }
    }

    /// A two-letter code as its flag (regional indicator letters).
    static func flag(_ code: String) -> String {
        String(String.UnicodeScalarView(code.uppercased().unicodeScalars.compactMap { Unicode.Scalar(127_397 + $0.value) }))
    }

    static func name(_ code: String) -> String {
        code == "EU" ? "the EU" : Locale.current.localizedString(forRegionCode: code) ?? code
    }

    static func names(_ codes: [String]) -> String {
        ListFormatter.localizedString(byJoining: codes.map(name))
    }

    /// "Through DeepInfra (United States), Moonshot AI (Singapore), Unlisted": an OpenRouter model's hosts.
    static func hostsLine(_ hosts: [ModelHosting.Host]) -> String {
        "Through " + hosts.map { h in h.countries.isEmpty ? h.name : "\(h.name) (\(names(h.countries)))" }.joined(separator: ", ")
    }
}

/// Whether a model's provider keeps what it's sent (decision of 2026-11-13: free models listed with this).
struct PrivacyTag: View {
    let privacy: CatalogModel.Privacy

    var body: some View {
        let tint = privacy.keepsData ? Color.orange : MuseTheme.sage
        Label(privacy.keepsData ? "Keeps your data" : "Keeps nothing",
              systemImage: privacy.keepsData ? "exclamationmark.triangle.fill" : "lock.fill")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(tint.opacity(0.14), in: Capsule())
            .fixedSize()
    }
}

/// A plain field on a rounded surface, with a hairline border (the first run, the vault's forms). Its title
/// is a placeholder that disappears as you type; a grouped Form would show it beside the text on the Mac.
/// A text field whose words sit inside the box as its placeholder, wherever it is. In a grouped Form on the Mac,
/// SwiftUI otherwise shows a field's title as a label beside it and leaves the field itself almost no room, so
/// there was nowhere to click or paste (the Claude token in Settings, 2026-11-14).
func museTextField(_ placeholder: String, text: Binding<String>) -> some View {
    TextField(text: text, prompt: Text(placeholder)) { Text(placeholder) }.labelsHidden()
}

/// The same, for keys, tokens and passwords.
func museSecureField(_ placeholder: String, text: Binding<String>) -> some View {
    SecureField(text: text, prompt: Text(placeholder)) { Text(placeholder) }.labelsHidden()
}

struct MuseFieldStyle: TextFieldStyle {
    // swiftlint:disable:next identifier_name
    func _body(configuration: TextField<Self._Label>) -> some View {
        configuration
            .textFieldStyle(.plain)
            .padding(.horizontal, 12).padding(.vertical, 9)
            .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous).strokeBorder(MuseTheme.line))
    }
}

/// Mail and calendar accounts over IMAP/SMTP and CalDAV (design §10). Gmail, Google Calendar and Outlook
/// connect through Composio as apps (2026-11-15), in Settings → Connections.
struct AccountsCard: View {
    let session: Session
    @State private var addingMail = false
    @State private var confirmRemove: Account?
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(session.accounts) { a in
                HStack {
                    Image(systemName: "envelope").foregroundStyle(MuseTheme.accent)
                    VStack(alignment: .leading) {
                        Text(a.email)
                        if a.status == .needsReconnect {
                            Text("The password stopped working: remove it and connect again")
                                .font(.caption).foregroundStyle(MuseTheme.danger)
                        }
                    }
                    Spacer()
                    Button(role: .destructive) { confirmRemove = a } label: { Image(systemName: "trash").museIconTarget() }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("Remove \(a.email)")
                }
            }
            Button("Connect iCloud, Yahoo or other mail", systemImage: "plus") { addingMail = true }
                .buttonStyle(MuseSecondaryButtonStyle())
                .disabled(!session.isConnected)
            Text("Gmail, Google Calendar and Outlook: Settings → Connections → See all.")
                .font(.caption).foregroundStyle(.secondary)
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .sheet(isPresented: $addingMail) { MailAccountForm(session: session) }
        .confirmationDialog("Remove \(confirmRemove?.email ?? "")?", isPresented: .init(get: { confirmRemove != nil }, set: { if !$0 { confirmRemove = nil } }), titleVisibility: .visible) {
            Button("Remove", role: .destructive) {
                if let a = confirmRemove { run { try await session.removeAccount(a.id) } }
            }
        } message: {
            Text("The assistant stops reading this account's mail and calendar.")
        }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        error = nil
        Task {
            do { try await work() } catch is PasscodeCancelled {} catch { self.error = error.localizedDescription }
        }
    }
}

/// Mail and calendar over IMAP/SMTP and CalDAV with an app password (decisions of 2026-11-08): a provider
/// with known servers, or "Other" with the servers typed in. The server checks the login before saving.
struct MailAccountForm: View {
    let session: Session
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    /// A preset id or "other".
    @State private var provider: String
    /// The providers it offers; one means a form for just that service (a setup card's).
    private let choices: [String]
    @State private var email = ""
    @State private var password = ""
    @State private var username = ""
    @State private var imapHost = ""
    @State private var imapPort = "993"
    @State private var smtpHost = ""
    @State private var smtpPort = "465"
    @State private var caldav = ""
    @State private var working = false
    @State private var error: String?

    private var preset: MailPreset? { MailPreset.all.first { $0.id == provider } }

    static let allChoices = ["icloud", "yahoo", "other"]

    /// `provider`: the tab to start on (a preset id or "other"); `choices`: the tabs.
    init(session: Session, provider: String = MailPreset.all[0].id, choices: [String] = MailAccountForm.allChoices) {
        self.session = session
        self.choices = choices
        _provider = State(initialValue: provider)
    }

    static func label(_ id: String) -> String {
        switch id {
        case "other": "Other"
        default: MailPreset.all.first { $0.id == id }?.label ?? id
        }
    }

    private var single: Bool { choices.count == 1 }

    var body: some View {
        MuseSheet(symbol: "envelope.fill", title: single && provider != "other" ? "Connect \(Self.label(provider)) Mail" : "Connect mail",
                  note: single ? "Mail and calendar, with an app password." : "Mail and calendar from iCloud, Yahoo or any IMAP server.",
                  actionTitle: "Connect", canAct: ready, busy: working, error: error,
                  minHeight: 460, action: connect) {
            if !single {
                Picker("Provider", selection: $provider) {
                    ForEach(choices, id: \.self) { Text(Self.label($0)).tag($0) }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(maxWidth: 340)
            }
            passwordFields
        }
    }

    @ViewBuilder private var passwordFields: some View {
        VStack(alignment: .leading, spacing: 10) {
            museTextField("Email address", text: $email)
                .textContentType(.emailAddress)
                #if os(iOS)
                .keyboardType(.emailAddress).textInputAutocapitalization(.never)
                #endif
                .autocorrectionDisabled()
            museSecureField("App password", text: $password)
            if let preset {
                MuseFootnote(text: "\(preset.label) asks for an app-specific password instead of your usual one; KrewBot keeps it in its secret store.")
                Button("Make an app password at \(preset.label)", systemImage: "arrow.up.right.square") { openURL(preset.appPasswordUrl) }
                    .buttonStyle(MuseQuietButtonStyle())
            }
        }
        .museCard()
        if preset == nil {
            VStack(alignment: .leading, spacing: 10) {
                Text("Servers").font(MuseTheme.headline)
                museTextField("IMAP server", text: $imapHost)
                museTextField("IMAP port", text: $imapPort)
                museTextField("SMTP server", text: $smtpHost)
                museTextField("SMTP port", text: $smtpPort)
                museTextField("CalDAV address (optional)", text: $caldav)
                museTextField("Username (if not the email address)", text: $username)
            }
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            #endif
            .museCard()
        }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        working = true
        error = nil
        Task {
            defer { working = false }
            do { try await work() } catch { self.error = error.localizedDescription }
        }
    }

    private var ready: Bool {
        guard email.contains("@"), !password.isEmpty else { return false }
        return preset != nil || (!imapHost.isEmpty && Int(imapPort) != nil && !smtpHost.isEmpty && Int(smtpPort) != nil)
    }

    /// Port 993 (IMAP) and 465 (SMTP) are TLS from the start; other ports upgrade with STARTTLS.
    private var servers: MailServers? {
        guard preset == nil, let ip = Int(imapPort), let sp = Int(smtpPort) else { return nil }
        let trim = { (s: String) in s.trimmingCharacters(in: .whitespaces) }
        return MailServers(
            imap: .init(host: trim(imapHost), port: ip, secure: ip == 993),
            smtp: .init(host: trim(smtpHost), port: sp, secure: sp == 465),
            caldav: trim(caldav).isEmpty ? nil : trim(caldav)
        )
    }

    private func connect() {
        working = true
        error = nil
        Task {
            defer { working = false }
            do {
                let user = username.trimmingCharacters(in: .whitespaces)
                try await session.connectMail(email: email.trimmingCharacters(in: .whitespaces), password: password, preset: preset, servers: servers, username: user.isEmpty ? nil : user)
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

/// Skills with on/off and Remove (design §15).
struct SkillsCard: View {
    let session: Session
    @State private var skills: [Skill] = []
    @State private var confirmRemove: Skill?
    @State private var error: String?

    var body: some View {
        Group { rows }
            .task(id: session.isConnected) {
                guard session.isConnected else { return }
                if let list = try? await session.skills() { skills = list }
            }
            .confirmationDialog("Remove \(confirmRemove?.name ?? "")?", isPresented: .init(get: { confirmRemove != nil }, set: { if !$0 { confirmRemove = nil } }), titleVisibility: .visible) {
                Button("Remove", role: .destructive) {
                    if let s = confirmRemove { run { try await session.removeSkill(s.name) } }
                }
            } message: {
                Text("Its folder is deleted from ~/KrewBot/skills.")
            }
    }

    @ViewBuilder private var rows: some View {
        if skills.isEmpty { Text("No skills yet.").foregroundStyle(.secondary) }
        ForEach(skills) { skill in
            HStack {
                Toggle(isOn: .init(get: { skill.enabled }, set: { on in run { try await session.setSkillEnabled(skill.name, on) } })) {
                    VStack(alignment: .leading) {
                        Text(skill.name)
                        if !skill.description.isEmpty { Text(skill.description).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
                    }
                }
                Button(role: .destructive) { confirmRemove = skill } label: { Image(systemName: "trash").museIconTarget() }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Remove \(skill.name)")
            }
        }
        if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
    }

    private func run(_ work: @escaping () async throws -> [Skill]) {
        error = nil
        Task { do { skills = try await work() } catch { self.error = error.localizedDescription } }
    }
}

/// When the background check-in runs (design §11): the window and how often. On and off is `workOnItsOwn`.
struct CheckInCard: View {
    let session: Session
    @State private var error: String?

    private var settings: CheckInSettings? { session.info?.checkIn }

    var body: some View {
        if let settings {
            Text("Turn it on or off on the KrewBot page.")
                // Also when a look at the texts may have finished: that comes without an event.
                .task(id: settings.lastRunAt) { await session.loadPromisesFinding() }
            Picker("From", selection: .init(get: { settings.startHour }, set: { h in run { try await session.setCheckIn(startHour: h) } })) {
                ForEach(0..<24) { Text(Self.hour($0)).tag($0) }
            }
            .disabled(!settings.enabled)
            Picker("Until", selection: .init(get: { settings.endHour }, set: { h in run { try await session.setCheckIn(endHour: h) } })) {
                ForEach(1...24, id: \.self) { Text(Self.hour($0)).tag($0) }
            }
            .disabled(!settings.enabled)
            Picker("Every", selection: .init(get: { settings.everyHours }, set: { n in run { try await session.setCheckIn(everyHours: n) } })) {
                ForEach([1, 2, 3, 4, 6, 8, 12], id: \.self) { Text($0 == 1 ? "hour" : "\($0) hours").tag($0) }
            }
            .disabled(!settings.enabled)
            if settings.enabled {
                Text("The first run each day is the morning pass, which always runs. \(lastRun)")
                    .font(.caption).foregroundStyle(.secondary)
            }
            let finding = session.promisesFinding
            if let mail = finding.mail {
                Toggle("Find promises in mail", isOn: .init(get: { mail }, set: { on in run { try await session.setPromisesFinding(mail: on) } }))
                    .accessibilityIdentifier("promises.mail")
                Text("Also looks at what you send. Mails that name a day or time go to the AI model you chose. I say so in the chat when something is due or hasn't come.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            // Where the texts are read: on the Mac with Messages on.
            if let texts = finding.texts, session.messagesOn {
                Toggle("Find promises in texts", isOn: .init(get: { texts }, set: { on in run { try await session.setPromisesFinding(texts: on) } }))
                    .accessibilityIdentifier("promises.texts")
                Text(Self.texts(lookedAt: finding.textsLookedAt)).font(.caption).foregroundStyle(.secondary)
            }
            // They can still be turned off.
            if let paused = Self.paused(checkIn: settings.enabled, finding, messagesOn: session.messagesOn) {
                Text(paused).font(.caption).foregroundStyle(.secondary)
            }
            if let own = session.info?.proactive {
                Toggle("Message me when it can help with something", isOn: .init(get: { own.enabled }, set: { on in run { try await session.setProactive(enabled: on) } }))
                    .disabled(!settings.enabled)
                Text("At most \(own.perDay) a day, from \(Self.hour(9)) to \(Self.hour(21)), each saying where it's from. It looks things up and prepares; nothing is sent, bought, booked or deleted without your OK. You can also tell it “less” or “stop” in the chat.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
    }

    /// The switch for everything the assistant does by itself (checkIn.enabled), on Settings' KrewBot page.
    static let workOnItsOwn = "Work on its own"

    /// Under the switches while one that shows is on, but the check-in, which does the looking, is off.
    static func paused(checkIn: Bool, _ finding: PromisesFinding, messagesOn: Bool) -> String? {
        guard !checkIn, finding.mail == true || (finding.texts == true && messagesOn) else { return nil }
        return "No promises are looked for while “\(workOnItsOwn)” is off."
    }
    static func texts(lookedAt: Int64?) -> String {
        "Every two hours in the day, your Mac looks through new texts for ones that name a day or time. Those, with a message or two around them, go to the AI model you chose. Codes and businesses are left out. I say so in the chat when something is due or hasn't come."
            + (lookedAt.map { "\nLast looked: \(Self.looked($0.date))" } ?? "")
    }
    /// "today, 2:00 PM", "yesterday, 8:00 PM", "Jan 4, 2:00 PM".
    static func looked(_ at: Date, calendar: Calendar = .current) -> String {
        let day = calendar.isDateInToday(at) ? "today" : calendar.isDateInYesterday(at) ? "yesterday" : at.formatted(.dateTime.month(.abbreviated).day())
        return "\(day), \(at.formatted(date: .omitted, time: .shortened))"
    }

    private var lastRun: String {
        guard let at = settings?.lastRunAt else { return "It hasn't run yet." }
        return "Last ran \(at.date.formatted(date: .abbreviated, time: .shortened))."
    }

    static func hour(_ h: Int) -> String {
        let date = Calendar.current.date(bySettingHour: h % 24, minute: 0, second: 0, of: Date())!
        return h == 24 ? "Midnight" : date.formatted(date: .omitted, time: .shortened)
    }

    private func run(_ work: @escaping () async throws -> Void) {
        error = nil
        Task { do { try await work() } catch { self.error = error.localizedDescription } }
    }
}

/// Tailscale (design §4, optional since 2026-11-12): reaching KrewBot over your own tailnet. Devices reach it
/// away from home through the relay without it. Shown in Settings → Advanced and in chat when the agent asks;
/// the built-in node is off until turned on here (or by signing in). The link or key goes straight to the
/// server; the agent never sees it.
struct TailscaleCard: View {
    let session: Session
    @State private var authKey = ""
    @State private var error: String?
    @State private var working = false

    var body: some View {
        let ts = session.info?.tailscale
        VStack(alignment: .leading, spacing: 8) {
            switch ts?.state {
            case .running:
                if ts?.via == .system {
                    Label("Using the Tailscale app on \(session.thisDeviceIsHost ? "this Mac" : "the Mac running KrewBot") (\(ts?.address ?? ""))",
                          systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                    Text("Devices with Tailscale on, in the same tailnet, can reach KrewBot through it too.")
                        .font(.caption).foregroundStyle(.secondary)
                } else {
                    Label("On your tailnet as \(ts?.dnsName ?? "")", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                }
            case .needsLogin:
                Text("Sign in to Tailscale to also reach KrewBot over your tailnet.")
                if let url = ts?.loginUrl.flatMap(URL.init(string:)) {
                    Link("Sign in to Tailscale…", destination: url)
                }
                HStack {
                    museSecureField("Or paste an auth key", text: $authKey)
                    Button("Use key") {
                        run { _ = try await session.tailscaleLogin(authKey: authKey); authKey = "" }
                    }
                    .buttonStyle(MuseSecondaryButtonStyle())
                    .disabled(authKey.isEmpty || working)
                }
            case .starting:
                HStack { ProgressView().controlSize(.small); Text("Starting Tailscale…") }
            case .error:
                Label(ts?.error ?? "Tailscale has a problem", systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
            case .off, .unknown, nil:
                if ts?.enabled == false {
                    Text("Off. Your devices already reach KrewBot away from home; turn this on only if you'd also like to reach it over your own tailnet.")
                        .font(.callout).foregroundStyle(.secondary)
                } else {
                    Text(ts?.error ?? "Tailscale is off.").foregroundStyle(.secondary)
                }
            }
            if ts?.enabled != nil, ts?.via != .system {
                Toggle("Built-in Tailscale", isOn: .init(
                    get: { ts?.enabled == true },
                    set: { on in run { _ = try await session.tailscaleSetEnabled(on) } }))
                    .disabled(working || !session.isConnected)
                    .accessibilityIdentifier("settings.tailscale")
            }
            #if os(iOS)
            if ts?.state == .running {
                Text("To use it from this iPhone, install the Tailscale app and sign in to the same account.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            #endif
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        working = true
        error = nil
        Task {
            defer { working = false }
            do { try await work() } catch { self.error = error.localizedDescription }
        }
    }
}

// MARK: - Search (design §16)

struct SearchView: View {
    /// The empty search's hint: ⌘K only where there's a keyboard shortcut for it.
    static var emptyDetail: String {
        #if os(macOS)
        "Search across your chats, files, the Feed and your To-do. Press ⌘K from anywhere."
        #else
        "Search across your chats, files, the Feed and your To-do."
        #endif
    }
    let session: Session
    let openChat: (String) -> Void
    @Binding var query: String
    @State private var hits: [SearchHit] = []
    @State private var searching = false
    @State private var preview: URL?
    @State private var error: String?

    private var chatHits: [ChatSearchHit] { hits.compactMap { if case .chat(let h) = $0 { h } else { nil } } }
    private var files: [LocalMuseCore.LibraryItem] { hits.compactMap { if case .library(let i) = $0 { i } else { nil } } }
    private var posts: [FeedPost] { hits.compactMap { if case .feed(let p) = $0 { p } else { nil } } }
    private var items: [TrackingItem] { hits.compactMap { if case .tracking(let i) = $0 { i } else { nil } } }

    var body: some View {
        List {
            if !chatHits.isEmpty {
                Section("Chats") {
                    ForEach(chatHits, id: \.messageId) { hit in
                        Button { openChat(hit.chatId) } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(hit.chatTitle).font(MuseTheme.headline)
                                    Spacer()
                                    Text(hit.createdAt.date.formatted(date: .abbreviated, time: .shortened)).font(.caption).foregroundStyle(.secondary)
                                }
                                Text(highlighted(hit.snippet)).font(.callout).lineLimit(3)
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            if !files.isEmpty {
                Section("Library") {
                    ForEach(files) { item in
                        Button { open(item) } label: { LibraryRow(session: session, item: item, busy: false) }.buttonStyle(.plain)
                    }
                }
            }
            if !posts.isEmpty {
                Section("Feed") { ForEach(posts) { FeedCard(post: $0) } }
            }
            if !items.isEmpty {
                Section("To-do") {
                    ForEach(items) { item in
                        TrackingRow(item: item, snoozed: false) { done in
                            Task { try? await session.setTrackingDone(item.id, done: done) }
                        }
                        .contextMenu { Button("Open in chat", systemImage: "bubble.left") { openChat(item.chatId) } }
                    }
                }
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
        .overlay {
            if query.isEmpty {
                MuseEmptyState(title: "Find anything", symbol: "magnifyingglass",
                               detail: Self.emptyDetail)
            } else if hits.isEmpty && !searching {
                MuseEmptyState(title: "Nothing for “\(query)”", symbol: "questionmark.bubble", detail: "Try fewer or different words.")
            }
        }
        #if os(iOS)
        .searchable(text: $query, prompt: "Search chats, files, Feed and To-do")
        #endif
        .quickLookPreview($preview)
        .task(id: query) {
            let q = query.trimmingCharacters(in: .whitespaces)
            guard !q.isEmpty else { hits = []; return }
            try? await Task.sleep(nanoseconds: 250_000_000)
            searching = true
            hits = (try? await session.search(q)) ?? []
            searching = false
        }
        .musePage(width: MuseTheme.column)
        .navigationTitle("Search")
    }

    private func open(_ item: LocalMuseCore.LibraryItem) {
        error = nil
        Task {
            do { preview = try await session.downloadLibraryItem(item) } catch { self.error = error.localizedDescription }
        }
    }

    /// The server marks matches with [brackets].
    private func highlighted(_ snippet: String) -> AttributedString {
        var out = AttributedString()
        var bold = false
        var current = ""
        func flush() {
            var part = AttributedString(current)
            if bold { part.inlinePresentationIntent = .stronglyEmphasized }
            out += part
            current = ""
        }
        for ch in snippet {
            if ch == "[" { flush(); bold = true } else if ch == "]" { flush(); bold = false } else { current.append(ch) }
        }
        flush()
        return out
    }
}

extension ModelProvider {
    /// The logo shown for the provider ("logo-<id>" in the assets, else a symbol tile).
    var logo: String {
        switch self {
        case .claudeSubscription, .anthropic: "claude"
        case .chatgptSubscription: "openai"
        case .openai: "openai"
        case .openrouter: "openrouter"
        case .google: "gemini"
        case .opencodeFree: "opencode"
        case .macLocal: "mac-local"
        case .modelServer: "model-server"
        }
    }
}
