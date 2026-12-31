// Pairing (design §1, §13): scan the QR code shown on the Mac (Devices → Add device), or paste the link. On a
// published app it's "Pair with a code instead" under Sign in with Apple. A hosted assistant's invite
// is redeemed signed in with Apple: asked for when the assistant says so, then the same code again.
import LocalMuseCore
import LocalMuseUI
import AVFoundation
import SwiftUI
import VisionKit

struct PairingView: View {
    /// A link the person already said yes to (opened while paired with another assistant): paired at once.
    var startWith: String?
    /// Adding another assistant (the switcher's Add): the screen is a sheet over the app, with Cancel.
    var onCancel: (() -> Void)? = nil
    let onPaired: (ServerCredentials) -> Void
    @State private var scanning = false
    @State private var didStart = false
    @State private var pasted = ""
    /// Where pairing has got to; nil when it isn't running.
    @State private var progress: PairingProgress?
    @State private var pairingTask: Task<Void, Never>?
    /// The link being paired (scanned or pasted): names the assistant in the steps, and says whether the
    /// relay route came with it.
    @State private var current: PairingLink?
    @State private var error: String?
    /// Past the relay's monthly limit for new devices: Sign in with Apple, then pairing again (design §4).
    @State private var confirming: (relay: URL, link: String)?
    /// Pairing again after signing in: a spent QR code then means "scan it again".
    @State private var afterSignIn = false
    /// A hosted assistant's invite that needs Sign in with Apple: its link, paired again once signed in.
    @State private var inviteLink: String?
    /// An opened pairing link, waiting for a yes (anything can open a link).
    @State private var opened: (text: String, link: PairingLink)?

    private var working: Bool { progress != nil }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(spacing: 12) {
                        MuseAvatar(size: 72, mood: working ? .thinking : .happy)
                        Text("Say hi to your assistant").font(.system(.title, design: .rounded, weight: .bold))
                            .multilineTextAlignment(.center)
                        Text("Scan a pairing code: from KrewBot on a Mac (Devices → Add device), or the one your server printed.")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                        Button {
                            scanning = true
                        } label: {
                            Label("Scan QR code", systemImage: "qrcode.viewfinder").frame(maxWidth: .infinity)
                        }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .disabled(working || !DataScannerViewController.isSupported)
                        .padding(.top, 4)
                        if !DataScannerViewController.isSupported {
                            Text("This iPhone can't scan codes here. Paste the link below instead.")
                                .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .listRowBackground(Color.clear)
                }
                Section {
                    HStack {
                        Text("No KrewBot on your Mac yet? Get it free at krewbot.com")
                            .font(.callout)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("pairing.getForMac")
                        Spacer(minLength: 12)
                        // To the Mac: AirDrop, Messages, Mail.
                        ShareLink(item: URL(string: "https://krewbot.com")!)
                            .buttonStyle(.borderless)
                            .frame(minHeight: 44)
                            .accessibilityIdentifier("pairing.shareMac")
                    }
                }
                Section("Or paste the pairing link") {
                    TextField("krewbot://pair?…", text: $pasted, axis: .vertical)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    if let error {
                        Text(error).foregroundStyle(MuseTheme.danger)
                    }
                    Button("Connect") { pair(pasted) }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .disabled(working || pasted.isEmpty)
                }
                Section {
                    Text(AttestError.lostOnlyDevice).font(.footnote).foregroundStyle(.secondary)
                        .accessibilityIdentifier("pairing.lostDevice")
                }
                if let progress {
                    Section("Pairing") { PairingProgressView(progress: progress, name: current?.assistantName, onCancel: cancel) }
                }
                if let link = inviteLink {
                    Section {
                        InviteSignIn(aid: (try? PairingLink(link: link))?.aid ?? "", onGrant: { proof in
                            inviteLink = nil
                            pair(link, grant: proof)
                        }, onCancel: { inviteLink = nil })
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                    }
                }
                // Said only when the code carries the relay route: otherwise it would promise what it can't give.
                if awayLink?.carriesRelayRoute == true {
                    Section("Away from home") {
                        Text("Once paired, this iPhone reaches your assistant from anywhere, with nothing else to install.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .musePage(width: 560)
            .museAppearance()
            .interactiveDismissDisabled(working)
            .navigationTitle(onCancel == nil ? "KrewBot" : "Add an assistant")
            .toolbar {
                if let onCancel {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { cancel(); onCancel() } }
                }
            }
            .sheet(isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } })) {
                if let c = confirming {
                    AwayFromHomeStep(relayURL: c.relay, onDone: {
                        confirming = nil
                        afterSignIn = true
                        pair(c.link)
                    }, onCancel: { confirming = nil })
                }
            }
            .sheet(isPresented: $scanning) {
                ScannerSheet { code in
                    scanning = false
                    pair(code)
                }
            }
            .task {
                guard !didStart else { return }
                didStart = true
                if let startWith { pair(startWith) }
            }
            .onOpenURL { url in
                // A friend invite waits for the main screen (LocalMuseIOSApp), once paired.
                if url.host == "friend" || url.host == "friend-ask" { return }
                // An opened link asks first, naming who and where; pasted and scanned ones pair straight away.
                do { opened = (url.absoluteString, try PairingLink(link: url.absoluteString)) } catch { self.error = error.localizedDescription }
            }
            .alert(opened?.link.confirmation.title ?? "", isPresented: Binding(get: { opened != nil }, set: { if !$0 { opened = nil } })) {
                Button("Pair") {
                    guard let o = opened else { return }
                    opened = nil
                    pair(o.text)
                }
                Button("Cancel", role: .cancel) { opened = nil }
            } message: {
                Text(((opened?.link.confirmation.details ?? []) + ["Only pair with an assistant you set up or someone shared with you."])
                    .joined(separator: "\n"))
            }
        }
    }

    /// The link the away-from-home note is about: the one pairing (or last paired), else the pasted one.
    private var awayLink: PairingLink? { current ?? (try? PairingLink(link: pasted)) }

    private func pair(_ link: String, grant given: AccountProof? = nil) {
        error = nil
        inviteLink = nil
        let parsed: PairingLink
        do {
            parsed = try PairingLink(link: link)
        } catch {
            self.error = error.localizedDescription
            return
        }
        current = parsed
        progress = PairingProgress(.reaching, viaRelay: parsed.carriesRelayRoute && parsed.assistantName == nil)
        pairingTask = Task {
            defer { if !Task.isCancelled { progress = nil } }
            do {
                // A hosted assistant's invite needs this device's Apple sign-in: a fresh one goes with it.
                let grant = given ?? (parsed.carriesRelayRoute ? Pairing.inviteGrant(aid: parsed.aid) : nil)
                let creds = try await Pairing.pair(parsed, deviceName: DeviceNames.thisDevice, platform: .iphone, grant: grant) { p in
                    // Steps only go forward (they're reported from other threads); a cancelled run says nothing more.
                    Task { @MainActor in if let now = progress, p.step >= now.step { progress = p } }
                }
                try Task.checkCancellation()
                onPaired(creds)
            } catch is CancellationError {
            } catch RelayError.refused("sign_in_needed") {
                // The code isn't spent: signed in, the same one works.
                guard !Task.isCancelled else { return }
                current = nil
                inviteLink = link
            } catch RelayError.refused("device_limit") {
                guard !Task.isCancelled else { return }
                current = nil
                if let relay = parsed.relayURL { confirming = (relay, link) } else { self.error = AttestError.signInToUseAway }
            } catch {
                guard !Task.isCancelled else { return }
                self.error = (afterSignIn ? Pairing.afterSignIn(error) : error).localizedDescription
                current = nil
            }
            afterSignIn = false
        }
    }

    private func cancel() {
        pairingTask?.cancel()
        pairingTask = nil
        progress = nil
        current = nil
    }
}

