import AuthenticationServices
import LocalMuseCore
import SwiftUI

// MARK: - Connectors (design §15)

/// Opens a connector's sign-in page in the system's web sign-in sheet and hands the
/// `krewbot://oauth/callback?…` it returns to the server, which finishes the sign-in. The sheet uses the
/// default browser's own session (`.shared`), so the person is already signed in to Google, Composio and
/// the rest there; a private session made them sign in from scratch in an empty window (2026-11-15).
@MainActor
struct ConnectorSignInRunner {
    let session: Session
    let web: WebAuthenticationSession

    func run(_ authUrl: URL?) async throws {
        guard let authUrl else { return }
        let callback = try await web.authenticate(using: authUrl, callbackURLScheme: "krewbot", preferredBrowserSession: .shared)
        try await session.completeConnectorSignIn(callback)
    }
}

/// Signs in to the person's own Composio account: Composio's page, then back to the app.
@MainActor
struct ComposioSignInRunner {
    let session: Session
    let web: WebAuthenticationSession

    func run() async throws {
        guard let authUrl = try await session.setUpComposio() else { return }
        let callback = try await web.authenticate(using: authUrl, callbackURLScheme: "krewbot", preferredBrowserSession: .shared)
        try await session.completeComposioSignIn(callback)
    }
}

/// Settings → Connections: the user's other apps (connectors), and Add an app (the search and directory).
struct ConnectorsCard: View {
    let session: Session

    var body: some View {
        ForEach(session.connectors) { c in ConnectorLink(session: session, connector: c) }
        NavigationLink(value: AllConnectionsRoute()) {
            Label("Add an app…", systemImage: "plus")
        }
        .accessibilityIdentifier("connections.addApp")
    }
}

/// One connector in "Your apps": its logo, name and status; opens its tools and switches.
struct ConnectorLink: View {
    let session: Session
    let connector: Connector

    var body: some View {
        NavigationLink(value: ConnectorRoute(id: connector.id)) {
            HStack(spacing: 12) {
                // A logo that ships in the app first (crisp), then one the server keeps, then the plain tile.
                if let logo = connector.logo { ConnectionIcon(id: logo) } else if let key = connector.logoKey { ServerLogo(session: session, key: key) } else { ConnectionIcon(id: "connector") }
                VStack(alignment: .leading, spacing: 2) {
                    Text(connector.name)
                    Text(statusLine).font(.caption).foregroundStyle(connector.status == .ok && connector.enabled ? Color.secondary : Color.orange)
                }
            }
        }
        .accessibilityIdentifier("connections.connector.\(connector.id)")
    }

    private var statusLine: String {
        if !connector.enabled { return "Off" }
        switch connector.status {
        // Apps through Composio find their actions by search, so a count says little.
        case .ok:
            let tools = connector.tools.count == 1 ? "1 tool" : "\(connector.tools.count) tools"
            return connector.isComposio ? "via Composio" : connector.isOnMac ? "On \(connector.url) · \(tools)" : tools
        case .needsSignin: return "Needs sign-in"
        case .error, .unknown: return connector.error ?? "Not working"
        }
    }
}

