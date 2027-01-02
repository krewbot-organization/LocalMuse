// The passcode (design §17, decisions of 2026-11-08): a keypad for critical actions, the app lock (Face ID /
// Touch ID or the passcode), choosing one in the first run and in Settings, and the cards the assistant uses
// to configure KrewBot: a settings change with Undo, a field for a secret, and security notices.
import LocalAuthentication
import LocalMuseCore
import SwiftUI

// MARK: - The keypad

/// Four digits: typed on a keyboard or tapped on the pad.
struct PasscodePad: View {
    let title: String
    var problem: String?
    let onDone: (String) -> Void
    var onCancel: (() -> Void)?
    /// A try is being checked: the pad is dimmed and takes nothing until it's done (one try at a time).
    var busy = false
    @State private var code = ""
    @FocusState private var focused: Bool

    var body: some View {
        VStack(spacing: 18) {
            MuseAvatar(size: 56, mood: problem == nil ? .idle : .thinking)
                .overlay(alignment: .bottomTrailing) {
                    Image(systemName: "lock.fill").font(.system(size: 10, weight: .bold)).foregroundStyle(MuseTheme.accentInk)
                        .frame(width: 22, height: 22).background(MuseTheme.accent, in: Circle())
                        .overlay(Circle().strokeBorder(MuseTheme.canvas, lineWidth: 2))
                        .offset(x: 4, y: 4)
                }
            Text(title).font(MuseTheme.headline).multilineTextAlignment(.center).frame(maxWidth: 300)
            HStack(spacing: 16) {
                ForEach(0..<4, id: \.self) { i in
                    Circle().fill(i < code.count ? AnyShapeStyle(MuseTheme.glow) : AnyShapeStyle(MuseTheme.line))
                        .frame(width: 14, height: 14)
                        .scaleEffect(i < code.count ? 1.15 : 1)
                        .animation(.spring(response: 0.25, dampingFraction: 0.5), value: code.count)
                }
            }
            .padding(.vertical, 6)
            .opacity(busy ? 0.4 : 1)
            .accessibilityElement()
            .accessibilityLabel("\(code.count) of 4 digits")
            // The dots are the display. The field that takes the keyboard sits behind them: on the Mac it's
            // present, full size and focusable (a hidden or 1-point field never got the keyboard there), but
            // with no box, placeholder, text or caret of its own.
            .background { input }
            #if os(macOS)
            .contentShape(Rectangle())
            .onTapGesture { focused = true }
            #endif
            .modifier(Shake(amount: problem == nil ? 0 : 1))
            .animation(.default, value: problem)
            if let problem { Text(problem).font(.callout).foregroundStyle(MuseTheme.danger).multilineTextAlignment(.center) }
            #if os(iOS)
            keys.disabled(busy).opacity(busy ? 0.4 : 1)
            #endif
            if let onCancel { Button("Cancel", role: .cancel, action: onCancel).buttonStyle(MuseQuietButtonStyle()).keyboardShortcut(.cancelAction) }
        }
        .padding(28)
        .museAppearance()
        .task {
            // After the sheet or view is on screen, or focus doesn't take.
            try? await Task.sleep(for: .milliseconds(150))
            #if os(macOS)
            focused = true
            #endif
        }
        #if os(macOS)
        .onChange(of: busy) { _, b in if !b { focused = true } }
        #endif
    }

    @ViewBuilder private var input: some View {
        #if os(macOS)
        SecureField("", text: $code)
            .textFieldStyle(.plain)
            .labelsHidden()
            .foregroundStyle(.clear)
            .tint(.clear)
            .focusEffectDisabled()
            .focused($focused)
            .accessibilityIdentifier("passcode-field")
            .disabled(busy)
            .onChange(of: code) { _, new in accept(new) }
        #else
        // A hidden field takes a hardware keyboard; the pad is for touch.
        TextField("", text: $code)
            .frame(width: 1, height: 1)
            .opacity(0.01)
            .focused($focused)
            .accessibilityIdentifier("passcode-field")
            .keyboardType(.numberPad)
            .disabled(busy)
            .onChange(of: code) { _, new in accept(new) }
        #endif
    }

