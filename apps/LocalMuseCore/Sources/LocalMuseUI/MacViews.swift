import LocalMuseCore
import SwiftUI
#if os(macOS)
import AppKit
#endif

// MARK: - The Mac's capabilities (design §13, §14)

/// The same native permission guide as Settings → Privacy & Security. Opening it
/// never settles a card or retries the operation that requested access.
struct FullDiskAccessButton: View {
    let mac: any MacHost
    var onOpen: () -> Void = {}

    var body: some View {
        Button("Open System Settings") {
            onOpen()
            Task { await mac.openPermission("full-disk-access") }
        }
        .buttonStyle(MusePrimaryButtonStyle())
        .accessibilityIdentifier("permission.full-disk-access.open")
    }
}

private struct MacActionError: View {
    let error: any Error
    let mac: (any MacHost)?

    var body: some View {
        #if os(macOS)
        if let mac, let failure = error as? CookieReader.Failure, failure.requiresFullDiskAccess {
            Text("KrewBot needs Full Disk Access on this Mac. This gives it access beyond the selected site. After changing the setting, try again.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            FullDiskAccessButton(mac: mac)
        } else {
            message
        }
        #else
        message
        #endif
    }

    private var message: some View {
        Text(error.localizedDescription).font(.caption).foregroundStyle(MuseTheme.danger)
    }
}

/// A `mac_access` card (design §13): Messages has its own flow; every other kind asks for one macOS
/// permission before macOS would prompt mid-task.
struct MacAccessCard: View {
    let session: Session
    let messageId: String
    let card: CardPart

    var body: some View {
        if card.access?.kind == "messages" {
            MessagesAccessCard(session: session, messageId: messageId, card: card)
        } else if card.access?.kind == "this-mac" {
            ThisMacAccessCard(session: session, messageId: messageId, card: card)
        } else {
            MacPermissionCard(session: session, messageId: messageId, card: card)
        }
    }
}

/// The agent asks to turn on Messages (off by default). Only the Mac app can: it needs Full Disk Access.
struct MessagesAccessCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    private var busy: Bool { session.requests.pending.contains(.card(messageId)) }
    @State private var error: String?
    /// The user went to System Settings: when they come back with access granted, turn Messages on.
    @State private var openedSettings = false
    @State private var granted = false

    private var dismissed: Bool { card.declined == true }
    private var isOn: Bool { (card.done == true && !dismissed) || session.messagesOn }

    var body: some View {
        if let access = card.access {
            MuseChatCard(title: "Turn on Messages?", symbol: "message.fill", done: isOn || dismissed,
                         receipt: isOn ? "Messages is on" : "Messages stays off for now",
                         receiptSymbol: isOn ? "checkmark.circle.fill" : "minus.circle") {
                Text(access.reason).foregroundStyle(.secondary)
                if dismissed {
                    Text("Messages stays off for now.").foregroundStyle(.secondary)
                } else if isOn {
                    Label("Messages is on", systemImage: "checkmark.circle").foregroundStyle(MuseTheme.sage)
                } else if let mac = session.macHost {
                    if granted {
                        HStack(spacing: 10) {
                            Button("Turn on") { turnOn() }.buttonStyle(MusePrimaryButtonStyle()).disabled(busy || !session.isConnected)
                            notNow
                            if busy { ProgressView().controlSize(.small) }
                        }
                        Text("I'll be able to read your messages on this Mac, and I'll always ask before sending one.")
                            .font(.caption).foregroundStyle(.secondary)
                    } else {
                        Text("If you grant Full Disk Access, KrewBot will turn on Messages when you return.")
                            .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        HStack(spacing: 10) {
                            FullDiskAccessButton(mac: mac) { openedSettings = true }
                                .disabled(busy)
                            notNow
                        }
                    }
                } else {
                    Text("This can only be turned on at your Mac, in KrewBot.").font(.caption).foregroundStyle(.secondary)
                    HStack(spacing: 10) {
                        RemindOnMacButton(session: session, messageId: messageId, error: $error)
                        notNow
                    }
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
            .onAppear { if !isOn { granted = session.macHost?.messagesReadable == true } }
            // Turned on elsewhere (Settings → This Mac): mark the card done through the usual path.
            .task(id: session.isConnected) {
                if card.done != true, session.isConnected, session.messagesOn {
                    turnOn()
                }
            }
            #if os(macOS)
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
                granted = session.macHost?.messagesReadable == true
                if granted && openedSettings && card.done != true {
                    openedSettings = false
                    turnOn()
                }
            }
            #endif
        }
    }

    private var notNow: some View {
        DeclineCardButton(session: session, messageId: messageId, error: $error)
            .buttonStyle(MuseQuietButtonStyle()).disabled(busy)
    }

    private func turnOn() {
        session.requests.run(.card(messageId), error: $error) { try await session.turnOnMessages(answering: messageId) }
    }
}

/// An assistant called a Mac tool on a Mac that hasn't let it (security #27): "This Mac hasn't allowed <name> to use
/// it", with its switch ("Let <name> use this Mac", also in Settings → This Mac). On another device it can only be
/// turned on at that Mac.
struct ThisMacAccessCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    private var busy: Bool { session.requests.pending.contains(.card(messageId)) }
    @State private var error: String?

