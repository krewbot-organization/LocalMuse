// Settings → Connections (design §10, §13): a settings-style grouped list. "Your Device" has the Apple
// apps on the Mac; "Productivity" has what's connected (other mail); See all adds more (Gmail, Google
// Calendar, Drive, Outlook and others come through Composio since 2026-11-15). Each row connects, or
// opens the connection: its accounts and the Allow / Ask / Deny choice for each thing it lets the
// assistant do (the server enforces them).
import AuthenticationServices
import LocalMuseCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Settings and chat share the same progress and cancellation behavior for connection actions.
@MainActor
func runConnectionAction(_ busy: Binding<Bool>, _ errorMessage: Binding<String?>,
                         _ work: @escaping @MainActor () async throws -> Void) {
    busy.wrappedValue = true
    errorMessage.wrappedValue = nil
    Task {
        defer { busy.wrappedValue = false }
        do { try await work() } catch is PasscodeCancelled {} catch {
            if (error as? ASWebAuthenticationSessionError)?.code != .canceledLogin {
                errorMessage.wrappedValue = error.localizedDescription
            }
        }
    }
}

// MARK: - Icons

/// A connection's app icon: the official logo from the app's assets ("logo-<id>": the Apple apps' own
/// icons, the services' brand marks on a white tile), or a symbol tile when there's none.
struct ConnectionIcon: View {
    let id: String
    var size: CGFloat = 32

    private var corner: CGFloat { size * 0.23 }

    var body: some View {
        Group {
            if let logo = Self.logo(id) {
                if id.hasPrefix("apple_") {
                    // macOS icons carry their own margin: fill the tile with the squircle.
                    logo.resizable().interpolation(.high).scaledToFill()
                        .frame(width: size * 1.22, height: size * 1.22)
                        .frame(width: size, height: size)
                        .clipShape(RoundedRectangle(cornerRadius: corner, style: .continuous))
                } else {
                    RoundedRectangle(cornerRadius: corner, style: .continuous)
                        .fill(.white)
                        .overlay(logo.resizable().interpolation(.high).scaledToFit().padding(size * 0.18))
                }
            } else {
                let s = Self.style(id)
                RoundedRectangle(cornerRadius: corner, style: .continuous)
                    .fill(s.background)
                    .overlay(Image(systemName: s.symbol).font(.system(size: size * 0.5, weight: .semibold)).foregroundStyle(s.tint))
            }
        }
        .overlay(RoundedRectangle(cornerRadius: corner, style: .continuous).strokeBorder(.black.opacity(0.08)))
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    /// The logo in the app's asset catalog (absent in tests and previews: the symbol tile is used).
    static func logo(_ id: String) -> Image? {
        let name = "logo-\(id)"
        #if os(macOS)
        return NSImage(named: name).map { Image(nsImage: $0) }
        #else
        return UIImage(named: name).map { Image(uiImage: $0) }
        #endif
    }

    static func style(_ id: String) -> (symbol: String, tint: Color, background: Color) {
        switch id {
        case "apple_calendar": ("calendar", .red, .white)
        case "apple_reminders": ("checklist", .orange, .white)
        case "apple_contacts": ("person.crop.circle.fill", .gray, Color(white: 0.93))
        case "gemini": ("sparkle", .blue, .white)
        case "openrouter": ("arrow.triangle.branch", .white, .indigo)
        case "opencode": ("gift.fill", .white, .black)
        case "mac-local": ("laptopcomputer", .white, .teal)
        case "model-server": ("server.rack", .white, .gray)
        case "imap": ("at", .white, .gray)
        default: ("puzzlepiece.extension.fill", .white, .purple)
        }
    }
}

// MARK: - The page's sections

/// The Connections page's grouped sections (the rest of the page: custom connectors, vault, skills…).
struct ConnectionsSections: View {
    let session: Session
    @State private var connecting: ServiceConnection?
    @State private var error: String?

    /// Mail accounts in use (IMAP): with the apps, in one list.
    private var mail: [ServiceConnection] {
        session.connections.filter { $0.group == .productivity && $0.connected }
    }

    private var device: [ServiceConnection] {
        session.connections.filter { $0.group == .device && $0.available }
    }