    #if os(iOS)
    private var keys: some View {
        let rows = [["1", "2", "3"], ["4", "5", "6"], ["7", "8", "9"], ["", "0", "⌫"]]
        return VStack(spacing: 12) {
            ForEach(rows, id: \.self) { row in
                HStack(spacing: 22) {
                    ForEach(row, id: \.self) { k in
                        if k.isEmpty {
                            Color.clear.frame(width: 64, height: 64)
                        } else {
                            Button {
                                if k == "⌫" { if !code.isEmpty { code.removeLast() } } else if code.count < 4 { code.append(k) }
                            } label: {
                                Text(k).font(.system(.title2, design: .rounded, weight: .medium)).frame(width: 70, height: 70)
                                    .background(Circle().fill(MuseTheme.surface))
                                    .overlay(Circle().strokeBorder(MuseTheme.line))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(k == "⌫" ? "Delete" : k)
                        }
                    }
                }
            }
        }
    }
    #endif

    private func accept(_ new: String) {
        guard !busy else { if !new.isEmpty { code = "" }; return }
        let digits = String(new.filter(\.isNumber).prefix(4))
        if digits != new { code = digits }
        if digits.count == 4 { submit() }
    }

    private func submit() {
        let c = code
        code = ""
        onDone(c)
    }
}

/// Shows the keypad whenever a critical action waits for the passcode.
struct PasscodePrompt: ViewModifier {
    let session: Session

    func body(content: Content) -> some View {
        content.sheet(item: .init(get: { session.passcodeRequest }, set: { if $0 == nil { session.passcodeRequest?.finish(nil) } })) { request in
            PasscodePad(title: request.reason, problem: request.problem, onDone: { request.finish($0) }, onCancel: { request.finish(nil) })
                .frame(minWidth: 320)
        }
    }
}

extension View {
    /// Asks for the passcode when a critical action needs it (attach once, at the root).
    public func passcodePrompt(_ session: Session) -> some View { modifier(PasscodePrompt(session: session)) }
}

/// A little horizontal shake, for a wrong or mismatched passcode.
struct Shake: GeometryEffect {
    var amount: CGFloat
    var animatableData: CGFloat {
        get { amount }
        set { amount = newValue }
    }
    func effectValue(size: CGSize) -> ProjectionTransform {
        ProjectionTransform(CGAffineTransform(translationX: 8 * sin(amount * .pi * 4), y: 0))
    }
}

// MARK: - Choosing a passcode

/// Enter 4 digits, then again to confirm.
struct PasscodeChooser: View {
    let onChosen: (String) -> Void
    var onCancel: (() -> Void)?
    @State private var first: String?
    @State private var problem: String?

    var body: some View {
        PasscodePad(title: first == nil ? "Choose a 4-digit passcode" : "Enter it again", problem: problem, onDone: { code in
            if let f = first {
                if f == code { onChosen(code) } else { first = nil; problem = "They didn't match. Try again." }
            } else {
                first = code
                problem = nil
            }
        }, onCancel: onCancel)
        .id(first == nil ? "first" : "confirm")
    }
}

// MARK: - The app lock

/// Covers the app until it's unlocked with Face ID / Touch ID or the passcode; locks again after
/// `appLock.afterMinutes` in the background (0: every time). The passcode is checked against this device's
/// copy when it has one (works offline and while the assistant sleeps), otherwise with the server, waiting
/// for the connection (decision of 2026-11-12, "offline check, synced"). On the iPhone the lock is a window of its
/// own above the app's, so it covers every sheet and full-screen cover too (Settings, a live browser, a call), which
/// keep running under it and are as they were after unlocking.
struct AppLock: ViewModifier {
    let session: Session
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content
            #if os(macOS)
            .overlay {
                if session.isAppLocked {
                    ZStack {
                        Rectangle().fill(MuseTheme.canvas).ignoresSafeArea()
                        Rectangle().fill(MuseTheme.softGlow).opacity(0.5).ignoresSafeArea()
                        AppLockScreen(session: session)
                    }
                }
            }
            #else
            .onChange(of: session.isAppLocked, initial: true) { _, locked in
                if locked { AppLockWindow.shared.show(session) } else { AppLockWindow.shared.hide(session) }
            }
            .onDisappear { AppLockWindow.shared.hide(session) }
            #endif
            // Initial too: an assistant switched to (or the Mac's window opened) is back in the app.
            .onChange(of: phase, initial: true) { _, p in
                switch p {
                case .background: session.appLockLeft()
                case .active: session.appLockReturned()
                default: break
                }
            }
    }
}