/// The scanner in its sheet (UX 13): a Close button, a screen that says how to allow the camera when it's
/// off, and "That isn't a KrewBot code" for any other QR.
struct ScannerSheet: View {
    let onCode: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var access = AVCaptureDevice.authorizationStatus(for: .video)
    /// Shown for a moment over the camera when another kind of QR is in view.
    @State private var notOurs = false
    @State private var hideNotice: Task<Void, Never>?

    var body: some View {
        NavigationStack {
            Group {
                switch access {
                case .authorized:
                    QRScanner(onCode: onCode, onOtherCode: showNotOurs)
                        .ignoresSafeArea(edges: .bottom)
                        .overlay(alignment: .bottom) {
                            if notOurs {
                                Text("That isn't a KrewBot code")
                                    .font(.callout.weight(.semibold))
                                    .padding(.horizontal, 16).padding(.vertical, 10)
                                    .background(.regularMaterial, in: Capsule())
                                    .padding(.bottom, 40)
                                    .transition(.opacity)
                                    .accessibilityIdentifier("scanner.notOurs")
                            }
                        }
                        .animation(.snappy, value: notOurs)
                case .notDetermined:
                    ProgressView().task {
                        _ = await AVCaptureDevice.requestAccess(for: .video)
                        access = AVCaptureDevice.authorizationStatus(for: .video)
                    }
                default:
                    ContentUnavailableView {
                        Label("Camera is off for KrewBot", systemImage: "camera.fill")
                    } description: {
                        Text("To scan the pairing code, allow the camera in Settings → KrewBot. Or close this and paste the link instead.")
                    } actions: {
                        Button("Open Settings") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                        }
                        .buttonStyle(MusePrimaryButtonStyle())
                    }
                }
            }
            .navigationTitle("Scan the pairing code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }.accessibilityIdentifier("scanner.close")
                }
            }
        }
        // Back from Settings with the camera allowed: scan.
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            access = AVCaptureDevice.authorizationStatus(for: .video)
        }
    }

    private func showNotOurs() {
        notOurs = true
        hideNotice?.cancel()
        hideNotice = Task {
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            if !Task.isCancelled { notOurs = false }
        }
    }
}

/// VisionKit's live QR scanner; reports the first krewbot:// code it sees, and any other QR it sees.
struct QRScanner: UIViewControllerRepresentable {
    let onCode: (String) -> Void
    var onOtherCode: () -> Void = {}

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let vc = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])],
                                           qualityLevel: .balanced, isHighlightingEnabled: true)
        vc.delegate = context.coordinator
        return vc
    }

    // Scanning can only start once the scanner is on screen.
    func updateUIViewController(_ vc: DataScannerViewController, context: Context) {
        if !vc.isScanning { try? vc.startScanning() }
    }

    func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode, onOtherCode: onOtherCode) }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let onCode: (String) -> Void
        let onOtherCode: () -> Void
        private var done = false
        init(onCode: @escaping (String) -> Void, onOtherCode: @escaping () -> Void) {
            self.onCode = onCode
            self.onOtherCode = onOtherCode
        }

        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            for case .barcode(let b) in items {
                guard !done, let s = b.payloadStringValue else { continue }
                // Only a pairing link pairs; anything else (a menu's QR, a Wi-Fi code) is said to be something else.
                guard (try? PairingLink(link: s)) != nil else {
                    onOtherCode()
                    continue
                }
                done = true
                scanner.stopScanning()
                onCode(s)
            }
        }
    }
}