    var body: some View {
        if !device.isEmpty {
            Section {
                ForEach(device) { c in ConnectionRow(session: session, connection: c, onError: { error = $0 }) }
            } header: {
                Text("Your Device")
            }
        }
        // One list of apps (2026-11-15): mail accounts and every app, directly or through Composio, then Add.
        Section {
            ForEach(mail) { c in ConnectionRow(session: session, connection: c, onError: { error = $0 }) }
            ConnectorsCard(session: session)
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        } header: {
            HStack {
                Text("Apps")
                Spacer()
                NavigationLink(value: AllConnectionsRoute()) {
                    HStack(spacing: 4) {
                        Text("See all")
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold))
                    }
                    .font(.callout)
                    .foregroundStyle(.primary)
                }
                .buttonStyle(.plain)
                .textCase(nil)
                .accessibilityIdentifier("connections.seeAll")
            }
        } footer: {
            Text("Gmail, Google Calendar, Slack, Notion and hundreds more. You sign in to each one yourself. The assistant reads and makes ordinary changes on its own, and asks you before it deletes, sends, posts, shares, pays or deploys.").leadingFooter()
        }
    }
}

/// The model's provider may train on what it gets: may it have the owner's mail, calendar and files? The later way to
/// change the `training` card's answer. Nothing where there's nothing to ask (and for guests: the server refuses them).
struct TrainingSection: View {
    let session: Session
    @State private var working = false
    @State private var error: String?

    var body: some View {
        if let state = session.training, state.provider != nil, let title = state.title {
            Section {
                Toggle(isOn: .init(get: { state.allowed == true }, set: { set($0, shown: state) })) { Text(verbatim: title) }
                    .disabled(working || !session.isConnected)
                    .accessibilityIdentifier("connections.training")
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            } footer: {
                // The server's words, shown as they are (never as Markdown).
                if let text = state.text { Text(verbatim: text).leadingFooter() }
            }
        }
    }

    private func set(_ allow: Bool, shown: TrainingState) {
        working = true; error = nil
        Task {
            defer { working = false }
            do { try await session.setTraining(allow: allow, shown: shown) } catch {
                self.error = error.localizedDescription
                await session.loadTraining() // what's really set now
            }
        }
    }
}

/// See all (design §15): a search, "Your apps" (everything connected: built-in connections and
/// connectors), "Most popular" (direct or through Composio alike), then "All apps" in one list (built-in
/// connections, then every other app A to Z, untested search results last, then by URL), and Composio.
struct AllConnectionsView: View {
    let session: Session
    @State private var error: String?
    @State private var query = ""
    @State private var directory: Result<[DirectoryApp], Error>?
    @State private var addingURL = false
    #if os(macOS)
    @State private var addingFromMac = false
    #endif
    @State private var busyApp: String?
    @State private var confirming: DirectoryApp?
    @State private var addingKey = false
    @State private var confirmRemoveKey = false
    @State private var asking: (app: DirectoryApp, fields: [AppField])?
    @Environment(\.webAuthenticationSession) private var web

    private func matches(_ text: String) -> Bool { query.isEmpty || text.localizedCaseInsensitiveContains(query) }
    private var builtIn: [ServiceConnection] { session.connections.filter { $0.group == .productivity && matches($0.name) } }
    private var connectedBuiltIn: [ServiceConnection] { builtIn.filter { ConnectionState.connected($0, session: session) } }
    private var otherBuiltIn: [ServiceConnection] { builtIn.filter { !ConnectionState.connected($0, session: session) } }
    private var connectors: [Connector] { session.connectors.filter { matches($0.name) } }
    /// Everything not yet added, in the server's order: the most used first, then A to Z, untested last.
    private var available: [DirectoryApp] {
        let urls = Set(session.connectors.map { $0.url.lowercased() })
        // The server already searched (the registry matches names this page can't see).
        guard case .success(let apps) = directory else { return [] }
        return apps.filter { !$0.added && !urls.contains($0.url.lowercased()) }
    }
    /// Most popular, direct or through Composio alike; a search shows one list.
    private var popularApps: [DirectoryApp] { query.isEmpty ? available.filter { $0.popular == true } : [] }
    private var otherApps: [DirectoryApp] { query.isEmpty ? available.filter { $0.popular != true } : available }
    private var hasComposio: Bool { session.info?.apps?.composioKey == true }
    private var composioSignedIn: Bool { session.info?.apps?.composioSignedIn == true }
    @State private var confirmSignOut = false