/// The lock's pad, Face ID / Touch ID and Forgot passcode. Unlocking here unlocks the app (the main window and Mac
/// Quick Ask share the session's lock).
struct AppLockScreen: View {
    let session: Session
    /// Face ID / Touch ID asked for at once. Quick Ask's panel waits for the button: the system's dialog takes focus.
    var biometricsAtOnce = true
    /// Told when a Face ID / Touch ID check starts (true) and ends (false).
    var checkingBiometrics: (Bool) -> Void = { _ in }
    @State private var problem: String?
    @State private var showingForgot = false

    /// Where a forgotten passcode is reset: on the server's own machine, or (hosted) by KrewBot support.
    private var forgotHelp: String {
        session.isHosted
            ? AttestError.hostedPasscodeReset
            : "On the computer running KrewBot, run `krewbot passcode reset`, then set a new passcode."
    }

    var body: some View {
        VStack(spacing: 8) {
            PasscodePad(title: "Enter your KrewBot passcode", problem: problem, onDone: unlock, busy: session.checkingPasscode)
            if session.checkingPasscodeOnline {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Connecting to check your passcode…").font(.callout).foregroundStyle(.secondary)
                }
                .accessibilityIdentifier("app-lock-connecting")
            }
            // Only where there are biometrics to use, named for the kind there is (UX 7).
            if let kind = Self.biometricKind() {
                Button("Use \(kind.name)", systemImage: kind.symbol) { biometrics() }.buttonStyle(MuseSecondaryButtonStyle())
            }
            // Reachable from the lock itself: Settings, where the hint used to be, is behind it.
            Button("Forgot passcode?") { showingForgot = true }
                .buttonStyle(MuseQuietButtonStyle())
                .accessibilityIdentifier("app-lock-forgot")
                .alert("Forgot your passcode?", isPresented: $showingForgot) {
                    Button("OK", role: .cancel) {}
                } message: {
                    Text(LocalizedStringKey(forgotHelp))
                }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("app-lock")
        // Not in a UI test: no finger there, and the system's dialog would take the keyboard.
        .task { if biometricsAtOnce, UITestServer.credentials() == nil { biometrics() } }
    }

    private func unlock(_ code: String) {
        Task {
            do {
                try await session.unlock(with: code)
                problem = nil
                session.appUnlocked()
            } catch is PasscodeBusy {
            } catch {
                problem = error.localizedDescription
            }
        }
    }

    /// The device's biometrics, if it has any set up: Face ID, Touch ID or Optic ID.
    static func biometricKind() -> (name: String, symbol: String)? {
        let context = LAContext()
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) else { return nil }
        switch context.biometryType {
        case .faceID: return ("Face ID", "faceid")
        case .touchID: return ("Touch ID", "touchid")
        case .opticID: return ("Optic ID", "opticid")
        default: return nil
        }
    }

    private func biometrics() {
        let context = LAContext()
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) else { return }
        checkingBiometrics(true)
        context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: "Unlock KrewBot") { ok, _ in
            Task { @MainActor in
                checkingBiometrics(false)
                if ok { session.appUnlocked() }
            }
        }
    }
}

#if os(iOS)
import UIKit

/// The iPhone's lock window, above the app's own (and its sheets, covers and alerts); one at a time, for the
/// assistant in front.
@MainActor
final class AppLockWindow {
    static let shared = AppLockWindow()
    private var window: UIWindow?
    private weak var session: Session?