struct ConnectorDetail: View {
    let session: Session
    let connectorId: String
    @State private var busy = false
    @State private var error: String?
    @State private var confirmRemove = false
    @State private var removeAccount: ConnectorAccount?
    @State private var accountFields: [AppField]?
    @Environment(\.webAuthenticationSession) private var web
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        if let c = session.connectors.first(where: { $0.id == connectorId }) {
            Form {
                Section {
                    if c.isComposio {
                        LabeledContent("Connected through", value: "Composio")
                    } else if c.isOnMac {
                        LabeledContent("Runs on", value: c.url)
                    } else {
                        LabeledContent("Address", value: c.url).textSelection(.enabled)
                    }
                    Toggle("On", isOn: .init(get: { c.enabled }, set: { on in act { try await session.setConnectorEnabled(c.id, on) } }))
                    if c.status != .ok {
                        if let e = c.error { Text(e).font(.callout).foregroundStyle(.orange) }
                        Button("Sign in") {
                            act { try await ConnectorSignInRunner(session: session, web: web).run(try await session.connectorSignIn(c.id)) }
                        }
                        .buttonStyle(MusePrimaryButtonStyle())
                    }
                    if busy { ProgressView().controlSize(.small) }
                    if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
                } footer: {
                    if c.isOnMac { Text("Works while that Mac is awake with KrewBot open, and only in your own chats.").leadingFooter() }
                }
                if !c.isOnMac { accountsSection(c) }
                // Google Calendar and Outlook through Composio are read for friends too (friends.md, 2026-11-25).
                if c.isComposio, ["googlecalendar", "outlook"].contains(c.url.replacingOccurrences(of: "composio:", with: "").lowercased()),
                   let line = session.calendarSharedWithFriends {
                    Section {
                        Text(line).accessibilityIdentifier("connector.friendsCalendar")
                    } footer: {
                        Text("Their assistants can read your calendar at that level unless this app is off. Change it in Friends.").leadingFooter()
                    }
                }
                Section {
                    choicePicker("All tools", choice: c.choice, auto: "Each tool's default", id: "connector.permission") { v in
                        try await session.setConnectorPermission(c.id, v)
                    }
                    if c.tools.isEmpty { Text("No tools yet. Sign in to load them.").foregroundStyle(.secondary) }
                    ForEach(c.tools) { tool in
                        choicePicker(tool.title ?? tool.name, note: tool.description, choice: tool.choice, auto: "Auto · \(tool.effective.label)",
                                     id: "tool.\(tool.name)") { v in
                            try await session.setConnectorPermission(c.id, tool: tool.name, v)
                        }
                    }
                } header: {
                    Text("Tools")
                } footer: {
                    Text("Auto: reading and ordinary changes run on their own; deleting, sending, posting, sharing, paying and deploying ask you first. Deny hides a tool from the assistant.").leadingFooter()
                }
                Section {
                    Button("Remove app", role: .destructive) { confirmRemove = true }
                        .buttonStyle(MuseSecondaryButtonStyle(tint: MuseTheme.danger))
                }
            }
            .formStyle(.grouped)
            .navigationTitle(c.name)
            .confirmationDialog("Remove \(c.name)?", isPresented: $confirmRemove, titleVisibility: .visible) {
                Button("Remove", role: .destructive) {
                    act {
                        try await session.removeConnector(c.id)
                        dismiss()
                    }
                }
            } message: {
                Text(c.isComposio ? "Its account is disconnected at Composio too."
                     : c.isOnMac ? "It stops, and \(c.url) forgets its setup. The program itself stays installed." : "Its sign-in is forgotten too.")
            }
            .confirmationDialog("Remove \(removeAccount?.label ?? "")?", isPresented: .init(get: { removeAccount != nil }, set: { if !$0 { removeAccount = nil } }),
                                titleVisibility: .visible) {
                Button("Remove", role: .destructive) {
                    if let a = removeAccount { act { try await session.removeConnector(a.id) } }
                }
            } message: {
                Text("\(c.name) keeps working with its other accounts.")
            }
            .sheet(isPresented: .init(get: { accountFields != nil }, set: { if !$0 { accountFields = nil } })) {
                AppFieldsSheet(session: session, appId: c.id, name: c.name, fields: accountFields ?? [], accountOf: c.id)
            }
        } else {
            ContentUnavailableView("Removed", systemImage: "puzzlepiece.extension")
        }
    }

    /// Its accounts: each signed in again or removed on its own, and Add account.
    @ViewBuilder
    private func accountsSection(_ c: Connector) -> some View {
        Section {
            ForEach(c.accounts ?? []) { a in
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(a.label)
                        if a.status != .ok {
                            Text(a.status == .needsSignin ? "Needs sign-in" : a.error ?? "Not working").font(.caption).foregroundStyle(.orange)
                        }
                    }
                    Spacer()
                    Menu {
                        if a.status != .ok {
                            Button("Sign in again", systemImage: "arrow.clockwise") {
                                act { try await ConnectorSignInRunner(session: session, web: web).run(try await session.connectorSignIn(a.id)) }
                            }
                        }
                        Button("Remove from \(c.name)", systemImage: "minus.circle", role: .destructive) { removeAccount = a }
                    } label: {
                        Image(systemName: "ellipsis").frame(width: 30, height: 30).background(Circle().fill(MuseTheme.wash))
                    }
                    .menuStyle(.button)
                    .buttonStyle(.plain)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .accessibilityLabel("Options for \(a.label)")
                }
            }
            Button("Add account") {
                act { accountFields = try await AppConnectFlow(session: session, web: web).run(c.id, accountOf: c.id) }
            }
            .foregroundStyle(Color.accentColor)
            .buttonStyle(.borderless)
            .disabled(busy || !session.isConnected)
            .accessibilityIdentifier("connector.addAccount")
        } header: {
            Text("Accounts")
        } footer: {
            if c.accounts == nil { Text("Another \(c.name) account, such as work and personal. The assistant then asks which one to use.").leadingFooter() }
        }
    }

    /// Allow / Ask / Deny, or Auto (nil: the default the server works out).
    private func choicePicker(_ title: String, note: String? = nil, choice: PermissionValue?, auto: String, id: String,
                              set: @escaping (PermissionValue?) async throws -> Void) -> some View {
        Picker(selection: .init(get: { choice }, set: { v in act { try await set(v) } })) {
            Text(auto).tag(PermissionValue?.none)
            ForEach(PermissionValue.allCases, id: \.self) { Text($0.label).tag(PermissionValue?.some($0)) }
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                if let note, !note.isEmpty { Text(note).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
            }
        }
        .pickerStyle(.menu)
        .disabled(!session.isConnected)
        .accessibilityIdentifier(id)
    }

    private func act(_ work: @escaping () async throws -> Void) {
        runConnectionAction($busy, $error, work)
    }
}