    var body: some View {
        Form {
            Section {
                ForEach(connectedBuiltIn) { c in
                    ConnectionRow(session: session, connection: c, showSummary: true, onError: { error = $0 })
                }
                ForEach(connectors) { c in ConnectorLink(session: session, connector: c) }
                if connectedBuiltIn.isEmpty && connectors.isEmpty {
                    Text(query.isEmpty ? "Nothing connected yet." : "None of your apps match.").foregroundStyle(.secondary)
                }
            } header: {
                Text("Your apps")
            }
            if !popularApps.isEmpty {
                Section("Most popular") {
                    ForEach(popularApps) { app in directoryRow(app) }
                }
            }
            Section {
                ForEach(otherBuiltIn) { c in
                    ConnectionRow(session: session, connection: c, showSummary: true, onError: { error = $0 })
                }
                ForEach(otherApps) { app in directoryRow(app) }
                switch directory {
                case .failure(let failure): Text(failure.localizedDescription).font(.caption).foregroundStyle(MuseTheme.danger)
                case .success(let apps) where apps.isEmpty: Text("No more apps match.").foregroundStyle(.secondary)
                case nil where session.isConnected: Text("Loading…").foregroundStyle(.secondary)
                default: EmptyView()
                }
                Button("Add by URL…", systemImage: "plus") { addingURL = true }
                    .accessibilityIdentifier("connections.addByURL")
                #if os(macOS)
                Button("Add from this Mac…", systemImage: "desktopcomputer") { addingFromMac = true }
                    .accessibilityIdentifier("connections.addFromMac")
                #endif
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            } header: {
                Text(popularApps.isEmpty ? "Add an app" : "All apps")
            } footer: {
                Text("You sign in to each app yourself. The assistant reads and makes ordinary changes on its own, and asks you before it deletes, sends, posts, shares, pays or deploys." + Self.onMacNote).leadingFooter()
            }
            Section {
                if hasComposio {
                    Button("Remove Composio key", role: .destructive) { confirmRemoveKey = true }
                } else if composioSignedIn {
                    Button("Sign out of Composio", role: .destructive) { confirmSignOut = true }
                        .accessibilityIdentifier("connections.composioSignOut")
                } else {
                    Button("Sign in to Composio…", systemImage: "person.crop.circle.badge.checkmark") { signInToComposio() }
                        .disabled(busyApp != nil || !session.isConnected)
                        .accessibilityIdentifier("connections.composioSignIn")
                    Button("Use a Composio key instead…", systemImage: "key") { addingKey = true }
                        .accessibilityIdentifier("connections.moreApps")
                }
            } header: {
                Text("Composio")
            } footer: {
                Text(hasComposio
                     ? "Apps marked “via Composio” go through your own Composio project: their logins and calls go through Composio."
                     : "Apps marked “via Composio” connect through it. The first time, you sign in to your own Composio account; then you sign in to each app.").leadingFooter()
            }
        }
        .formStyle(.grouped)
        .scrollContentBackground(.hidden)
        .background(MuseTheme.canvas)
        .navigationTitle("All connections")
        #if os(iOS)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search apps")
        #else
        .searchable(text: $query, prompt: "Search apps")
        #endif
        .task(id: "\(session.isConnected) \(hasComposio) \(composioSignedIn) \(query)") {
            directory = nil
            guard session.isConnected else { return }
            do {
                if !query.isEmpty { try await Task.sleep(for: .milliseconds(350)) }
                let apps = try await session.appDirectory(query: query.isEmpty ? nil : query)
                if !Task.isCancelled { directory = .success(apps) }
            } catch {
                if !Task.isCancelled { directory = .failure(error) }
            }
        }
        .confirmationDialog(confirming.map { "Add \($0.name)?" } ?? "", isPresented: .init(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
                            titleVisibility: .visible, presenting: confirming) { app in
            Button("Add") { add(app) }
        } message: { app in
            Text("We haven't tested \(app.name). What it says about its actions reaches the assistant, and every action asks you first until you change that.\n\(app.url)")
        }
        .sheet(isPresented: $addingURL) { AddConnectorForm(session: session, request: nil, messageId: nil) }
        #if os(macOS)
        .sheet(isPresented: $addingFromMac) { AddMacServerSheet(session: session) }
        #endif
        .sheet(isPresented: $addingKey) { ComposioKeySheet(session: session) }
        .sheet(isPresented: .init(get: { asking != nil }, set: { if !$0 { asking = nil } })) {
            if let a = asking { AppFieldsSheet(session: session, appId: a.app.id, name: a.app.name, fields: a.fields) }
        }
        .confirmationDialog("Sign out of Composio?", isPresented: $confirmSignOut, titleVisibility: .visible) {
            Button("Sign out", role: .destructive) {
                Task {
                    do { try await session.signOutComposio() } catch { self.error = error.localizedDescription }
                }
            }
        } message: {
            Text("Apps you connected through Composio stop working here until you sign in again. Their accounts stay in your Composio account.")
        }
        .confirmationDialog("Remove the Composio key?", isPresented: $confirmRemoveKey, titleVisibility: .visible) {
            Button("Remove", role: .destructive) {
                Task {
                    do { try await session.setComposioKey(nil) } catch { self.error = error.localizedDescription }
                }
            }
        } message: {
            Text("Apps you added through Composio stop working here. Their accounts stay in your Composio project.")
        }
    }

    #if os(macOS)
    private static let onMacNote = ""
    #else
    private static let onMacNote = " An MCP server that runs on your Mac is added in KrewBot on that Mac."
    #endif

    private func directoryRow(_ app: DirectoryApp) -> some View {
        HStack(spacing: 12) {
            if let logo = app.logo { ConnectionIcon(id: logo) } else if let key = app.logoKey { ServerLogo(session: session, key: key) } else { ConnectionIcon(id: "connector") }
            VStack(alignment: .leading, spacing: 2) {
                Text(app.name)
                Text(app.tested ? app.description : "Untested · \(app.description)").font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
            Spacer()
            if busyApp == app.id { ProgressView().controlSize(.small) }
            Button("Connect") { if app.tested { add(app) } else { confirming = app } }
                .buttonStyle(.borderless)
                .foregroundStyle(Color.accentColor)
                .disabled(busyApp != nil || !session.isConnected)
                .accessibilityIdentifier("connections.app.\(app.id).connect")
        }
        .contentShape(Rectangle())
    }

    private func signInToComposio() {
        withProgress(for: "composio") { try await ComposioSignInRunner(session: session, web: web).run() }
    }

    private func add(_ app: DirectoryApp) {
        withProgress(for: app.id) {
            if app.kind == .composio {
                if app.needsComposio == true { try await ComposioSignInRunner(session: session, web: web).run() }
                if let fields = try await AppConnectFlow(session: session, web: web).run(app.id) { asking = (app, fields) }
            } else {
                let authUrl = try await session.addConnector(ConnectorAdd(url: app.url, name: app.name, untested: app.tested ? nil : true))
                try await ConnectorSignInRunner(session: session, web: web).run(authUrl)
            }
        }
    }

    private func withProgress(for id: String, _ work: @escaping @MainActor () async throws -> Void) {
        let progress = Binding(get: { busyApp == id }, set: { busyApp = $0 ? id : nil })
        runConnectionAction(progress, $error, work)
    }
}

/// A logo the server downloaded for an app; the plain tile until it arrives.
struct ServerLogo: View {
    let session: Session
    let key: String
    var size: CGFloat = 32
    @State private var data: Data?

    var body: some View {
        Group {
            if let image = data.flatMap(Self.image) {
                RoundedRectangle(cornerRadius: size * 0.23, style: .continuous)
                    .fill(.white)
                    .overlay(image.resizable().interpolation(.high).scaledToFit().padding(size * 0.18))
                    .overlay(RoundedRectangle(cornerRadius: size * 0.23, style: .continuous).strokeBorder(.black.opacity(0.08)))
                    .frame(width: size, height: size)
            } else {
                ConnectionIcon(id: "connector", size: size)
            }
        }
        .task(id: key) { data = await session.appLogo(key) }
        .accessibilityHidden(true)
    }

    private static func image(_ data: Data) -> Image? {
        #if os(macOS)
        NSImage(data: data).map { Image(nsImage: $0) }
        #else
        UIImage(data: data).map { Image(uiImage: $0) }
        #endif
    }
}

/// Pushes a connection's page (registered by the Connections page).
struct ConnectionRoute: Hashable { let id: String }
/// See all. Value-based like every push in the settings stack: on iOS, a value push from a page that a
/// view-based link pushed pushes that page again on top.
struct AllConnectionsRoute: Hashable {}
/// An app's page (its tools and switches), from Your apps. By value too: a view-based push over See all lost
/// See all's destination on Back (an empty page with a warning sign).
struct ConnectorRoute: Hashable { let id: String }

/// One row: icon, name, and View (connected: the row opens the connection) or Connect.
struct ConnectionRow: View {
    let session: Session
    let connection: ServiceConnection
    var showSummary = false
    var onError: (String?) -> Void = { _ in }
    @State private var busy = false
    @State private var addingMail = false
    /// Bumped after asking macOS, whose answer the session doesn't see.
    @State private var checked = 0
    @Environment(\.webAuthenticationSession) private var web
    @Environment(\.openURL) private var openURL

    var body: some View {
        Group {
            if ConnectionState.connected(connection, session: session) {
                NavigationLink(value: ConnectionRoute(id: connection.id)) {
                    label { Text("View").foregroundStyle(Color.accentColor) }
                }
                .accessibilityIdentifier("connections.\(connection.id).view")
            } else {
                label {
                    if busy { ProgressView().controlSize(.small) }
                    Button("Connect") { connect() }
                        .buttonStyle(.borderless)
                        .foregroundStyle(Color.accentColor)
                        .disabled(busy || !session.isConnected)
                        .accessibilityIdentifier("connections.\(connection.id).connect")
                }
            }
        }
        .id(checked)
        .sheet(isPresented: $addingMail) { MailAccountForm(session: session, provider: MailPreset.all[0].id) }
        #if os(macOS)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in checked += 1 }
        #endif
    }

    private func label(@ViewBuilder trailing: () -> some View) -> some View {
        HStack(spacing: 12) {
            ConnectionIcon(id: connection.id)
            VStack(alignment: .leading, spacing: 2) {
                Text(connection.name)
                let attention = ConnectionState.needsAttention(connection)
                if showSummary || attention {
                    Text(attention ? "An account needs signing in again" : connection.summary)
                        .font(.caption)
                        .foregroundStyle(attention ? MuseTheme.danger : .secondary)
                        .lineLimit(2)
                }
            }
            Spacer()
            trailing()
        }
        .contentShape(Rectangle())
    }

    private func connect() {
        busy = true
        onError(nil)
        Task {
            defer {
                busy = false
                checked += 1
            }
            do {
                _ = try await ConnectionActions(session: session, web: web, openURL: openURL).addAccount(to: connection) { addingMail = true }
            } catch is PasscodeCancelled {} catch {
                if (error as? ASWebAuthenticationSessionError)?.code != .canceledLogin { onError(error.localizedDescription) }
            }
        }
    }
}

/// Whether a connection counts as connected on this device (Apple apps also need macOS's permission here).
enum ConnectionState {
    @MainActor static func connected(_ c: ServiceConnection, session: Session) -> Bool {
        guard c.connected else { return false }
        if c.group == .device, let mac = session.macHost { return mac.appleAccess(c.id) == .granted }
        return true
    }

    static func needsAttention(_ c: ServiceConnection) -> Bool { c.accounts.contains { $0.status == .needsReconnect } }
}

/// Connecting: other mail opens the mail form, Apple apps turn on and ask macOS.
@MainActor
struct ConnectionActions {
    let session: Session
    let web: WebAuthenticationSession
    let openURL: OpenURLAction

    /// Returns true when the connection is ready to open (Apple apps once allowed).
    func addAccount(to c: ServiceConnection, showMailForm: () -> Void) async throws -> Bool {
        if c.group == .productivity {
            showMailForm()
            return false
        }
        if !c.connected { try await session.setConnectionEnabled(c.id, true) }
        guard let mac = session.macHost else { return true }
        if await mac.requestAppleAccess(c.id) { return true }
        AppleAccessSettings.open(c.id)
        throw ConnectFailed("macOS hasn't allowed KrewBot to use \(c.name). Turn it on in System Settings → Privacy & Security, then come back.")
    }
}

struct ConnectFailed: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

/// System Settings' privacy pane for an Apple app.
enum AppleAccessSettings {
    static func open(_ id: String) {
        #if os(macOS)
        let pane = switch id {
        case "apple_reminders": "Privacy_Reminders"
        case "apple_contacts": "Privacy_Contacts"
        default: "Privacy_Calendars"
        }
        NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)")!)
        #endif
    }
}

// MARK: - A connection's page

struct ConnectionDetailView: View {
    let session: Session
    let connectionId: String
    @State private var busy = false
    @State private var error: String?
    @State private var confirmDisconnect = false
    @State private var confirmRemove: Account?
    @State private var addingMail = false
    @State private var checked = 0
    @Environment(\.webAuthenticationSession) private var web
    @Environment(\.openURL) private var openURL