    func show(_ session: Session) {
        guard window == nil || self.session !== session else { return }
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let scene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first else { return }
        // A field under the lock keeps no keyboard over it.
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        let w = UIWindow(windowScene: scene)
        w.windowLevel = .alert + 1
        let screen = ZStack {
            Rectangle().fill(MuseTheme.canvas).ignoresSafeArea()
            Rectangle().fill(MuseTheme.softGlow).opacity(0.5).ignoresSafeArea()
            AppLockScreen(session: session)
        }
        w.rootViewController = UIHostingController(rootView: screen.museSession(session, pointer: MusePointer()))
        w.makeKeyAndVisible()
        window?.isHidden = true
        window = w
        self.session = session
    }

    func hide(_ session: Session) {
        guard self.session === session, let w = window else { return }
        w.isHidden = true
        window = nil
        self.session = nil
        w.windowScene?.windows.first { $0.windowLevel == .normal }?.makeKey()
    }
}
#endif

extension View {
    /// Locks the app behind the passcode (or Face ID / Touch ID) once one is set.
    public func appLock(_ session: Session) -> some View { modifier(AppLock(session: session)) }
}

// MARK: - The assistant's cards

/// The agent changed settings: what changed, and Undo (not for critical changes).
struct SettingsChangedCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    @State private var error: String?

    var body: some View {
        if let s = card.settings {
            MuseChatCard(title: card.undone == true ? "Settings change undone" : "Settings changed", symbol: "gearshape.fill") {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(s.changes, id: \.key) { c in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(MuseFormattedText.humanize(c.key.components(separatedBy: ".").last ?? c.key)).fontWeight(.medium)
                            Spacer(minLength: 8)
                            Text(show(c.from)).foregroundStyle(.secondary).strikethrough()
                            Image(systemName: "arrow.right").font(.caption2).foregroundStyle(.tertiary)
                            Text(show(c.to)).foregroundStyle(MuseTheme.accent).fontWeight(.medium)
                        }
                        .help(c.key)
                    }
                }
                .padding(10)
                .background(MuseTheme.canvas, in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
                if card.undone != true, s.undoable {
                    Button("Undo") {
                        Task { do { try await session.undoSettings(messageId) } catch { self.error = error.localizedDescription } }
                    }
                    .buttonStyle(MuseSecondaryButtonStyle())
                    .disabled(!session.isConnected)
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
        }
    }

    private func show(_ v: JSONValue?) -> String { Self.readable(v) }

    /// A setting's value in words: On/Off, lists as lists, no JSON.
    static func readable(_ v: JSONValue?) -> String {
        switch v {
        case nil, .null?: return "Not set"
        case .bool(let b)?: return b ? "On" : "Off"
        case .string(let s)?: return s.isEmpty ? "Empty" : s
        case .number(let n)?: return n == n.rounded() && abs(n) < 1e15 ? String(Int(n)) : String(n)
        case .array(let a)?: return a.isEmpty ? "None" : a.map { readable($0) }.joined(separator: ", ")
        case .object(let o)?:
            return o.isEmpty ? "None" : o.keys.sorted().map { "\(MuseFormattedText.humanize($0)): \(readable(o[$0]))" }.joined(separator: ", ")
        }
    }
}