/// Adding a connector by its URL (from Settings or the agent's request card), then signing in.
struct AddConnectorForm: View {
    let session: Session
    let request: ConnectorRequest?
    let messageId: String?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.webAuthenticationSession) private var web
    @State private var url = ""
    @State private var name = ""
    @State private var clientId = ""
    @State private var clientSecret = ""
    @State private var showClient = false
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        MuseSheet(symbol: "puzzlepiece.extension.fill", title: request.map { "Add \($0.name)" } ?? "Add connector",
                  note: "The service's connector address, from its website. You'll sign in to it next; KrewBot keeps the sign-in "
                      + (session.info?.headless == true || session.isHosted ? "with your assistant." : "on your Mac."),
                  actionTitle: "Add", canAct: !url.trimmingCharacters(in: .whitespaces).isEmpty, busy: busy, error: error,
                  minHeight: 380, action: add) {
            VStack(alignment: .leading, spacing: 10) {
                museTextField("Address (https://…)", text: $url)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    .keyboardType(.URL)
                    #endif
                museTextField("Name (optional)", text: $name)
                Divider().padding(.vertical, 4)
                DisclosureGroup("Client ID (only if the service asks for one)", isExpanded: $showClient) {
                    VStack(spacing: 10) {
                        museTextField("Client ID", text: $clientId).autocorrectionDisabled()
                        museSecureField("Client secret (optional)", text: $clientSecret)
                    }
                    .padding(.top, 8)
                }
                .font(.callout)
            }
            .museCard()
        }
        .onAppear {
            if let r = request {
                url = r.url
                name = r.name
            }
        }
    }

    private func add() {
        busy = true
        error = nil
        let p = ConnectorAdd(
            url: url.trimmingCharacters(in: .whitespaces),
            name: name.isEmpty ? nil : name,
            clientId: clientId.isEmpty ? nil : clientId,
            clientSecret: clientSecret.isEmpty ? nil : clientSecret,
            messageId: messageId,
            // A server added by its address hasn't been vetted: everything asks until the user says otherwise.
            untested: true
        )
        Task {
            defer { busy = false }
            do {
                let authUrl = try await session.addConnector(p)
                try await ConnectorSignInRunner(session: session, web: web).run(authUrl)
                dismiss()
            } catch {
                // Added but not signed in yet: Settings shows "Needs sign-in".
                if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin { dismiss() } else { self.error = error.localizedDescription }
            }
        }
    }
}