    private var name: String { session.info?.assistantName ?? session.credentials.name }
    private var isOn: Bool { (card.done == true && card.declined != true) || (session.macHost != nil && session.macUse.allowed) }

    var body: some View {
        MuseChatCard(title: session.macHost != nil ? "This Mac hasn't allowed \(name) to use it" : "Your Mac hasn't allowed \(name) to use it",
                     symbol: "laptopcomputer", done: isOn || card.declined == true,
                     receipt: isOn ? "\(name) can use this Mac" : "Not now",
                     receiptSymbol: isOn ? "checkmark.circle.fill" : "minus.circle") {
            if isOn || card.declined == true {
                Text(isOn ? "\(name) can use this Mac." : "Not now").foregroundStyle(.secondary)
            } else if session.macHost != nil {
                Text("Its Mac tools (Calendar, Contacts, Notes, Messages…) run on this Mac only if you let it. You can change this in Settings → This Mac.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 10) {
                    Button("Let \(name) use this Mac") { allow() }.buttonStyle(MusePrimaryButtonStyle()).disabled(busy || !session.isConnected)
                    DeclineCardButton(session: session, messageId: messageId, error: $error)
                        .buttonStyle(MuseQuietButtonStyle()).disabled(busy)
                    if busy { ProgressView().controlSize(.small) }
                }
            } else {
                Text("This can only be allowed at your Mac, in KrewBot's Settings → This Mac.").font(.caption).foregroundStyle(.secondary)
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
        // Allowed elsewhere (Settings → This Mac): mark the card done through the usual path.
        .task(id: session.isConnected) {
            if card.done != true, session.isConnected, session.macHost != nil, session.macUse.allowed {
                allow()
            }
        }
    }

    private func allow() {
        session.requests.run(.card(messageId), error: $error) { try await session.setMacAllowed(true, answering: messageId) }
    }
}

/// The agent asks to import a site's cookies from the user's own browser; the Mac app reads them.
struct CookieImportCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    @State private var allSites = false
    private var busy: Bool { session.requests.pending.contains(.card(messageId)) }
    @State private var importError: (any Error)?
    @State private var error: String?

    var body: some View {
        if let info = card.cookies {
            MuseChatCard(title: "Import cookies from \(info.browser.displayName)\(info.site.map { " for **\($0)**" } ?? "")?", symbol: "key.horizontal.fill", done: card.done == true,
                         receipt: card.declined == true ? "Not now" : "Imported \(info.imported ?? 0) cookies from \(info.browser.displayName)") {
                Text(info.reason).foregroundStyle(.secondary)
                if card.declined == true {
                    Label("Not now", systemImage: "minus.circle").foregroundStyle(.secondary)
                } else if card.done == true {
                    Label("Imported \(info.imported ?? 0) cookies", systemImage: "checkmark.circle").foregroundStyle(MuseTheme.sage)
                } else if session.macHost != nil {
                    Toggle("All sites", isOn: $allSites)
                    if allSites {
                        Text("Every site you're logged into in \(info.browser.displayName) will be logged in in the assistant's browser too.")
                            .font(.caption).foregroundStyle(MuseTheme.danger)
                    }
                    HStack {
                        Button("Import") { importNow(info) }.buttonStyle(MusePrimaryButtonStyle()).disabled(busy || !session.isConnected)
                        notNow
                        if busy { ProgressView().controlSize(.small) }
                    }
                    Text("My browser gets the logins; I only learn how many cookies came over.")
                        .font(.caption).foregroundStyle(.secondary)
                } else {
                    Text("This is done on your Mac, in KrewBot.").font(.caption).foregroundStyle(.secondary)
                    HStack {
                        RemindOnMacButton(session: session, messageId: messageId, error: $error)
                        notNow
                    }
                }
                if let importError, card.done != true { MacActionError(error: importError, mac: session.macHost) }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
        }
    }

    /// "Not now": the assistant goes on without the logins.
    private var notNow: some View {
        DeclineCardButton(session: session, messageId: messageId, error: $error)
            .buttonStyle(MuseSecondaryButtonStyle())
            .disabled(busy || !session.isConnected)
    }

    private func importNow(_ info: CookieImportInfo) {
        let site = allSites ? nil : info.site
        session.requests.run(.card(messageId), report: { error = nil; importError = $0 }) {
            try await session.importCookies(from: info.browser, site: site, answering: messageId)
        }
    }
}

/// Settings → This Mac: whether this assistant may use this Mac (security #27), its Messages, and importing cookies by hand.
struct MacSettingsCard: View {
    let session: Session
    @State private var allowed = false
    @State private var messages = false
    @State private var browser: CookieBrowser = .chrome
    @State private var site = ""
    @State private var status: String?
    @State private var error: (any Error)?
    @State private var busy = false

    var body: some View {
        Group {
            Toggle("Let \(session.info?.assistantName ?? session.credentials.name) use this Mac", isOn: .init(get: { allowed }, set: { on in setAllowed(on) }))
            Text(session.ownsAssistant ? "Its Mac tools (Calendar, Contacts, Notes, Messages…) run on this Mac."
                 : "Off until you turn it on: this assistant isn't yours, so its Mac tools don't run on this Mac unless you let it.")
                .font(.caption).foregroundStyle(.secondary)
            Toggle("Messages", isOn: .init(get: { messages }, set: { on in setMessages(on) })).disabled(!allowed)
            if session.info?.browser?.engine == "your-chrome" {
                // The assistant browses in the user's own Chrome: it's signed in where they are, nothing to import.
                Text("Cookies: the assistant browses in your own Chrome, so it's already signed in wherever you are in Chrome. Nothing to import.")
                    .font(.caption).foregroundStyle(.secondary)
            } else {
                Picker("Import cookies from", selection: $browser) {
                    ForEach(CookieBrowser.allCases) { Text($0.displayName).tag($0) }
                }
                HStack {
                    museTextField("Site, e.g. linkedin.com (empty: all sites)", text: $site)
                        .textFieldStyle(MuseFieldStyle())
                        .autocorrectionDisabled()
                    Button("Import") { importNow() }.buttonStyle(MuseSecondaryButtonStyle()).disabled(busy || !session.isConnected)
                }
            }
            if let status { Text(status).font(.caption).foregroundStyle(.secondary) }
            if let error { MacActionError(error: error, mac: session.macHost) }
        }
        .onAppear {
            allowed = session.macUse.allowed
            messages = session.messagesOn
        }
    }

    private func setAllowed(_ on: Bool) {
        error = nil
        allowed = on
        Task {
            do { try await session.setMacAllowed(on) } catch { self.error = error }
            messages = session.messagesOn
        }
    }

    private func setMessages(_ on: Bool) {
        error = nil
        Task {
            if on {
                do {
                    try await session.turnOnMessages()
                    messages = true
                } catch {
                    self.error = error
                    messages = false
                }
            } else {
                await session.turnOffMessages()
                messages = false
            }
        }
    }

    private func importNow() {
        busy = true
        error = nil
        status = nil
        let s = Cookie.site(typed: site)
        Task {
            defer { busy = false }
            do {
                let n = try await session.importCookies(from: browser, site: s.isEmpty ? nil : s)
                status = "Imported \(n) cookies from \(browser.displayName)."
            } catch { self.error = error }
        }
    }
}

// MARK: - Optional setup (decisions of 2026-11-07)

/// The agent offers a piece of setup (most of all in its first-run greeting): connecting services, pairing
/// a device, a key. A connection card shows only the services asked for, with their logos.
struct SetupCard: View {
    let session: Session
    let card: CardPart
    @State private var pairing: PairingCode?
    @State private var error: String?

    @State private var tavily = ""
    @State private var model = ModelChoice()

    var body: some View {
        // Hosted: devices join through the account and there's no tailnet, so these cards don't apply (UX 5).
        if let setup = card.setup, !(session.isHosted && [.iphone, .mac, .tailscale].contains(setup.what)) {
            MuseChatCard(title: title(setup), symbol: Self.icon(setup.what), logos: setup.connectionIds, done: done(setup), receipt: receipt(setup)) {
                Text(setup.reason).foregroundStyle(.secondary)
                switch setup.what {
                case .connection, .google, .microsoft, .mail: ConnectionSetup(session: session, setup: setup)
                case .iphone: iphone
                case .mac: pairing(what: "Mac")
                case .tailscale: TailscaleCard(session: session)
                case .model: modelForm
                case .webSearch: webSearch
                case .passcode: passcode
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
        }
    }

    /// A connection card is done when the server says so (the rule that also tells the assistant); the
    /// others from the live state.
    private func done(_ setup: SetupCardInfo) -> Bool {
        setup.isConnection ? card.done == true : receipt(setup) != nil
    }

    /// What's already done, as a one-line receipt; nil while the step is still open.
    private func receipt(_ setup: SetupCardInfo) -> String? {
        switch setup.what {
        case .connection, .google, .microsoft, .mail: card.done == true ? ConnectionSetup.receipt(session: session, setup: setup) : nil
        case .iphone: session.devices.first { $0.platform == .iphone }.map { "\(session.deviceLabel($0)) is paired" }
        case .passcode: session.info?.passcode?.set == true ? "A passcode is set" : nil
        case .webSearch: session.info?.webSearch.tavilyKey == true ? "A Tavily key is saved" : nil
        default: nil
        }
    }

    func title(_ setup: SetupCardInfo) -> String {
        setup.isConnection ? "Connect " + ConnectionSetup.names(session: session, setup: setup) : Self.title(setup.what)
    }

    static func title(_ w: SetupCardInfo.What) -> String {
        switch w {
        case .connection: "Connect"
        case .google: "Connect Google"
        case .microsoft: "Connect Outlook / Microsoft 365"
        case .mail: "Connect iCloud, Yahoo or other mail"
        case .iphone: "Use on your iPhone"
        case .mac: "Use on another Mac"
        case .tailscale: "Reach KrewBot over your tailnet"
        case .model: "Model"
        case .webSearch: "Web search key"
        case .passcode: "Set a passcode"
        }
    }

    static func icon(_ w: SetupCardInfo.What) -> String {
        switch w {
        case .connection: "link"
        case .google, .microsoft, .mail: "envelope.fill"
        case .iphone: "iphone"
        case .mac: "laptopcomputer"
        case .tailscale: "network"
        case .model: "cpu.fill"
        case .webSearch: "magnifyingglass"
        case .passcode: "lock.fill"
        }
    }

    @ViewBuilder private func pairing(what: String) -> some View {
        if session.canPairDevices {
            PairingFlow(session: session, kind: .mac, pairing: $pairing, error: $error) { begin in
                Button("Add device", systemImage: "plus", action: begin)
                    .buttonStyle(MusePrimaryButtonStyle())
                    .disabled(!session.isConnected)
                Text("Install KrewBot on the \(what), then scan the code or open the link there.").font(.caption).foregroundStyle(.secondary)
            }
        } else {
            Text("Pair it from KrewBot on a Mac, or run `krewbot pair` on the server.").font(.caption).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var modelForm: some View {
        Form { ModelFields(choice: $model, storage: session.keyStorageNote, session: session) }.formStyle(.grouped).textFieldStyle(MuseFieldStyle()).frame(maxHeight: 260)
        Button("Save") {
            Task {
                do { try await model.save(to: session) } catch is PasscodeCancelled {} catch { self.error = error.localizedDescription }
            }
        }
        .buttonStyle(MusePrimaryButtonStyle())
        .disabled(!model.isComplete || !session.isConnected)
    }

    @ViewBuilder private var webSearch: some View {
        if session.info?.webSearch.tavilyKey == true {
            Label("A Tavily key is saved", systemImage: "checkmark.circle").font(.callout).foregroundStyle(.secondary)
        } else {
            museSecureField("Tavily API key", text: $tavily).textFieldStyle(MuseFieldStyle())
            Button("Save") {
                Task { do { try await session.setTavilyKey(tavily); tavily = "" } catch { self.error = error.localizedDescription } }
            }
            .buttonStyle(MusePrimaryButtonStyle())
            .disabled(tavily.isEmpty || !session.isConnected)
        }
    }

    @ViewBuilder private var passcode: some View {
        if session.info?.passcode?.set == true {
            Label("A passcode is set", systemImage: "checkmark.circle").font(.callout).foregroundStyle(.secondary)
        } else {
            Form { PasscodeSettings(session: session) }.formStyle(.grouped).frame(maxHeight: 160)
        }
    }

    @ViewBuilder private var iphone: some View {
        if let phone = session.devices.first(where: { $0.platform == .iphone }) {
            Label("\(session.deviceLabel(phone)) is paired", systemImage: "checkmark.circle").font(.callout).foregroundStyle(.secondary)
        } else if session.canPairDevices {
            PairingFlow(session: session, pairing: $pairing, error: $error) { begin in
                Button("Add device", systemImage: "plus", action: begin)
                    .buttonStyle(MusePrimaryButtonStyle())
                    .disabled(!session.isConnected)
                Text("Install KrewBot on your iPhone, then scan the code with it.").font(.caption).foregroundStyle(.secondary)
            }
        } else {
            Text(session.info?.headless == true
                 ? "Pair it from a Mac paired with this server, or run `krewbot pair` on the server."
                 : "Pair it from KrewBot on your Mac.").font(.caption).foregroundStyle(.secondary)
        }
    }
}

/// "Remind me on my Mac": a notification there, where only it can be granted (design §13).
struct RemindOnMacButton: View {
    let session: Session
    let messageId: String
    @Binding var error: String?
    @State private var sent = false

    var body: some View {
        // The Mac is locked; once it's unlocked the card carries on by itself.
        if let note = session.unlockMacNote {
            Label(note, systemImage: "lock.fill").font(.callout).foregroundStyle(.secondary)
        }
        Button(sent ? "Reminder sent" : "Remind me on my Mac") {
            session.requests.run(.card(messageId), error: $error) {
                try await session.remindOnMac(messageId)
                sent = true
            }
        }
        .buttonStyle(MusePrimaryButtonStyle())
        .disabled(sent || session.requests.pending.contains(.card(messageId)) || !session.isConnected)
    }
}

/// One macOS permission a task needs (a `mac_access` card other than Messages), asked before macOS would
/// prompt. On the Mac: Allow (macOS's own prompt, when it never asked) or Open Mac Settings (when already
/// decided), Don't allow and Check again; the task carries on by itself once it's on (the server watches).
/// On the iPhone: it can only be granted at the Mac, with Remind me on my Mac. Start at login is offered
/// with the same card.
struct MacPermissionCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    @State private var local: MacPermission?
    private var busy: Bool { session.requests.pending.contains(.card(messageId)) }
    @State private var opened = false
    @State private var error: String?

    private var kind: String { card.access?.kind ?? "" }
    private var diskAccess: Bool { kind == "full-disk-access" }
    private var loginItem: Bool { kind == "login-item" }
    private var title: String { Self.titles[kind] ?? "Allow this on your Mac?" }
    static let titles = [
        "automation-notes": "Let KrewBot use Notes?", "automation-messages": "Let KrewBot use Messages?",
        "automation-finder": "Let KrewBot use the Finder?", "automation-chrome": "Let KrewBot use Chrome?",
        "screen-recording": "Let KrewBot see a window?", "contacts": "Let KrewBot use Contacts?",
        "calendars": "Let KrewBot use Calendar?", "reminders": "Let KrewBot use Reminders?",
        "login-item": "Start KrewBot at login?", "full-disk-access": "Check browser profiles on your Mac?",
    ]

    var body: some View {
        if let access = card.access {
            let declined = card.declined == true
            MuseChatCard(title: title, symbol: loginItem ? "power" : "lock.shield", done: card.done == true,
                         receipt: declined ? (loginItem || diskAccess ? "Not now" : "Not allowed") : (loginItem ? "KrewBot starts at login" : "Allowed"),
                         receiptSymbol: declined ? "minus.circle" : "checkmark.circle.fill") {
                Text(access.reason).foregroundStyle(.secondary)
                if card.done != true {
                    if let mac = session.macHost {
                        if let local, !loginItem && !diskAccess {
                            Text(opened ? "System Settings is open: \(local.howTo)" : local.howTo)
                                .font(.caption).foregroundStyle(opened ? MuseTheme.accent : .secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        WrapLayout(spacing: 10) {
                            if loginItem {
                                Button("Start at login") { act { await mac.setPermission(kind, on: true) } }
                                    .buttonStyle(MusePrimaryButtonStyle())
                            } else if diskAccess {
                                FullDiskAccessButton(mac: mac)
                            } else {
                                Button(local?.canRequest == true ? "Allow" : "Open Mac Settings") {
                                    if local?.canRequest != true { opened = true }
                                    act { await mac.openPermission(kind) }
                                }
                                .buttonStyle(MusePrimaryButtonStyle())
                            }
                            if !loginItem { Button("Check again") { act {} }.buttonStyle(MuseSecondaryButtonStyle()) }
                            decline
                            if busy { ProgressView().controlSize(.small) }
                        }
                        .disabled(busy || !session.isConnected)
                    } else {
                        Text(loginItem ? "This is set at your Mac, in KrewBot." : "This can only be allowed at your Mac.")
                            .font(.caption).foregroundStyle(.secondary)
                        WrapLayout(spacing: 10) {
                            RemindOnMacButton(session: session, messageId: messageId, error: $error)
                            if !loginItem {
                                Button("Check again") { check() }.buttonStyle(MuseSecondaryButtonStyle()).disabled(busy || !session.isConnected)
                            }
                            decline
                        }
                    }
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
            .task { await refresh() }
            #if os(macOS)
            // Back from System Settings: if it's on now, the server finds it at once.
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
                guard card.done != true else { return }
                Task { await refresh(); if local?.state == .on { check() } }
            }
            #endif
        }
    }

    private var decline: some View {
        DeclineCardButton(session: session, messageId: messageId, error: $error, title: loginItem || diskAccess ? "Not now" : "Don't allow")
            .buttonStyle(MuseQuietButtonStyle())
    }

    /// This Mac's own reading (the Mac app only), for Allow vs Open Mac Settings and how to change it.
    private func refresh() async {
        guard let mac = session.macHost, card.done != true else { return }
        local = await mac.permissions().first { $0.id == kind }
    }

    /// Does it on this Mac, then asks the server to check: done once it's on, and the task carries on.
    private func act(_ work: @escaping () async -> Void) {
        session.requests.run(.card(messageId), error: $error) {
            await work()
            await refresh()
            try await session.checkMacAccess(messageId)
        }
    }

    private func check() {
        session.requests.run(.card(messageId), error: $error) { try await session.checkMacAccess(messageId) }
    }
}