    var body: some View {
        if let c = session.connections.first(where: { $0.id == connectionId }) {
            Form {
                Section {
                    VStack(spacing: 10) {
                        ConnectionIcon(id: c.id, size: 64)
                        Text(c.name).font(MuseTheme.title)
                        Text("You can give read-only or read and write access")
                            .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .listRowBackground(Color.clear)
                }
                if c.connected {
                    Section {
                        Button(role: .destructive) { confirmDisconnect = true } label: {
                            Text(c.usesAccounts ? "Disconnect" : "Turn off")
                                .foregroundStyle(.red)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                            .accessibilityIdentifier("connection.disconnect")
                    }
                }
                if c.usesAccounts { accounts(c) } else { deviceAccess(c) }
                if Self.hasCalendar(c), let line = session.calendarSharedWithFriends {
                    Section {
                        Text(line).accessibilityIdentifier("connection.friendsCalendar")
                    } footer: {
                        Text("Their assistants can read your calendar at that level, whatever these permissions say. Change it in Friends.").leadingFooter()
                    }
                }
                permissions(c, kind: .read, title: "Read permissions")
                permissions(c, kind: .write, title: "Write permissions")
                if busy { ProgressView().controlSize(.small) }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
            .formStyle(.grouped)
            .scrollContentBackground(.hidden)
            .background(MuseTheme.canvas)
            .id(checked)
            #if os(macOS)
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in checked += 1 }
            #endif
            .navigationTitle(c.name)
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .confirmationDialog(c.usesAccounts ? "Disconnect \(c.name)?" : "Turn off \(c.name)?", isPresented: $confirmDisconnect, titleVisibility: .visible) {
                Button(c.usesAccounts ? "Disconnect" : "Turn off", role: .destructive) {
                    act { try await session.disconnectConnection(c.id) }
                }
            } message: {
                Text(c.usesAccounts
                     ? "Every account leaves \(c.name). An account that's in no other connection is disconnected and its sign-in deleted."
                     : "The assistant stops using \(c.name). You can turn it on again here.")
            }
            .confirmationDialog("Remove \(confirmRemove?.email ?? "") from \(c.name)?", isPresented: .init(get: { confirmRemove != nil }, set: { if !$0 { confirmRemove = nil } }), titleVisibility: .visible) {
                Button("Remove", role: .destructive) {
                    if let a = confirmRemove { act { try await session.removeConnectionAccount(c.id, accountId: a.id) } }
                }
            } message: {
                Text(otherConnections(of: confirmRemove, besides: c).isEmpty
                     ? "It's in no other connection, so it's disconnected and its sign-in deleted."
                     : "It stays in \(otherConnections(of: confirmRemove, besides: c).joined(separator: ", ")).")
            }
            .sheet(isPresented: $addingMail) { MailAccountForm(session: session, provider: MailPreset.all[0].id) }
        } else {
            ContentUnavailableView("Not available", systemImage: "puzzlepiece.extension")
        }
    }

    /// A connection a friend's calendar sharing reads (friends.md): Apple Calendar, CalDAV, Google and Outlook accounts.
    static func hasCalendar(_ c: ServiceConnection) -> Bool {
        c.id.contains("calendar") || c.permissions.contains { $0.id.lowercased().contains("calendar") || $0.title.lowercased().contains("calendar") }
    }

    @ViewBuilder private func accounts(_ c: ServiceConnection) -> some View {
        Section {
            ForEach(c.accounts) { a in
                HStack(spacing: 12) {
                    Text(String(a.email.prefix(1)).uppercased())
                        .font(.headline)
                        .foregroundStyle(.secondary)
                        .frame(width: 34, height: 34)
                        .background(Circle().fill(MuseTheme.wash))
                    VStack(alignment: .leading, spacing: 2) {
                        Text(a.email)
                        if a.status == .needsReconnect {
                            Text(a.provider == "imap" ? "The password stopped working: remove it and add it again" : "Needs signing in again")
                                .font(.caption).foregroundStyle(MuseTheme.danger)
                        }
                    }
                    Spacer()
                    Menu {
                        if a.status == .needsReconnect && a.provider != "imap" {
                            Button("Sign in again", systemImage: "arrow.clockwise") { addAccount(c) }
                        }
                        Button("Remove from \(c.name)", systemImage: "minus.circle", role: .destructive) { confirmRemove = a }
                    } label: {
                        Image(systemName: "ellipsis")
                            .frame(width: 30, height: 30)
                            .background(Circle().fill(MuseTheme.wash))
                    }
                    .menuStyle(.button)
                    .buttonStyle(.plain)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .accessibilityLabel("Options for \(a.email)")
                }
            }
            Button("Add account") { addAccount(c) }
                .foregroundStyle(Color.accentColor)
                .buttonStyle(.borderless)
                .disabled(busy || !session.isConnected)
                .accessibilityIdentifier("connection.addAccount")
        } footer: {
            if c.accounts.isEmpty { Text(c.summary).leadingFooter() }
        }
    }

    /// Apple apps: what macOS allows, on the Mac running KrewBot.
    @ViewBuilder private func deviceAccess(_ c: ServiceConnection) -> some View {
        Section {
            if let mac = session.macHost {
                let access = mac.appleAccess(c.id)
                LabeledContent("macOS access") {
                    switch access {
                    case .granted: Label("Allowed", systemImage: "checkmark.circle.fill").foregroundStyle(MuseTheme.sage)
                    case .denied: Label("Not allowed", systemImage: "xmark.circle.fill").foregroundStyle(MuseTheme.danger)
                    case .notDetermined: Text("Not asked yet").foregroundStyle(.secondary)
                    }
                }
                if access != .granted || !c.connected {
                    Button(c.connected ? "Allow access" : "Connect") { addAccount(c) }
                        .foregroundStyle(Color.accentColor)
                        .buttonStyle(.borderless)
                }
            } else {
                Text(c.connected ? "On. macOS asks on the Mac running KrewBot the first time it's used." : "Off.")
                    .foregroundStyle(.secondary)
                if !c.connected {
                    Button("Turn on") { act { try await session.setConnectionEnabled(c.id, true) } }
                        .foregroundStyle(Color.accentColor)
                        .buttonStyle(.borderless)
                }
            }
        } footer: {
            Text(c.summary).leadingFooter()
        }
    }

    @ViewBuilder private func permissions(_ c: ServiceConnection, kind: ConnectionPermission.Kind, title: String) -> some View {
        let list = c.permissions.filter { $0.kind == kind }
        if !list.isEmpty {
            Section(title) {
                ForEach(list) { p in
                    Picker(selection: .init(get: { p.value }, set: { v in act { try await session.setConnectionPermission(c.id, p.id, v) } })) {
                        ForEach(p.choices, id: \.self) { Text($0.label).tag($0) }
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(p.title)
                            if let note = p.note { Text(note).font(.caption).foregroundStyle(.secondary) }
                            if let warning = p.warning, p.value == .allow {
                                Label(warning, systemImage: "exclamationmark.triangle")
                                    .font(.caption).foregroundStyle(MuseTheme.danger)
                            }
                        }
                    }
                    .pickerStyle(.menu)
                    .disabled(!session.isConnected)
                    .accessibilityIdentifier("permission.\(p.id)")
                }
            }
        }
    }

    private func otherConnections(of a: Account?, besides c: ServiceConnection) -> [String] {
        guard let a else { return [] }
        return session.connections.filter { $0.id != c.id && $0.accounts.contains { $0.id == a.id } }.map(\.name)
    }

    private func addAccount(_ c: ServiceConnection) {
        act {
            _ = try await ConnectionActions(session: session, web: web, openURL: openURL).addAccount(to: c) { addingMail = true }
        }
    }

    private func act(_ work: @escaping () async throws -> Void) {
        runConnectionAction($busy, $error) {
            defer { checked += 1 }
            try await work()
        }
    }
}

// MARK: - In a setup card

/// What a setup card connects (offer_setup `connection`), and only that (2026-11-13): other mail is the
/// form for the one service named; an Apple app turns on. An older card for Gmail, Google Calendar, Drive
/// or Outlook says where those connect now (Composio). Whether it's done is the server's call (the
/// card's `done`), so it can't disagree with what the assistant is told.
struct ConnectionSetup: View {
    let session: Session
    let setup: SetupCardInfo
    @State private var busy = false
    @State private var error: String?
    @State private var mailForm = false
    @Environment(\.webAuthenticationSession) private var web
    @Environment(\.openURL) private var openURL

