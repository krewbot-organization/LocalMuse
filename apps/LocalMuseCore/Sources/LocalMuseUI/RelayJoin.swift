import LocalMuseCore
import SwiftUI

/// Reaching an assistant away from home when it hasn't joined the KrewBot relay by itself: a published
/// Mac's server joins with the Mac's DeviceCheck at first start, so this shows only when that can't be done (the
/// month's limit, a token Apple didn't vouch for, no published Mac app: a container or a self-built app). There is
/// no email join any more: servers without the published Mac app stay on the home network or Tailscale.
/// Shown before the first pairing QR on a self-hosted server that hasn't joined, and in Settings → Connections →
/// Away from home. A Mac the relay banned shows the assistant's ID to send to support instead.
struct RelayJoinStep: View {
    let session: Session
    /// What the server said (relay.status): why the step shows.
    var status: RelayStatus?
    var onJoined: () -> Void
    /// Adding a device: a tailnet is up, so its code can be shown (the tailnet reaches it away from home). nil: Settings.
    var onTailnetReady: (() -> Void)?
    @State private var error: String?
    @State private var retrying = false
    /// relay.status again after a refused Try again (a ban, the month's limit): the step follows it.
    @State private var refreshed: RelayStatus?
    private var current: RelayStatus? { refreshed ?? status }

    private var name: String { session.info?.assistantName ?? session.credentials.name }

    /// Why it isn't reachable through KrewBot, in words.
    private var reason: String {
        if session.thisDeviceIsHost && !PublishedBuild.isPublished {
            return "This build of KrewBot can't connect through KrewBot's servers. Reach \(name) over your own tailnet instead (also in Settings → Advanced)."
        }
        if canTryAgain, current?.pastMonthlyLimit == true {
            return "This Mac was already set up with KrewBot this month. Your KrewBot account can vouch for it: try again."
        }
        if session.thisDeviceIsHost, current?.retry?.error == "device_limit" {
            return "This Mac was already set up with KrewBot this month, so \(name) can't be reached through KrewBot yet. Reach it over your own tailnet meanwhile (also in Settings → Advanced)."
        }
        if canTryAgain { return "This Mac couldn't finish setting this up by itself. Check that it's online and try again." }
        return "\(name) runs without the KrewBot Mac app, so it's reached on your home network or over Tailscale, not through KrewBot."
    }

    /// The Mac running it couldn't reach Apple or the relay for its own join, or its KrewBot account can vouch for
    /// it past the month's limit: it can try now.
    private var canTryAgain: Bool {
        current.map { session.canJoinRelayNow($0) } ?? false
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("Reach \(name) away from home", systemImage: "globe").font(MuseTheme.headline)
            if onTailnetReady != nil, current?.macBanned != true {
                Text("To add a device, \(name) first needs to be reachable away from home.")
                    .font(.callout).fixedSize(horizontal: false, vertical: true)
            }
            if let current, current.macBanned {
                BannedMacNotice(aid: current.aid)
            } else {
                Text(reason).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                if canTryAgain {
                    HStack(spacing: 8) {
                        Button("Try again", action: tryAgain).buttonStyle(MusePrimaryButtonStyle()).disabled(retrying)
                            .accessibilityIdentifier("relay.tryAgain")
                        if retrying { ProgressView().controlSize(.small) }
                    }
                }
                // Under Try again too: a try that keeps failing mustn't be the only way.
                if session.thisDeviceIsHost {
                    TailscaleCard(session: session)
                    if let onTailnetReady {
                        // The server decides: it makes the code once a tailnet address is listed, or says why not.
                        Button("Show the pairing code", action: onTailnetReady).buttonStyle(MusePrimaryButtonStyle())
                            .accessibilityIdentifier("relay.showCode")
                    }
                }
            }
            if let error {
                Text(error).font(.caption).foregroundStyle(MuseTheme.danger).fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("relay.error")
            }
        }
        .frame(maxWidth: 520, alignment: .leading)
    }

    /// "Try again": the Mac's own join now, with a fresh DeviceCheck token (relay.registerDevice) and past the
    /// month's limit the account's voucher, not when its next try is due.
    private func tryAgain() {
        guard let current else { return }
        retrying = true
        error = nil
        Task {
            defer { retrying = false }
            do {
                _ = try await session.joinRelayNow(current)
                onJoined()
            } catch AttestError.appleUnavailable {
                // Apple's DeviceCheck couldn't be reached (its usual words say it finishes by itself: not here).
                self.error = "Couldn't reach Apple to set this up. Check that this Mac is online, then try again."
            } catch {
                self.error = error.localizedDescription
                refreshed = try? await session.relayStatus()
            }
        }
    }
}