#if os(macOS)
/// Adding an MCP server that runs as a program on this Mac: paste its setup, then see exactly what will run and approve it.
struct AddMacServerSheet: View {
    let session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var setup = ""
    @State private var servers: [MacMCPServer] = []
    @State private var adding: Task<Void, Never>?
    @State private var busy = false
    @State private var error: String?
    private var name: String { session.info?.assistantName ?? session.credentials.name }

    var body: some View {
        let review = !servers.isEmpty
        MuseSheet(symbol: "desktopcomputer", title: review ? "Run this on your Mac?" : "Add from this Mac",
                  note: review
                      ? "It runs as you, so it can read and change what you can. Only run one you trust. It doesn't get KrewBot's macOS permissions: macOS asks you if it needs one."
                      : "For an app or tool on this Mac that has an MCP server. Paste the setup from its website; it starts with \u{201C}mcpServers\u{201D}.",
                  actionTitle: review ? "Run and add" : "Continue",
                  canAct: review ? session.macUse.allowed : !setup.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, busy: busy, error: error,
                  minHeight: 420, action: review ? add : read) {
            if review {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(servers) { s in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(s.name).font(.headline)
                            Text(s.commandLine).font(.callout.monospaced()).textSelection(.enabled)
                                .accessibilityIdentifier("macServer.command")
                            if !s.env.isEmpty {
                                Text("With \(s.env.keys.sorted().joined(separator: ", ")), kept in this Mac's Keychain.")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    Button("Change the setup") { servers = []; error = nil }.buttonStyle(.borderless).disabled(busy)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .museCard()
                // It runs with the Mac's other tools: the same switch as Settings → This Mac, asked here instead of after.
                if !session.macUse.allowed {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("First let \(name) use this Mac. Its Mac tools (Calendar, Contacts, Notes, Messages…) run on this Mac only if you let it. You can change this in Settings → This Mac.")
                            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        Button("Let \(name) use this Mac", action: allow)
                            .buttonStyle(MuseQuietButtonStyle()).disabled(busy || !session.isConnected)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            } else {
                TextEditor(text: $setup)
                    .font(.callout.monospaced())
                    .scrollContentBackground(.hidden)
                    .frame(minHeight: 150)
                    .autocorrectionDisabled()
                    .accessibilityLabel("Setup")
                    .accessibilityIdentifier("macServer.setup")
                    .museCard()
            }
        }
        .onDisappear { adding?.cancel() } // Cancel while it starts: it isn't added
    }

    private func allow() {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await session.setMacAllowed(true) } catch { self.error = error.localizedDescription }
        }
    }

    private func read() {
        error = nil
        // Text copied from a web page may carry curly quotes.
        let plain = setup.replacingOccurrences(of: "\u{201C}", with: "\"").replacingOccurrences(of: "\u{201D}", with: "\"")
        do { servers = try MacMCPServer.parse(plain) } catch { self.error = error.localizedDescription }
    }

    private func add() {
        busy = true
        error = nil
        adding = Task {
            defer { busy = false }
            do {
                // One that's added leaves the list, so trying again after a failure doesn't add it twice.
                while let next = servers.first {
                    try await session.addMacServer(next)
                    if servers.count == 1 { break }
                    servers.removeFirst()
                }
                dismiss()
            } catch { self.error = error.localizedDescription }
        }
    }
}
#endif

/// The agent's request in a chat ("Connect Linear", design §15): Add opens the add-and-sign-in sheet;
/// for an app that's added but not working, Reconnect signs in again and Turn on turns it on.
struct ConnectorRequestCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    @State private var open = false
    @State private var busy = false
    @State private var error: String?
    @State private var fields: [AppField]?
    @Environment(\.webAuthenticationSession) private var web

