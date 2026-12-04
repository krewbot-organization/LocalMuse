// Host or Connect (design §1, decisions of 2026-11-08): the first launch asks whether this Mac runs
// KrewBot or connects to a server elsewhere (a container or another Mac). Connect pairs like the iPhone
// and reaches servers away from home through the relay; the built-in Tailscale starts only for a link that
// points at a tailnet (ts.net) address (decisions of 2026-11-12).
import AppKit
import LocalMuseCore
import LocalMuseUI
import SwiftUI

enum AppMode: String {
    case host, connect

    private static let key = "appMode"

    /// nil until chosen. A Mac that already ran its own server (before Connect mode existed) is a host.
    static var saved: AppMode? {
        get {
            if let raw = UserDefaults.standard.string(forKey: key) { return AppMode(rawValue: raw) }
            let existing = ServerController.dataDir.appendingPathComponent("host-token")
            return FileManager.default.fileExists(atPath: existing.path) ? .host : nil
        }
        set { UserDefaults.standard.set(newValue?.rawValue, forKey: key) }
    }
}

/// This Mac's built-in Tailscale for Connect mode: the bundled helper, or the repo's build while developing.
@MainActor
func makeTailnetDialer() -> TailnetDialer {
    let bundled = Bundle.main.resourceURL!.appendingPathComponent("server/krewbot-tailscale")
    let dev = ServerController.devRepo()?.appendingPathComponent("tailscale-helper/krewbot-tailscale")
    let binary = FileManager.default.isExecutableFile(atPath: bundled.path) ? bundled : (dev ?? bundled)
    let state = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/KrewBot Connect/tailscale")
    return TailnetDialer(binary: binary, stateDir: state)
}

/// The first launch's Host / Connect choice. Not shown for now (decisions of 2026-11-14: a first launch runs
/// the assistant on this Mac); kept for when connecting to a server is offered again.
struct ModeChoiceView: View {
    let choose: (AppMode) -> Void

    var body: some View {
        VStack(spacing: 24) {
            VStack(spacing: 10) {
                MuseAvatar(size: 84, mood: .happy)
                Text("Welcome to KrewBot").font(MuseTheme.display)
                Text("A personal assistant for your mail, calendar, the web and your Mac. It runs on your own computer, so your data stays with you.")
                    .font(.title3).foregroundStyle(.secondary).multilineTextAlignment(.center).frame(maxWidth: 560)
                Text("Where should your assistant live?").font(.headline).padding(.top, 6)
            }
            HStack(alignment: .top, spacing: 16) {
                choice(.host, "macbook", "Run KrewBot on this Mac",
                       "Your assistant, its memory and your accounts stay on this Mac. Your iPhone pairs with it.")
                choice(.connect, "link", "I have a pairing link",
                       "Connect to a KrewBot server you already run: a container in the cloud or another Mac.")
            }
            // Cards keep their natural height so the whole group sits in the middle of the window.
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: 620)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(MuseTheme.softGlow.opacity(0.5).ignoresSafeArea())
        .background(MuseTheme.canvas)
    }