/// A field for a secret the agent asked for: it goes straight to the server; the agent never sees it.
struct SecretRequestCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    @State private var value = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        if let s = card.secret {
            MuseChatCard(title: title(s), symbol: "key.fill", done: card.done == true, receipt: "Saved") {
                Text(s.reason).foregroundStyle(.secondary)
                if card.done == true {
                    Label("Saved", systemImage: "checkmark.circle").foregroundStyle(MuseTheme.sage)
                } else {
                    // Where an app password goes (security audit 2026-12-03, #13): the servers, and a change to them.
                    if let previous = s.previousServers {
                        let next = s.servers?.summary ?? "\(s.preset == "yahoo" ? "Yahoo" : "iCloud")'s own servers"
                        Label("Servers changed: from \(previous.summary) to \(next)", systemImage: "exclamationmark.triangle")
                            .font(.caption).foregroundStyle(MuseTheme.danger).fixedSize(horizontal: false, vertical: true)
                    } else if let servers = s.servers {
                        Label("Your password goes to \(servers.summary). Check these are your provider's.", systemImage: "server.rack")
                            .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                    museSecureField(placeholder(s), text: $value).textFieldStyle(MuseFieldStyle())
                    HStack {
                        Button(s.previousServers == nil ? "Save" : "Change servers and save") { save(s) }
                            .buttonStyle(MusePrimaryButtonStyle()).disabled(value.isEmpty || busy || !session.isConnected)
                        if busy { ProgressView().controlSize(.small) }
                    }
                    Label("I'll never see what you type here.", systemImage: "eye.slash").font(.caption).foregroundStyle(.secondary)
                }
                if let e = error ?? s.error { Text(e).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
        }
    }

    private func title(_ s: SecretRequestInfo) -> String {
        switch s.kind {
        // Plain names: the provider's label, not its ID.
        case .modelToken: return "Key for \(s.provider.map { ModelProvider(rawValue: $0)?.label ?? $0 } ?? "your AI model")"
        case .tavilyKey: return "Web search key (Tavily)"
        case .mailPassword: return "App password for \(s.email ?? "mail")"
        }
    }

    private func placeholder(_ s: SecretRequestInfo) -> String {
        s.kind == .mailPassword ? "App-specific password" : "Paste it here"
    }

    private func save(_ s: SecretRequestInfo) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await session.submitSecret(messageId, value: value, confirmServers: s.previousServers != nil)
                value = ""
            } catch is PasscodeCancelled {
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

/// A security notice: a wrong passcode, a critical change made on the server's machine, a new device (with
/// Remove, in case it wasn't the user: the same confirmation and passcode as Devices → Remove).
struct NoticeCard: View {
    let session: Session
    let card: CardPart
    @State private var confirmRemove: Device?
    @State private var busy = false
    @State private var error: String?
    @State private var notNow = false
    /// SOUL.md is open in its sheet, from the notice that the assistant changed it.
    @State private var showingSoul = false

    /// The keep-awake offer after the Mac slept mid-reply: a Mac only, the one place it applies; its
    /// buttons go once keep awake is on or the person said Not now.
    private var isKeepAwake: Bool { card.notice?.action?.kind == .keepAwake }
    private var offersKeepAwake: Bool { isKeepAwake && session.info?.power?.keepAwake != true && !notNow }
    private var shown: Bool {
        #if os(macOS)
        true
        #else
        !isKeepAwake
        #endif
    }

    /// The device a Remove action is for, while it's still paired (removed: the button goes). Never this device:
    /// the new device sees its own notice too.
    private var removable: Device? {
        guard let a = card.notice?.action, a.kind == .removeDevice,
              let d = session.devices.first(where: { $0.id == a.deviceId }), !d.isHost, !session.isThisDevice(d), !session.isGuestHere
        else { return nil }
        return d
    }

    var body: some View {
        if let n = card.notice, shown {
            let tint = n.level == .warning ? MuseTheme.danger : MuseTheme.accent
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Image(systemName: n.level == .warning ? "exclamationmark.shield.fill" : "info.circle.fill").foregroundStyle(tint)
                    // The server's words, shown as they are (a device's name is the device's, never Markdown).
                    Text(verbatim: n.text).foregroundStyle(.primary).fixedSize(horizontal: false, vertical: true)
                    if let d = removable {
                        Spacer(minLength: 8)
                        Button(busy ? "Removing…" : "Remove", role: .destructive) { confirmRemove = d }
                            .buttonStyle(MuseSecondaryButtonStyle())
                            .disabled(busy || !session.isConnected)
                            .accessibilityLabel("Remove \(session.deviceLabel(d))")
                    }
                    // The assistant changed SOUL.md (2026-11-30): the page opens, and its own Undo shows what it reverts.
                    if n.action?.kind == .showSoul {
                        Spacer(minLength: 8)
                        Button("Open SOUL.md") { showingSoul = true }
                            .buttonStyle(MuseSecondaryButtonStyle())
                            .disabled(!session.isConnected)
                            .accessibilityIdentifier("notice.showSoul")
                    }
                }
                if offersKeepAwake {
                    HStack(spacing: 8) {
                        Button(busy ? "Turning on…" : "Keep it awake", action: keepAwake).buttonStyle(MusePrimaryButtonStyle())
                        Button("Not now") { notNow = true }.buttonStyle(MuseSecondaryButtonStyle())
                    }
                    .disabled(busy || !session.isConnected)
                    Text("Turns on: Mac stays awake · disks stay awake (while plugged in)").font(.caption).foregroundStyle(.secondary)
                } else if isKeepAwake, session.info?.power?.keepAwake == true {
                    Label("Keep awake is on. Settings → Privacy & Security to change it.", systemImage: "checkmark.circle.fill")
                        .font(.caption).foregroundStyle(MuseTheme.sage)
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
            .font(.callout)
            .padding(.horizontal, 14).padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(tint.opacity(0.09), in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).strokeBorder(tint.opacity(0.2)))
            .confirmationDialog(confirmRemove.map { session.removeTitle($0) } ?? "",
                                isPresented: .init(get: { confirmRemove != nil }, set: { if !$0 { confirmRemove = nil } }),
                                titleVisibility: .visible) {
                Button("Remove", role: .destructive) {
                    guard let d = confirmRemove else { return }
                    remove(d)
                }
            }
            .sheet(isPresented: $showingSoul) {
                MemoryPageSheet(session: session, name: .soul, info: nil, changed: { _ in })
                    #if os(macOS)
                    .frame(minWidth: 520, idealWidth: 620, minHeight: 460, idealHeight: 620)
                    #endif
            }
        }
    }

    private func keepAwake() {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await session.setPower(keepAwake: true, keepDiskAwake: true) } catch { self.error = error.localizedDescription }
        }
    }

    private func remove(_ d: Device) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await session.removeDevice(d)
            } catch is PasscodeCancelled {
            } catch {
                // Already removed elsewhere, or a wrong passcode: said as the server says it.
                self.error = error.localizedDescription
            }
        }
    }
}