    var body: some View {
        if let req = card.connector {
            let action = req.action ?? .add
            MuseChatCard(title: title(req, action), symbol: "puzzlepiece.extension.fill", logos: req.logo.map { [$0] } ?? [],
                         tile: req.logo == nil ? req.logoKey.map { AnyView(ServerLogo(session: session, key: $0, size: 34)) } : nil,
                         done: card.done == true,
                         receipt: action == .unavailable ? "**\(req.name)** isn't available"
                             : action == .addAccount ? "Added another **\(req.name)** account" : "Connected **\(req.name)**") {
                if let reason = req.reason { Text(reason).foregroundStyle(.secondary) }
                if action == .composio, !signedIn {
                    Text("\(req.name) connects through Composio. Sign in to your Composio account first. Next, \(req.name).")
                        .font(.caption).foregroundStyle(.secondary)
                }
                // Mail and calendar content passes through Composio: said where they're connected (2026-11-16).
                if action == .composio || req.url.hasPrefix("composio:"), ["Gmail", "Google Calendar", "Outlook"].contains(req.name) {
                    Text("Your mail and calendar go through Composio.").font(.caption).foregroundStyle(.secondary)
                }
                if action == .unavailable {
                    Text("Composio doesn't offer \(req.name).").font(.caption).foregroundStyle(.secondary)
                } else if action == .add, req.url.hasPrefix("composio:") {
                    // After the Composio sign-in: say which app comes next, and what that means.
                    Text("Signed in to Composio. Next, connect \(req.name): you sign in to \(req.name) through Composio.")
                        .font(.caption).foregroundStyle(.secondary)
                } else if action == .add {
                    Text(req.url).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
                }
                if action == .unavailable {
                    EmptyView()
                } else if card.done == true {
                    Label(action == .add ? "Added" : "Working", systemImage: "checkmark.circle").foregroundStyle(MuseTheme.sage)
                } else {
                    HStack {
                        Button(buttonTitle(req, action)) { act(req, action) }
                            .buttonStyle(MusePrimaryButtonStyle())
                            .disabled(!session.isConnected || busy)
                        if busy { ProgressView().controlSize(.small) }
                    }
                    if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
                }
            }
            .sheet(isPresented: $open) {
                AddConnectorForm(session: session, request: req, messageId: messageId)
            }
            .sheet(isPresented: .init(get: { fields != nil }, set: { if !$0 { fields = nil } })) {
                AppFieldsSheet(session: session, appId: action == .addAccount ? req.connectorId ?? "" : String(req.url.dropFirst("composio:".count)),
                               name: req.name, fields: fields ?? [], messageId: messageId,
                               accountOf: action == .addAccount ? req.connectorId : nil)
            }
        }
    }

    private var signedIn: Bool { session.info?.apps?.composioSignedIn == true || session.info?.apps?.composioKey == true }

    private func title(_ req: ConnectorRequest, _ action: ConnectorRequest.Action) -> String {
        switch action {
        case .add, .composio: "Connect **\(req.name)**"
        case .unavailable: "**\(req.name)** isn't available"
        case .signin: "Sign in to **\(req.name)**"
        case .reconnect: "Sign in to **\(req.name)** again"
        case .enable: "Turn on **\(req.name)**"
        case .addAccount: "Add another **\(req.name)** account"
        }
    }

    private func buttonTitle(_ req: ConnectorRequest, _ action: ConnectorRequest.Action) -> String {
        switch action {
        case .add: req.url.hasPrefix("composio:") ? "Connect \(req.name)…" : "Add…"
        case .composio: signedIn ? "Connect \(req.name)…" : "Sign in to Composio…"
        case .unavailable: ""
        case .signin: "Sign in…"
        case .reconnect: "Reconnect…"
        case .enable: "Turn on"
        case .addAccount: "Add account…"
        }
    }