    private func choice(_ mode: AppMode, _ symbol: String, _ title: String, _ detail: String) -> some View {
        Button { choose(mode) } label: {
            VStack(alignment: .leading, spacing: 10) {
                Image(systemName: symbol).font(.system(size: 26)).foregroundStyle(MuseTheme.glow)
                    .frame(width: 54, height: 54).background(MuseTheme.wash, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
                Text(title).font(MuseTheme.headline)
                Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(16)
            .frame(maxWidth: .infinity, minHeight: 170, alignment: .topLeading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .museCard()
        .accessibilityIdentifier("mode.\(mode.rawValue)")
    }
}

/// Pair this Mac with a server: paste the `krewbot://pair` link, or click one (it opens the app). A direct
/// link (from a server or another Mac) or a relay link (its QR code's) both work here.
struct ConnectView: View {
    let dialer: TailnetDialer
    @Binding var link: String
    let onPaired: (ServerCredentials) -> Void
    /// "Run KrewBot on this Mac instead" (nil: not offered, as when adding another assistant).
    var onHostInstead: (() -> Void)?
    /// Adding another assistant (the rail's +): a sheet over the app, with Cancel.
    var onCancel: (() -> Void)? = nil
    /// Where pairing has got to (UX 12); nil when it isn't running.
    @State private var progress: PairingProgress?
    @State private var pairingTask: Task<Void, Never>?
    @State private var error: String?
    /// Past the relay's monthly limit for new devices: Sign in with Apple, then connecting again (design §4, D115).
    @State private var confirming: URL?
    /// Pairing again after signing in: a spent QR code then means "scan it again".
    @State private var afterSignIn = false
    /// A hosted assistant's invite that needs Sign in with Apple (D196): connected again once signed in.
    @State private var needsApple = false

    private var working: Bool { progress != nil }

    var body: some View {
        Group {
            // From the rail's + (owner, 2026-12-02): the cream card the + flow uses; the first run keeps its page.
            if onCancel != nil { card } else { page }
        }
        .sheet(isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } })) {
            if let relay = confirming {
                AwayFromHomeStep(relayURL: relay, onDone: {
                    confirming = nil
                    afterSignIn = true
                    pair()
                }, onCancel: { confirming = nil })
            }
        }
        .onChange(of: link) { old, new in
            // A link to a server on a tailnet needs this Mac on the tailnet too: start the built-in Tailscale.
            if linkReachesTailnet { dialer.start() }
            // A clicked link fills the field: connect right away.
            if old.isEmpty, new.hasPrefix("krewbot://pair") { pair() }
        }
        .onAppear {
            if linkReachesTailnet { dialer.start() }
            // A clicked link the person said yes to before this screen was up: connect right away.
            if link.hasPrefix("krewbot://pair") { pair() }
        }
    }

    /// "Connect your own", the + flow's second way: how to get the link, the link, Connect.
    private var card: some View {
        VStack(spacing: 0) {
            HStack {
                Spacer()
                Button { cancel(); onCancel?() } label: {
                    Image(systemName: "xmark").font(.system(size: 12, weight: .semibold)).frame(width: 26, height: 26)
                }
                .buttonStyle(.plain).foregroundStyle(.secondary)
                .keyboardShortcut(.cancelAction)
                .accessibilityLabel("Cancel")
            }
            .padding([.top, .horizontal], 12)
            VStack(spacing: 16) {
                VStack(spacing: 8) {
                    Image(systemName: "link").font(.system(size: 30, weight: .semibold)).foregroundStyle(MuseTheme.glow)
                    Text("Connect your own").font(MuseTheme.title)
                    Text("A Mac or server you run yourself. Get its pairing link, then paste it here or click it.")
                        .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                }
                VStack(alignment: .leading, spacing: 10) {
                    HowToStep(n: 1, text: "On a server: run `krewbot pair`, or use the code it printed at first start.")
                    HowToStep(n: 2, text: "On another Mac: KrewBot → Devices → Add device.")
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .museCard()
                TextField("Pairing link", text: $link, prompt: Text("krewbot://pair?…"), axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(.system(.callout, design: .monospaced))
                    .lineLimit(2...4)
                    .onSubmit(pair)
                    .padding(12)
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(MuseTheme.surface))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(MuseTheme.line))
                    .disabled(working)
                    .accessibilityIdentifier("connect.link")
                if linkReachesTailnet { TailnetStatus(dialer: dialer).frame(maxWidth: .infinity, alignment: .leading) }
                status
                Button("Connect", action: pair)
                    .buttonStyle(MusePrimaryButtonStyle())
                    .controlSize(.large)
                    .keyboardShortcut(.defaultAction)
                    .disabled(working || link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Text(AttestError.lostOnlyDevice).font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    .accessibilityIdentifier("connect.lostDevice")
            }
            .padding(.horizontal, 36).padding(.bottom, 28)
        }
        .frame(width: 460)
        .background(MuseTheme.canvas)
    }

    /// Where pairing has got to, the Apple sign-in an invite needs, or what went wrong.
    @ViewBuilder private var status: some View {
        if let progress {
            PairingProgressView(progress: progress, name: (try? PairingLink(link: link))?.assistantName, onCancel: cancel)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        if needsApple {
            InviteSignIn(aid: (try? PairingLink(link: link))?.aid ?? "", onGrant: { proof in
                needsApple = false
                pair(grant: proof)
            }, onCancel: { needsApple = false })
        }
        if let error { Text(error).font(.callout).foregroundStyle(MuseTheme.danger).multilineTextAlignment(.center) }
    }

    /// The first run's page (Connect mode): the link, then Connect or Run KrewBot on this Mac instead.
    private var page: some View {
        VStack(spacing: 20) {
            VStack(spacing: 6) {
                Text(onCancel == nil ? "Connect to your assistant" : "Add an assistant").font(.title.bold())
                Text("For a server you run yourself: run `krewbot pair` on it (or use the code it printed at first start), or on another Mac open KrewBot → Devices → Add device, then paste the link here or click it.")
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: 520)
            Form {
                // In a grouped Form a title shows as a label on the left and the text sits right-aligned beside it:
                // a prompt only, no label, the link from the left edge.
                TextField("Pairing link", text: $link, prompt: Text("krewbot://pair?…"), axis: .vertical)
                    .labelsHidden()
                    .multilineTextAlignment(.leading)
                    .lineLimit(3...6)
                    .onSubmit(pair)
                    .accessibilityIdentifier("connect.link")
                if linkReachesTailnet { Section("A server on your tailnet") { TailnetStatus(dialer: dialer) } }
            }
            .formStyle(.grouped)
            .frame(maxWidth: 520, maxHeight: 280)
            .disabled(working)
            if let progress {
                PairingProgressView(progress: progress, name: (try? PairingLink(link: link))?.assistantName, onCancel: cancel)
                    .frame(maxWidth: 520, alignment: .leading)
            }
            if needsApple {
                InviteSignIn(aid: (try? PairingLink(link: link))?.aid ?? "", onGrant: { proof in
                    needsApple = false
                    pair(grant: proof)
                }, onCancel: { needsApple = false })
            }
            if let error { Text(error).font(.callout).foregroundStyle(.red).multilineTextAlignment(.center).frame(maxWidth: 520) }
            Text(AttestError.lostOnlyDevice).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                .frame(maxWidth: 520).accessibilityIdentifier("connect.lostDevice")
            HStack {
                if let onHostInstead {
                    Button("Run KrewBot on this Mac instead", action: onHostInstead)
                        .buttonStyle(MuseQuietButtonStyle())
                        .disabled(working)
                }
                if let onCancel {
                    Button("Cancel") { cancel(); onCancel() }
                        .buttonStyle(MuseQuietButtonStyle())
                        .keyboardShortcut(.cancelAction)
                }
                Spacer()
                Button("Connect", action: pair)
                    .buttonStyle(MusePrimaryButtonStyle())
                    .keyboardShortcut(.defaultAction)
                    .disabled(working || link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .frame(maxWidth: 520)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var linkReachesTailnet: Bool { (try? PairingLink(link: link))?.reachesTailnet ?? false }

    private func pair() { pair(grant: nil) }

    private func pair(grant given: AccountProof?) {
        guard !working else { return }
        error = nil
        needsApple = false
        let parsed: PairingLink
        do { parsed = try PairingLink(link: link) } catch {
            self.error = error.localizedDescription
            return
        }
        progress = PairingProgress(.reaching, viaRelay: parsed.carriesRelayRoute && parsed.assistantName == nil)
        pairingTask = Task {
            defer { if !Task.isCancelled { progress = nil } }
            do {
                let name = DeviceNames.thisDevice
                // A hosted assistant's invite needs this Mac's Apple sign-in (D196): a fresh one goes with it.
                let grant = given ?? (parsed.carriesRelayRoute ? Pairing.inviteGrant(aid: parsed.aid) : nil)
                let creds = try await Pairing.pair(parsed, deviceName: name, platform: .mac, grant: grant) { p in
                    // Steps only go forward (they're reported from other threads).
                    Task { @MainActor in if let now = progress, p.step >= now.step { progress = p } }
                }
                try Task.checkCancellation()
                onPaired(creds)
            } catch is CancellationError {
            } catch RelayError.refused("sign_in_needed") {
                // D196: the code isn't spent: signed in, the same one works.
                guard !Task.isCancelled else { return }
                needsApple = true
            } catch RelayError.refused("device_limit") {
                guard !Task.isCancelled else { return }
                if let relay = parsed.relayURL { confirming = relay } else { self.error = AttestError.signInToUseAway }
            } catch PairingError.tailnetUnreachable { // a code with only the tailnet's name: this Mac's Tailscale
                guard !Task.isCancelled else { return }
                switch dialer.state {
                case .needsLogin: self.error = "Couldn't reach the server on your tailnet. Sign in to Tailscale below, then connect again."
                case .running: self.error = "Couldn't reach the server on your tailnet. Check that its Tailscale is on and signed in to the same account, then connect again."
                case .off, .starting: self.error = "Couldn't reach the server on your tailnet yet. Wait for Tailscale to start below, then connect again."
                case .failed: self.error = "Couldn't reach the server: Tailscale isn't working on this Mac (see below)."
                }
            } catch {
                guard !Task.isCancelled else { return }
                self.error = (afterSignIn ? Pairing.afterSignIn(error) : error).localizedDescription
            }
            afterSignIn = false
        }
    }

    private func cancel() {
        pairingTask?.cancel()
        pairingTask = nil
        progress = nil
    }
}

/// One numbered step of how to get a pairing link (`code` in backticks shows as code).
private struct HowToStep: View {
    let n: Int
    let text: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text("\(n)")
                .font(.caption.weight(.bold)).foregroundStyle(MuseTheme.accent)
                .frame(width: 20, height: 20)
                .background(MuseTheme.accent.opacity(0.12), in: Circle())
            Text(LocalizedStringKey(text)).font(.callout).foregroundStyle(MuseTheme.ink).fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// The built-in Tailscale's state, with the sign-in link when it needs one.
struct TailnetStatus: View {
    let dialer: TailnetDialer

    var body: some View {
        switch dialer.state {
        case .off, .starting:
            HStack { ProgressView().controlSize(.small); Text("Starting Tailscale…").foregroundStyle(.secondary) }
        case .needsLogin(let url):
            VStack(alignment: .leading, spacing: 6) {
                Text("Sign in to Tailscale with the account your server uses. Not needed for a Mac on the same network.")
                    .font(.callout).foregroundStyle(.secondary)
                if let url {
                    Button("Sign in to Tailscale…") { NSWorkspace.shared.open(url) }
                        .buttonStyle(MuseSecondaryButtonStyle())
                }
            }
        case .running(let name):
            Label("On your tailnet as \(name)", systemImage: "checkmark.circle").foregroundStyle(.secondary)
        case .failed(let reason):
            Label(reason, systemImage: "exclamationmark.triangle").foregroundStyle(.secondary)
        }
    }
}