// MARK: - Settings → Passcode

struct PasscodeSettings: View {
    let session: Session
    @State private var choosing = false
    @State private var error: String?

    /// How soon the app locks, in words.
    private var lockAfter: String {
        let m = session.info?.appLock?.afterMinutes ?? 5
        return m == 0 ? "Every time it opens" : "After \(m) minute\(m == 1 ? "" : "s") in the background"
    }

    var body: some View {
        Section {
            if session.info?.passcode?.set == true {
                Button("Change passcode") { choosing = true }
                    .buttonStyle(MusePrimaryButtonStyle())
                // Not a picker that can't be picked: there's no call to change it, the assistant can.
                LabeledContent("Lock the app", value: lockAfter)
                Text("Ask your assistant to change how soon it locks.").font(.caption).foregroundStyle(.secondary)
            } else {
                Button("Set a passcode") { choosing = true }
                    .buttonStyle(MusePrimaryButtonStyle())
                Text("It locks the app on your devices (with Face ID or Touch ID as the shortcut). Approvals never ask for it.").font(.caption).foregroundStyle(.secondary)
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        } header: {
            Text("Passcode")
        } footer: {
            // Hosted, there's no machine of theirs to run it on (UX 5).
            if !session.isHosted { Text("Forgot it? On the machine running KrewBot: `krewbot passcode reset`").leadingFooter() }
        }
        .sheet(isPresented: $choosing) {
            PasscodeChooser(onChosen: { code in
                choosing = false
                Task {
                    do { try await session.setPasscode(code) } catch is PasscodeCancelled {} catch { self.error = error.localizedDescription }
                }
            }, onCancel: { choosing = false })
            .frame(minWidth: 320)
        }
    }
}