    private func act(_ req: ConnectorRequest, _ action: ConnectorRequest.Action) {
        let composio = action == .composio || (action == .add && req.url.hasPrefix("composio:"))
        guard composio || (action != .add && req.connectorId != nil) else { open = true; return }

        runConnectionAction($busy, $error) {
            let flow = AppConnectFlow(session: session, web: web)
            if composio {
                var app = req
                if action == .composio, !signedIn {
                    try await ComposioSignInRunner(session: session, web: web).run()
                    // Signed in, the server looks the app up and puts it on this card: then straight on to its sign-in,
                    // as in Settings. Not there in time, or not offered: the card says what's next.
                    guard let found = await session.appFound(forCard: messageId) else { return }
                    app = found
                }
                fields = try await flow.run(String(app.url.dropFirst("composio:".count)), messageId: messageId)
            } else if let id = req.connectorId {
                switch action {
                case .addAccount: fields = try await flow.run(id, accountOf: id, messageId: messageId)
                case .enable: try await session.setConnectorEnabled(id, true)
                default: try await ConnectorSignInRunner(session: session, web: web).run(try await session.connectorSignIn(id))
                }
            }
        }
    }
}

// MARK: - More apps through Composio (design §15)

/// Adds a Composio app: Composio's sign-in page for OAuth apps; for a key the person holds, the fields to ask for.
@MainActor
struct AppConnectFlow {
    let session: Session
    let web: WebAuthenticationSession

    /// Nil when it's added (and signed in, or the sign-in was cancelled); else the fields to ask for. With
    /// `accountOf` (a connected app's id), another account of it instead of a new app.
    func run(_ id: String, values: [String: String]? = nil, accountOf: String? = nil, messageId: String? = nil) async throws -> [AppField]? {
        let r = if let accountOf {
            try await session.addConnectorAccount(accountOf, values: values, messageId: messageId)
        } else {
            try await session.connectApp(id, values: values, messageId: messageId)
        }
        if let fields = r.fields { return fields }
        do { try await ConnectorSignInRunner(session: session, web: web).run(r.authUrl) } catch {
            // Added but not signed in yet: Your apps shows "Needs sign-in".
            if (error as? ASWebAuthenticationSessionError)?.code != .canceledLogin { throw error }
        }
        return nil
    }
}

/// What the app asks for (an API key, a subdomain…), handed to Composio.
struct AppFieldsSheet: View {
    let session: Session
    let appId: String
    let name: String
    let fields: [AppField]
    var messageId: String?
    /// Another account of this connected app, not a new app.
    var accountOf: String?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.webAuthenticationSession) private var web
    @State private var values: [String: String] = [:]
    @State private var busy = false
    @State private var error: String?

    private var complete: Bool { fields.allSatisfy { !$0.required || !(values[$0.name] ?? "").trimmingCharacters(in: .whitespaces).isEmpty } }

    var body: some View {
        MuseSheet(symbol: "key.fill", title: "Connect \(name)",
                  note: "\(name) signs in with values you hold. They go to your Composio project, which makes the calls; KrewBot doesn't keep them.",
                  actionTitle: "Connect", canAct: complete, busy: busy, error: error, minHeight: 360, action: connect) {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(fields) { f in
                    let binding = Binding(get: { values[f.name] ?? "" }, set: { values[f.name] = $0 })
                    if f.secret { SecureField(f.label, text: binding) } else { TextField(f.label, text: binding).autocorrectionDisabled() }
                    if let d = f.description { Text(d).font(.caption).foregroundStyle(.secondary) }
                }
            }
            .museCard()
        }
    }

    private func connect() {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                let given = values.filter { !$0.value.trimmingCharacters(in: .whitespaces).isEmpty }
                _ = try await AppConnectFlow(session: session, web: web).run(appId, values: given, accountOf: accountOf, messageId: messageId)
                dismiss()
            } catch { self.error = error.localizedDescription }
        }
    }
}

/// The Composio key: More apps come through the user's own Composio project.
struct ComposioKeySheet: View {
    let session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var key = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        MuseSheet(symbol: "square.grid.3x3.fill", title: "Composio key",
                  note: "Hundreds more apps through your own Composio project (composio.dev): create a project and paste its API key. These apps' logins and calls go through Composio.",
                  actionTitle: "Save", canAct: key.trimmingCharacters(in: .whitespaces).count >= 10, busy: busy, error: error, minHeight: 340, action: save) {
            SecureField("Composio API key", text: $key).museCard()
        }
    }

    private func save() {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await session.setComposioKey(key.trimmingCharacters(in: .whitespaces))
                dismiss()
            } catch { self.error = error.localizedDescription }
        }
    }
}