/// A device or Mac the relay banned: home only, and its full ID to send to support so the operator can
/// review it (the relay's unban needs all of it). Selectable, with Copy.
struct BanReview: View {
    let id: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("If you think that's a mistake, send this ID to \(AttestError.supportContact) to have it reviewed:")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Text(id).font(.caption.monospaced()).textSelection(.enabled).lineLimit(2)
                    .accessibilityIdentifier("ban.id")
                Button("Copy") { copyToClipboard(id) }.font(.caption)
            }
        }
    }
}

/// The Mac running the server is banned from the relay (`device_banned`): its assistant's ID
/// for support.
struct BannedMacNotice: View {
    let aid: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(AttestError.homeOnly).font(.callout).foregroundStyle(.secondary)
            BanReview(id: aid)
        }
    }
}

/// The Mac running the server is joining the relay by itself, now or after a quiet wait: nothing to do.
struct JoiningByItself: View {
    let status: RelayStatus

    var body: some View {
        HStack(spacing: 8) {
            if status.retry == nil { ProgressView().controlSize(.small) }
            Text(status.retry == nil ? "Setting up…" : "Not set up yet. KrewBot finishes setting it up by itself.")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// Showing a pairing QR: every code reaches the assistant away from home (2026-11-21). On a self-hosted server
/// that hasn't joined the relay, the Mac's own join is waited for, or the join step comes first, then the QR.
/// `start` is the button that begins it. The QR counts down to its expiry
/// and is replaced by a new one when it runs out (PairingCodeTimer: a few times, and only when no passcode
/// is needed; otherwise "Show a new code"); when a device pairs, it gives way to "✓ {device} paired" (UX 11).
struct PairingFlow<Start: View>: View {
    let session: Session
    /// What the code is for (an iPad pairs as an iPhone): a kind that's full at the relay stops here.
    var kind: Platform = .iphone
    @Binding var pairing: PairingCode?
    @Binding var error: String?
    @ViewBuilder let start: (_ begin: @escaping () -> Void) -> Start
    @State private var joining = false
    /// The devices there were when the first code was made: a new one among them paired with it.
    @State private var known: Set<String>?
    @State private var refreshes = 0
    /// The code ran out and wasn't replaced by itself.
    @State private var expired = false
    @State private var paired: String?
    /// Begun: asking whether the relay needs joining, or making the code (a second click does nothing; UX 12).
    @State private var starting = false
    /// relay.status when the join step shows (why it shows).
    @State private var joinStatus: RelayStatus?
    /// The Mac's own join is under way: the QR waits for it.
    @State private var waitingForJoin: RelayStatus?
    /// begin()'s run (the wait polls relay.status): cancelled when the flow goes away.
    @State private var beginTask: Task<Void, Never>?

    var body: some View {
        // A VStack, not a Group: a Group would pass onDisappear to each branch, and swapping branches (the wait
        // starting) would cancel begin()'s run.
        VStack(spacing: 0) {
            if let paired {
                VStack(spacing: 10) {
                    Label("\(paired) paired", systemImage: "checkmark.circle.fill")
                        .font(MuseTheme.headline).foregroundStyle(MuseTheme.sage)
                        .accessibilityIdentifier("pairing.paired")
                    Button("Done") { reset() }.buttonStyle(MuseSecondaryButtonStyle())
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical)
            } else if expired {
                VStack(spacing: 10) {
                    Text("This code expired.").font(.callout)
                    HStack {
                        Button("Show a new code", systemImage: "arrow.clockwise") { refresh() }
                            .buttonStyle(MusePrimaryButtonStyle())
                            .disabled(!session.isConnected)
                        Button("Cancel") { reset() }.buttonStyle(MuseSecondaryButtonStyle())
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical)
            } else if let pairing {
                PairingQR(code: pairing, onExpired: codeExpired, onCancel: reset)
            } else if joining {
                VStack(alignment: .leading, spacing: 10) {
                    RelayJoinStep(session: session, status: joinStatus, onJoined: next, onTailnetReady: showCodeFromStep)
                    cancelButton
                }
            } else if let waiting = waitingForJoin {
                // The Mac is joining the relay by itself: the QR waits for it.
                VStack(alignment: .leading, spacing: 8) {
                    JoiningByItself(status: waiting)
                    cancelButton
                }
            } else {
                VStack(spacing: 8) {
                    start(begin).disabled(starting)
                    if starting { ProgressView().controlSize(.small).accessibilityLabel("Making a pairing code") }
                }
            }
        }
        .onDisappear { beginTask?.cancel() }
        .onChange(of: session.devices.map(\.id)) { _, _ in
            guard pairing != nil || expired, let known,
                  let d = PairingCodeTimer.newlyPaired(session.devices, knownBefore: known) else { return }
            paired = session.deviceLabel(d)
            pairing = nil
            expired = false
        }
    }

    private var cancelButton: some View {
        Button { reset() } label: { Text("Cancel").frame(minHeight: 44).contentShape(Rectangle()) }
            .buttonStyle(.plain).font(.caption).foregroundStyle(.secondary)
            .accessibilityIdentifier("pairing.cancel")
    }

    private func next() {
        guard joining || waitingForJoin != nil else { return }
        joining = false
        waitingForJoin = nil
        error = nil
        create()
    }

    /// A self-built app's "Show the pairing code": if the server refuses (no tailnet yet), the step stays,
    /// with the server's reason under it.
    private func showCodeFromStep() {
        guard joining, !starting else { return }
        error = nil
        create() // the step stays until the code shows (or under the server's reason why not)
    }

    private func begin() {
        guard !starting else { return }
        starting = true
        error = nil
        beginTask = Task {
            // A server that can't say (older, or the call failed) pairs as before; it refuses if it has no route.
            guard var status = try? await session.relayStatus() else { return create() }
            // Full: nothing to scan, nothing pairs.
            if let cap = status.maxDevices, cap.isFull(kind, among: session.devices) {
                error = cap.fullMessage(inDevices: true)
                starting = false
                return
            }
            // The Mac joining by itself right now: the QR waits until it has joined, or until it fails
            // (then the join step, with Try again).
            var justTried = false
            if status.joinsByItself, status.retry == nil {
                justTried = true // its try is under way: if it fails, that was the try (no second one at once)
                waitingForJoin = status
                starting = false
                while waitingForJoin != nil {
                    try? await Task.sleep(for: .seconds(2))
                    if Task.isCancelled { return }
                    guard let s = try? await session.relayStatus() else { continue }
                    status = s
                    if !s.joinsByItself || s.retry != nil { break }
                }
                guard waitingForJoin != nil else { return }
                waitingForJoin = nil
            }
            // Its last try couldn't reach Apple or the relay: try now ("Setting up…"), not after the wait.
            if !justTried, session.canJoinRelayNow(status) {
                var trying = status
                trying.retry = nil
                joinStatus = status
                waitingForJoin = trying
                starting = false
                let joined = await session.joinRelayIfItCanNow()
                if Task.isCancelled { return }
                guard waitingForJoin != nil else { return }
                waitingForJoin = nil
                if let s = try? await session.relayStatus() { status = s } else if let joined { status = joined }
            }
            // The server decides (a relay route, a tailnet name, a move's registration): the code, or why not.
            // Refused while joining the relay can help: the join step instead of its words.
            let canJoin = status.url != nil && !status.banned && status.retry?.error != "assistant_banned" && status.hosted != true
            create(onRefused: canJoin ? {
                error = nil
                joinStatus = status
                joining = true
            } : nil)
        }
    }

    private func create(onRefused: (() -> Void)? = nil) {
        if known == nil { known = Set(session.devices.map(\.id)) }
        starting = true
        Task {
            defer { starting = false }
            do {
                pairing = try await session.createPairingCode()
                expired = false
            } catch is PasscodeCancelled {} catch {
                self.error = error.localizedDescription
                onRefused?()
            }
        }
    }

    private func codeExpired() {
        pairing = nil
        if PairingCodeTimer.refreshesByItself(after: refreshes, passcodeSet: session.info?.passcode?.set == true) && session.isConnected {
            refreshes += 1
            create()
        } else {
            expired = true
        }
    }

    /// "Show a new code": a fresh budget of codes that replace themselves.
    private func refresh() {
        refreshes = 0
        create()
    }

    private func reset() {
        beginTask?.cancel()
        starting = false
        error = nil
        pairing = nil
        expired = false
        paired = nil
        known = nil
        refreshes = 0
        joining = false
        waitingForJoin = nil
        joinStatus = nil
    }
}

/// Settings → Connections → Away from home: whether the relay route is on, and joining it when it isn't.
struct RelayCard: View {
    let session: Session
    private var name: String { session.info?.assistantName ?? "your assistant" }
    @State private var status: RelayStatus?
    /// Reading the status failed (and there's none to show): why, with Retry.
    @State private var failed: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let status {
                if status.url == nil {
                    Text("Reaching \(name) from anywhere is turned off on its server.").foregroundStyle(.secondary)
                } else if status.banned {
                    // Shown as a device's ban is (design §4): home only; nothing to retry or join.
                    if status.hosted != true {
                        Label("Home network only", systemImage: "house").foregroundStyle(.secondary)
                    }
                    Text(status.hosted == true ? "This assistant can't be reached through KrewBot." : "This assistant can't be reached away from home.")
                        .font(.caption).foregroundStyle(.secondary)
                } else if status.macBanned {
                    BannedMacNotice(aid: status.aid)
                } else if status.hosted == true {
                    Label("Reachable from anywhere", systemImage: "checkmark.circle.fill").foregroundStyle(MuseTheme.sage)
                } else if status.needsJoining {
                    RelayJoinStep(session: session, status: status, onJoined: { Task { await load() } })
                } else if status.joinsByItself {
                    JoiningByItself(status: status)
                } else if status.registeredBy == "device" {
                    Label("On, set up by this Mac", systemImage: "checkmark.circle.fill").foregroundStyle(MuseTheme.sage)
                    Text(status.link == .ready
                         ? "Your devices reach \(name) from anywhere."
                         : status.link == .connecting ? "Getting \(name) ready to reach from anywhere…"
                         : "Reaching \(name) from anywhere isn't working right now; it keeps trying.")
                        .font(.caption).foregroundStyle(.secondary)
                } else {
                    RelayJoinStep(session: session, status: status, onJoined: { Task { await load() } })
                }
            } else if let failed {
                HStack {
                    Text(failed).foregroundStyle(.secondary)
                    Button("Retry") { Task { await load() } }.buttonStyle(MuseSecondaryButtonStyle())
                }
            } else if !session.isConnected {
                // No spinner that never ends: it's read once the assistant is back (UX 11).
                Text("Not connected to \(session.info?.assistantName ?? "your assistant") right now.").foregroundStyle(.secondary)
            } else {
                ProgressView().controlSize(.small)
            }
        }
        // Read again every few seconds while shown, so the link's state is current (relay.status is background
        // housekeeping on the server, never a person's action).
        .task(id: session.state == .connected) {
            while !Task.isCancelled, session.state == .connected {
                await load()
                try? await Task.sleep(for: .seconds(10))
            }
        }
    }

    private func load() async {
        guard session.state == .connected else { return }
        do {
            status = try await session.relayStatus()
            failed = nil
        } catch is CancellationError {
        } catch {
            if status == nil { failed = "Couldn't check this right now. \(error.localizedDescription)" }
        }
    }
}