    private var ids: [String] { setup.connectionIds }
    private var connections: [ServiceConnection] { Self.connections(session: session, ids: ids) }
    private var again: Bool { connections.contains { ConnectionState.needsAttention($0) } }
    private var names: String { Self.names(session: session, setup: setup) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if ids.contains(where: SetupCardInfo.composioIds.contains) {
                Text(SetupCardInfo.composioLine).font(.caption).foregroundStyle(.secondary)
            } else if connections.isEmpty {
                settings("Connect it")
            } else if ids == ["imap"] {
                Button("Connect \(names)", systemImage: "plus") { mailForm = true }
                    .buttonStyle(MusePrimaryButtonStyle())
                    .disabled(!session.isConnected)
            } else if let c = connections.first, c.group == .device {
                Button("Turn on \(c.name)") { act { _ = try await ConnectionActions(session: session, web: web, openURL: openURL).addAccount(to: c) {} } }
                    .buttonStyle(MusePrimaryButtonStyle())
                    .disabled(busy || !session.isConnected)
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .sheet(isPresented: $mailForm) {
            // The named service only; an older card without one offers the other-mail services (not Microsoft).
            if let p = setup.provider {
                MailAccountForm(session: session, provider: p, choices: [p])
            } else {
                MailAccountForm(session: session, provider: "icloud", choices: ["icloud", "yahoo", "other"])
            }
        }
    }

    /// When this card can't do it here, one line pointing to the connection in Settings.
    private func settings(_ what: String) -> some View {
        Text("\(what): Settings → Connections → \(connections.first?.name ?? names).").font(.caption).foregroundStyle(.secondary)
    }

    private func act(_ work: @escaping () async throws -> Void) {
        runConnectionAction($busy, $error, work)
    }

    @MainActor static func connections(session: Session, ids: [String]) -> [ServiceConnection] {
        ids.compactMap { id in session.connections.first { $0.id == id } }
    }

    /// The services by name: "Gmail and Google Calendar", "iCloud Mail".
    @MainActor static func names(session: Session, setup: SetupCardInfo) -> String {
        setup.connectionIds.map { id in
            if id == "imap", let p = setup.provider { return p == "other" ? "your mail" : "\(MailAccountForm.label(p)) Mail" }
            return session.connections.first { $0.id == id }?.name ?? SetupCardInfo.legacyNames[id] ?? id
        }
        .joined(separator: " and ")
    }

    /// The receipt once the server marked the card done: the services, and the accounts now in them.
    @MainActor static func receipt(session: Session, setup: SetupCardInfo) -> String {
        let found = connections(session: session, ids: setup.connectionIds)
        let emails = Array(Set(found.flatMap { $0.accounts.filter { $0.status == .ok }.map(\.email) })).sorted()
        let names = names(session: session, setup: setup)
        return emails.isEmpty ? "\(names) is on" : "Connected \(names) as \(emails.joined(separator: ", "))"
    }
}
