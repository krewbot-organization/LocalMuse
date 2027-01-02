// Settings (design §6, §7, §9, §17): categories with a nav list. On the Mac a list of categories beside
// the selected page; on the iPhone a drill-down list. A search field filters categories by keyword.
import LocalMuseCore
import SwiftUI
#if os(iOS)
import UIKit
import UserNotifications
#endif

enum SettingsPage: String, CaseIterable, Identifiable {
    case muse, model, voice, usage, connections, privacy, devices, thisMac, account, plan, advanced, alpha
    var id: String { rawValue }

    var title: String {
        switch self {
        case .muse: "KrewBot"
        case .model: "Model"
        case .voice: "Voice"
        case .usage: "Usage"
        case .connections: "Connections"
        case .privacy: "Privacy & Security"
        case .devices: "Devices"
        case .thisMac: "This Mac"
        case .account: "Account"
        case .plan: "Plan"
        case .advanced: "Advanced"
        case .alpha: "Alpha features"
        }
    }

    var symbol: String {
        switch self {
        case .muse: "sparkles"
        case .model: "cpu"
        case .voice: "phone"
        case .usage: "chart.bar"
        case .connections: "puzzlepiece.extension"
        case .privacy: "lock.shield"
        case .devices: "iphone"
        case .thisMac: "laptopcomputer"
        case .account: "person.crop.circle"
        case .plan: "square.stack.3d.up"
        case .advanced: "slider.horizontal.3"
        case .alpha: "flask"
        }
    }

    var summary: String {
        switch self {
        case .muse: "Whether the assistant works on its own, its name and look, what it calls you, and its soul and memory."
        case .model: "The model the assistant runs on, and where web searches go."
        case .voice: "Calls with the assistant: its voice, and the speech models' download."
        case .usage: "The tokens the assistant used, and how full each chat's context is."
        case .connections: "Accounts, apps and services the assistant can use, with what it may do in each; the vault, skills, and reaching it away from home."
        case .privacy: "What the assistant can reach, the passcode and the app lock, what macOS lets KrewBot do, and keeping the Mac awake."
        case .devices: "Where the assistant runs, your devices, and the people you share it with."
        case .thisMac: "Apps and data on this Mac the assistant can use."
        case .account: "Your KrewBot account, only for cloud features."
        case .plan: "Your KrewBot Cloud plan: Base, Plus or Pro, the storage used and this month's hours."
        case .advanced: "When the background check-in runs, Tailscale, how this Mac runs KrewBot, and erasing everything."
        case .alpha: "Features still being built: off, and nowhere in the apps, until you turn them on."
        }
    }

    /// The summary for this device and assistant: only what the page shows there.
    func summary(hosted: Bool, modeSwitch: Bool) -> String {
        switch self {
        case .connections where hosted: "Accounts, apps and services the assistant can use, with what it may do in each; the vault and skills."
        case .advanced where hosted: "When the background check-in runs, and erasing everything."
        case .advanced where !modeSwitch: "When the background check-in runs, Tailscale, and erasing everything."
        default: summary
        }
    }

    /// Words a search matches, besides the title.
    var keywords: [String] {
        switch self {
        case .muse: ["name", "color", "colour", "theme", "dark", "light", "appearance", "instructions", "tone", "avatar", "you", "soul", "memory", "feed", "interests",
                      "work on its own", "check-in", "check in", "background", "off", "news", "ideas"]
        case .model: ["provider", "token", "key", "claude", "openai", "anthropic", "web search", "tavily", "search"]
        case .voice: ["call", "calls", "voice", "speak", "talk", "phone", "speech"]
        case .usage: ["tokens", "context", "cost", "compaction", "metrics", "prometheus"]
        case .connections: [
            "accounts", "google", "gmail", "drive", "outlook", "microsoft", "composio", "mail", "calendar", "reminders", "contacts", "icloud", "imap",
            "permissions", "connector", "mcp", "vault", "password", "skills", "remote", "away", "relay", "anywhere",
        ]
        case .privacy: ["usage", "analytics", "privacy", "permissions", "full access", "sandbox", "passcode", "lock", "face id", "touch id", "security",
                        "accessibility", "full disk access", "automation", "screen recording", "keychain", "microphone",
                        "awake", "sleep", "power", "disk"]
        case .devices: ["device", "iphone", "mac", "pair", "qr", "guest", "share", "owner", "unpair"]
        case .thisMac: ["messages", "cookies", "notes"]
        case .account: ["krewbot account", "sign in", "sign out", "email", "cloud", "hosted", "delete account"]
        case .plan: ["plan", "tier", "base", "plus", "pro", "upgrade", "downgrade", "storage", "hours", "subscription"]
        case .alpha: ["alpha", "beta", "experimental", "preview", "friends", "early"]
        case .advanced: ["check-in", "background", "schedule", "tailscale", "tailnet", "mode", "server", "version", "erase", "wipe", "reset", "delete", "danger"]
        }
    }

    func matches(_ query: String) -> Bool {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        return q.isEmpty || title.lowercased().contains(q) || keywords.contains { $0.contains(q) || q.contains($0) }
    }
}

struct SettingsView: View {
    let session: Session
    var modeSwitch: ModeSwitch?
    /// Devices lives here (owner, 2026-12-02), no longer a rail icon or a drawer row.
    var canAddDevices = false
    var onUnpair: (() -> Void)?
    /// The page asked for from elsewhere (a Friends link while Friends is off opens Alpha features), else KrewBot.
    @State private var page: SettingsPage? = SettingsPage(rawValue: AppActions.shared.settingsPage ?? "") ?? .muse
    #if os(iOS)
    @Environment(\.museAssistants) private var assistants
    @Environment(\.dismiss) private var dismiss
    @State private var picking = false
    @State private var forget = false
    @State private var openAlpha = AppActions.shared.settingsPage == SettingsPage.alpha.rawValue
    #endif
    @State private var query = ""
    #if os(iOS)
    @State private var notificationsOff: NotificationsOffRow.Off?
    private func checkNotifications() { Task { notificationsOff = await NotificationsOffRow.current() } }
    #endif

    private var pages: [SettingsPage] {
        SettingsPage.allCases.filter {
            ($0 != .thisMac || session.macHost != nil) && ($0 != .alpha || !(AlphaFeatures.configurable(in: session.info)).isEmpty)
                // A hosted assistant's plan.
                && ($0 != .plan || (session.isHosted && !session.isGuestHere))
                && ($0 != .voice || VoiceCalls.isOn(in: session.info)) && $0.matches(query)
        }
    }

    #if os(iOS)
    /// The iPhone list's cards, in order.
    static let groups: [[SettingsPage]] = [
        [.account],
        [.muse, .model, .voice, .usage, .connections, .privacy, .devices, .thisMac, .plan],
        [.advanced, .alpha],
    ]
    #endif

    @ViewBuilder private func pageView(_ p: SettingsPage) -> some View {
        if p == .devices {
            DevicesView(session: session, canAddDevices: canAddDevices, onUnpair: onUnpair)
        } else {
            SettingsPageView(session: session, page: p, modeSwitch: modeSwitch)
        }
    }

    var body: some View {
        #if os(macOS)
        HStack(spacing: 0) {
            VStack(spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("Search settings", text: $query).textFieldStyle(.plain)
                }
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(MuseTheme.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(MuseTheme.line))
                .padding(.horizontal, 10).padding(.top, 12)
                // Never nothing selected: the List can clear its selection while a page is pushed over it.
                List(pages, selection: Binding(get: { page }, set: { if let p = $0 { page = p } })) { p in
                    Label { Text(p.title) } icon: { SettingsIcon(symbol: p.symbol) }
                        .tag(p)
                        .accessibilityIdentifier("settings.\(p.rawValue)")
                }
                .scrollContentBackground(.hidden)
            }
            .frame(width: 210)
            .background(MuseTheme.sidebar.opacity(0.5))
            Divider()
            Group {
                if let page, pages.contains(page) {
                    pageView(page).id(page)
                } else {
                    MuseEmptyState(title: "No settings match", symbol: "magnifyingglass", detail: "Try another word.")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(MuseTheme.canvas)
        .navigationTitle("Settings")
        .onChange(of: query) { _, _ in if let first = pages.first, page.map({ !pages.contains($0) }) ?? true { page = first } }
        // On the stack's root, as on the iPhone: on the page itself they went when the page did, and Back from
        // an app's page found See all without a destination (an empty page with a warning sign).
        .connectionDestinations(session)
        .onAppear { AppActions.shared.settingsPage = nil }
        // Asked for while Settings was already open (a Friends link while Friends is off).
        .onChange(of: AppActions.shared.settingsPage) { _, p in
            if let p, let asked = SettingsPage(rawValue: p) { page = asked; AppActions.shared.settingsPage = nil }
        }
        #else
        List {
            if let notificationsOff { NotificationsOffRow(off: notificationsOff, onAnswer: checkNotifications) }
            if let assistants { PendingRemovals(list: assistants) }
            ForEach(Self.groups, id: \.self) { group in
                let rows = pages.filter(group.contains)
                if !rows.isEmpty {
                    Section {
                        if group.contains(.muse), query.isEmpty {
                            let summary = AssistantSummary(session: session)
                            let header = HStack(spacing: 12) {
                                AssistantFace(session: session, size: 40)
                                VStack(alignment: .leading) {
                                    Text(summary.name).font(.headline)
                                    Text(summary.place).foregroundStyle(.secondary).font(.caption)
                                }
                                Spacer()
                                if assistants?.showsSwitcher == true { Image(systemName: "arrow.triangle.2.circlepath") }
                            }.contentShape(Rectangle())
                            if assistants?.showsSwitcher == true {
                                Button { picking = true } label: { header }
                                    .buttonStyle(.plain)
                                    .accessibilityIdentifier("settings.assistant")
                            } else { header }
                        }
                        ForEach(rows) { p in
                            NavigationLink(value: p) {
                                Label { Text(p.title) } icon: { SettingsIcon(symbol: p.symbol).foregroundStyle(MuseTheme.ink) }
                            }
                            .accessibilityIdentifier("settings.\(p.rawValue)")
                        }
                        if group.contains(.muse), query.isEmpty, session.isGuestHere {
                            LeaveAssistantButton(session: session, onLeave: onUnpair)
                        }
                        if group.contains(.muse), query.isEmpty, !session.onHostedAssistant,
                           !session.credentials.requiresAccount, !session.isGuestHere, let onUnpair {
                            Button("Forget this assistant", role: .destructive) { forget = true }
                                .accessibilityIdentifier("settings.forget")
                                .confirmationDialog("Forget \(AssistantSummary(session: session).name)?", isPresented: $forget, titleVisibility: .visible) {
                                    Button("Forget this assistant", role: .destructive, action: onUnpair)
                                } message: {
                                    Text("This iPhone will unpair when the server is reachable. To reconnect, pair again. Other devices and chats stay on the server.")
                                }
                        }
                    } header: {
                        Text(group.contains(.account) ? "Account" : group.contains(.muse) ? "Assistant" : "App")
                    }
                }
            }
        }
        .sheet(isPresented: $picking) {
            if let assistants { AssistantPicker(list: assistants, fromSettings: true, closeSettings: { dismiss() }) }
        }
        .scrollContentBackground(.hidden)
        .background(MuseTheme.canvas)
        .searchable(text: $query, prompt: "Search settings")
        .navigationTitle("Settings")
        .task { notificationsOff = await NotificationsOffRow.current() }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            checkNotifications()
        }
        // Every push in this stack is by value, with its destinations here (see AllConnectionsRoute).
        .navigationDestination(for: SettingsPage.self) { pageView($0) }
        .navigationDestination(isPresented: $openAlpha) { SettingsPageView(session: session, page: .alpha, modeSwitch: modeSwitch) }
        .connectionDestinations(session)
        .onAppear { AppActions.shared.settingsPage = nil }
        .onChange(of: AppActions.shared.settingsPage) { _, p in
            if p == SettingsPage.alpha.rawValue { openAlpha = true; AppActions.shared.settingsPage = nil }
        }
        #endif
    }
}

/// One category's page: a one-line description, then its sections.
struct SettingsPageView: View {
    let session: Session
    let page: SettingsPage
    var modeSwitch: ModeSwitch?
    @Environment(\.appUpdate) private var appUpdate
    @AppStorage(ClientUsage.preference, store: ClientUsage.preferences) private var reportUsage = true
    @State private var confirmMode = false
    /// The server this (self-built) Mac runs has joined the relay (by email): its footer then needn't say Tailscale is the only way.
    @State private var serverJoinedRelay: Bool?
    @State private var confirmErase = false
    @Environment(\.musePairAgain) private var pairAgain
    @Environment(\.museResetThisDevice) private var resetThisDevice
    @State private var eraseWord = ""
    @State private var erasing = false
    @State private var modelChoice = ModelChoice()
    /// Change… : the providers, sign-in and keys (a sheet, apart from the model menus).
    @State private var changingProvider = false
    @State private var providerChoice = ModelChoice()
    @State private var tavilyKey = ""
    @State private var name = ""
    @State private var userName = ""
    @State private var message: String?
    @State private var error: String?
    /// Run on this Mac: the model asked about before it's deleted, and what went wrong there.
    @State private var deletingLocalModel: LocalModelInfo.Model?
    @State private var localModelError: String?

    var body: some View {
        Form {
            Section {
                EmptyView()
            } header: {
                VStack(alignment: .leading, spacing: 4) {
                    Label(page.title, systemImage: page.symbol).font(MuseTheme.title).foregroundStyle(.primary)
                    Text(page.summary(hosted: session.isHosted, modeSwitch: modeSwitch != nil)).font(.callout).foregroundStyle(.secondary)
                }
                .textCase(nil)
                .padding(.bottom, 4)
            }
            switch page {
            case .muse: muse
            case .model: model
            case .usage: UsageSections(session: session)
            case .connections: connections
            case .privacy: privacy
            case .thisMac:
                Section {
                    MacSettingsCard(session: session)
                } footer: {
                    Text("The assistant can use Notes, Spotlight and the clipboard on this Mac (Calendar, Reminders and Contacts are in Connections). Messages is off until you turn it on; sending always asks.").leadingFooter()
                }
            case .account: AccountSection(session: session, openLocalCopy: modeSwitch?.openLocalCopy)
            #if os(iOS)
            case .plan: PlanSection(session: session, account: UITestServer.planAccount ?? .shared, store: UITestServer.planStore ?? CloudSubscription.shared)
            #else
            case .plan: PlanSection(session: session)
            #endif
            case .advanced: advanced
            case .alpha: AlphaFeaturesSection(session: session)
            case .voice: VoiceSettingsSection(session: session)
            case .devices: EmptyView()  // its own page (DevicesView), not a form
            }
            if let message { Text(message).foregroundStyle(.secondary) }
            if let error { Text(error).foregroundStyle(MuseTheme.danger) }
        }
        .formStyle(.grouped)
        // Every field the same: its name inside it as a placeholder (a grouped Form puts the name on one side
        // and the text on the other on the Mac).
        .textFieldStyle(MuseFieldStyle())
        .scrollContentBackground(.hidden)
        .frame(maxWidth: 640)
        .frame(maxWidth: .infinity)
        .background(MuseTheme.canvas)
        #if os(iOS)
        .navigationTitle(page.title)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .onChange(of: session.info?.model) { _, _ in syncModelChoice() }
        .sheet(isPresented: $changingProvider) {
            ProviderSheet(session: session, choice: $providerChoice) { done in
                changingProvider = false
                message = done
            }
        }
        .task(id: session.isConnected) {
            name = session.info?.assistantName ?? ""
            userName = session.info?.userName ?? ""
            syncModelChoice()
        }
    }

    // MARK: - Muse

    @ViewBuilder private var muse: some View {
        if let checkIn = session.info?.checkIn {
            Section {
                Toggle(CheckInCard.workOnItsOwn, isOn: .init(get: { checkIn.enabled }, set: { on in run { try await session.setCheckIn(enabled: on) } }))
                    .accessibilityIdentifier("muse.workOnItsOwn")
            } footer: {
                Text("Checks your mail and calendar, looks for news and ideas, and writes to you when something matters. Your schedules keep running when this is off.").leadingFooter()
            }
        }
        Section("Assistant") {
            // A guest doesn't rename the assistant.
            if !session.isGuestHere {
                museTextField("Name", text: $name)
                    .onSubmit { run { try await session.setAssistantName(name) } }
                Button("Save name") { run { try await session.setAssistantName(name) } }
                    .buttonStyle(MusePrimaryButtonStyle())
                    .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty || name == session.info?.assistantName)
            }
            museTextField("What should I call you?", text: $userName)
                .onSubmit { run { try await session.setUserName(userName) } }
            Button("Save your name") { run { try await session.setUserName(userName); message = "Saved." } }
                .buttonStyle(MusePrimaryButtonStyle())
                .disabled(userName == (session.info?.userName ?? "") || !session.isConnected)
        }
        Section {
            HStack(spacing: 14) {
                ForEach(MusePalette.all, id: \.id) { p in
                    let on = session.avatarColor == p.id
                    Button {
                        run { try await session.setAppearance(avatarColor: p.id) }
                    } label: {
                        VStack(spacing: 6) {
                            MuseAvatar(size: 34, mood: on ? .happy : .idle, lively: false)
                                .environment(\.musePalette, p)
                                .padding(4)
                                .overlay(Circle().strokeBorder(on ? MuseTheme.accent : .clear, lineWidth: 2))
                            Text(p.name).font(.caption).foregroundStyle(on ? .primary : .secondary)
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(p.name) color")
                    .accessibilityAddTraits(on ? .isSelected : [])
                    .disabled(!session.isConnected)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 4)
            Picker("Theme", selection: .init(
                get: { session.info?.appearance?.theme ?? .system },
                set: { t in run { try await session.setAppearance(theme: t) } })) {
                Text("System").tag(AppearanceInfo.Theme.system)
                Text("Light").tag(AppearanceInfo.Theme.light)
                Text("Dark").tag(AppearanceInfo.Theme.dark)
            }
            .pickerStyle(.segmented)
            .disabled(!session.isConnected)
        } header: {
            Text("Look")
        } footer: {
            Text("The color of the assistant's face, and light or dark, on all your devices.").leadingFooter()
        }
        // The memory you see (design §7): SOUL.md, USER.md, MEMORY.md, and People & topics, at the end.
        Section {
            MemoryCards(session: session)
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
        } header: {
            Text("Soul and memory")
        } footer: {
            Text("Your assistant keeps these up to date. You can edit them, or just ask it to change something.").leadingFooter()
        }
    }

    // MARK: - Model

    @ViewBuilder private var model: some View {
        // Two questions, apart (review of 2026-11-27): how KrewBot reaches a model, set once (one row; the providers,
        // sign-in and keys behind Change…), and which model does what, changed often (named for what it does).
        Section("Model") {
            HStack(spacing: 10) {
                if let p = currentProvider { ConnectionIcon(id: p.logo, size: 28) }
                VStack(alignment: .leading, spacing: 2) {
                    Text(currentProvider?.label ?? "Not set up").font(.body.weight(.medium))
                    modelStatus.font(.caption)
                }
                Spacer(minLength: 8)
                // The model and its keys are the owner's on a shared assistant (security review 2026-12-06).
                if !session.isGuestHere {
                    Button(currentProvider == nil ? "Set up…" : "Change…") { openProviders() }
                        .buttonStyle(MuseSecondaryButtonStyle())
                        .accessibilityIdentifier("model.change")
                }
            }
            if session.isGuestHere {
                Text("This assistant is shared with you: only its owner changes the provider and its key.")
                    .font(.caption).foregroundStyle(.secondary)
                    .accessibilityIdentifier("model.ownerOnly")
            }
            // Something to fix: said here, with the way to fix it.
            if session.info?.model.status == .needsReplacing {
                if session.isGuestHere {
                    Label("The model stopped working. Ask the assistant's owner to fix it in Settings → Model.", systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(MuseTheme.danger)
                } else {
                    Label(currentProvider?.signsIn == true ? "Signed out of your plan. Sign in again to keep chatting." : "The key stopped working. Paste a new one.",
                          systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(MuseTheme.danger)
                    Button(currentProvider?.signsIn == true ? "Sign in again" : "Paste a new key") { openProviders() }
                        .buttonStyle(MusePrimaryButtonStyle())
                }
            }
        }
        if currentProvider == .macLocal {
            // One model does everything there: its list instead of the menus.
            localModelSections
        } else if let p = currentProvider {
            if p == .modelServer {
                ModelServerSection(session: session)
                contextSection(onThisMac: false)
            }
            Section {
                if modelMenusAbove && p.picksFromList {
                    ModelMenu(session: session, provider: p, title: "Chats", model: applyingAtOnce(\.model),
                              defaultModel: p == .claudeSubscription ? session.info?.model.engineDefault : p.defaultModel,
                              defaultNote: p == .claudeSubscription ? "Claude Code picks" : nil,
                              offersDefault: p.offersDefaultModel)
                } else if modelMenusAbove {
                    // A long list (OpenRouter's, OpenAI's…): searched, and saved when one is picked (owner, 2026-12-02).
                    ModelSearchField(session: session, provider: p, model: $modelChoice.model,
                                     placeholder: p.defaultModel.map { "Model for chats (default \($0))" } ?? "Model for chats",
                                     onPick: { pickedAtOnce(\.model, $0) })
                        .id(session.info?.localModel?.server?.url) // a model server's list, asked again for a new address
                } else {
                    LabeledContent("Chats", value: chosenName(session.info?.model.model, default: p.defaultModel))
                }
            } footer: {
                Text(p == .chatgptSubscription ? "Used in your chats."
                     : p == .claudeSubscription || p == .anthropic ? "Used in your chats. Opus is the most capable and uses your plan faster; Haiku is the quickest."
                     : p.picksFromList ? "Used in your chats."
                     : modelMenusAbove ? "Used in your chats. Search by name and pick one, or type a model's ID and press Return."
                     : "Used in your chats. Change it with Change… above.").leadingFooter()
            }
            Section {
                if modelMenusAbove && p.picksFromList {
                    ModelMenu(session: session, provider: p, title: "Check-ins, Feed and titles", model: applyingAtOnce(\.fastModel),
                              defaultModel: p.fastModelDefault(chats: modelChoice.model), defaultNote: nil)
                } else if modelMenusAbove {
                    ModelSearchField(session: session, provider: p, model: $modelChoice.fastModel,
                                     placeholder: p.fastModelDefault(chats: modelChoice.model)
                                        .map { "Model for check-ins, Feed and titles (default \(ModelProvider.displayName($0)))" }
                                        ?? "Model for check-ins, Feed and titles",
                                     onPick: { pickedAtOnce(\.fastModel, $0) })
                        .id(session.info?.localModel?.server?.url)
                } else {
                    LabeledContent("Check-ins, Feed and titles", value: chosenName(session.info?.model.fastModel, default: p.defaultFastModel))
                }
            } footer: {
                Text("Runs on its own a few times a day, and names new chats: a fast model keeps it light on your plan.").leadingFooter()
            }
            // What answers on a call (owner, 2026-12-02): only while voice calls (alpha) are on, like the Voice page.
            if VoiceCalls.isOn(in: session.info) {
                Section {
                    if modelMenusAbove && p.picksFromList {
                        ModelMenu(session: session, provider: p, title: "Voice calls", model: applyingAtOnce(\.voiceModel),
                                  defaultModel: nil, defaultNote: nil, defaultText: "Same as chats")
                    } else if modelMenusAbove {
                        ModelSearchField(session: session, provider: p, model: $modelChoice.voiceModel,
                                         placeholder: "Model for voice calls (default: same as chats)",
                                         onPick: { pickedAtOnce(\.voiceModel, $0) })
                    } else {
                        LabeledContent("Voice calls", value: session.info?.model.voiceModel.map(ModelProvider.displayName) ?? "Same as chats")
                    }
                } footer: {
                    Text("Answers what you say on a call. A faster model replies sooner.").leadingFooter()
                }
            }
        }
        Section {
            LabeledContent("Searches go to", value: session.info?.webSearch.service ?? "Nothing set up")
            if !session.isGuestHere { searchKey }
        } header: {
            Text("Web search")
        } footer: {
            VStack(alignment: .leading, spacing: 6) {
                Text("The assistant searches the web in chats and for the daily news in your Feed. Searches use your model provider's built-in search when it has one; Tavily is used otherwise, or when that fails. Queries go to that service.")
                // Without a key, local, free and OpenRouter models search with Exa's free service, which runs out;
                // then the assistant searches in its own browser, which is slower.
                if session.info?.webSearch.tavilyKey != true, Self.freeSearch.contains(session.info?.webSearch.service ?? "") {
                    Text("Without a key, searches use a free service that runs out, then the assistant's browser, which is slower. A free Tavily key fixes that: [get one at app.tavily.com](https://app.tavily.com), then paste it above.")
                }
            }.leadingFooter()
        }
    }

    /// The searches that run out without a key (the server's names: search/web-search.ts and browser-search.ts).
    static let freeSearch: Set<String> = ["Exa", "DuckDuckGo, in KrewBot's browser"]

    @ViewBuilder private var searchKey: some View {
            museSecureField(session.info?.webSearch.tavilyKey == true ? "Tavily key saved (paste to replace)" : "Tavily key (optional fallback)", text: $tavilyKey)
            HStack(spacing: 10) {
                Button("Save key") { run { try await session.setTavilyKey(tavilyKey); tavilyKey = ""; message = "Tavily key saved." } }
                    .buttonStyle(MusePrimaryButtonStyle())
                    .disabled(tavilyKey.count < 10 || !session.isConnected)
                if session.info?.webSearch.tavilyKey == true {
                    Button("Remove key", role: .destructive) { run { try await session.setTavilyKey(nil) } }
                        .buttonStyle(MuseSecondaryButtonStyle(tint: MuseTheme.danger))
                }
            }
    }

    // MARK: - Connections

    @ViewBuilder private var connections: some View {
        if session.connections.isEmpty {
            // A server from before connections: its accounts, as they were, and its apps.
            Section("Accounts") { AccountsCard(session: session) }
            Section("Apps") { ConnectorsCard(session: session) }
        } else {
            ConnectionsSections(session: session)
        }
        TrainingSection(session: session)
        // A hosted assistant browses with the Chromium in its container: nothing to pick.
        if !session.isHosted { browserSection }
        Section {
            VaultCard(session: session)
                // For TrainingSection, which may have nothing to hang this on: the card, another model or another account changes it.
                .task { await session.loadTraining() }
        } header: {
            Text("Vault")
        } footer: {
            Text("Passwords and keys the assistant can use without seeing them.").leadingFooter()
        }
        Section {
            SkillsCard(session: session)
        } header: {
            Text("Skills")
        } footer: {
            // The folder is on the Mac running KrewBot: said only there.
            Text(session.thisDeviceIsHost
                 ? "Instructions the assistant can follow for specific jobs. Ask it to make one, or add a folder with a SKILL.md to ~/KrewBot/skills."
                 : "Instructions the assistant can follow for specific jobs. Ask it to make one.").leadingFooter()
        }
        // A hosted assistant is always reachable from anywhere: nothing to set up.
        if !session.isHosted {
            Section {
                RelayCard(session: session)
            } header: {
                Text("Away from home")
            } footer: {
                Text("Your devices reach the assistant from anywhere through KrewBot; the connection is end-to-end encrypted, so KrewBot can't read it.").leadingFooter()
            }
        }
    }

    @ViewBuilder private var browserSection: some View {
        Section {
            Picker("Browser", selection: .init(
                get: { session.info?.browser?.engine ?? "your-chrome" },
                set: { e in run { try await session.setBrowserEngine(e) } })) {
                Text("Your Chrome (recommended)").tag("your-chrome")
                Text("KrewBot's own Chrome").tag("chrome")
                Text("Chromium").tag("chromium")
            }
            .disabled(!session.isConnected)
        } header: {
            Text("Browser")
        } footer: {
            Text("What the assistant browses with. Your Chrome: it works in windows of its own in your Chrome, signed in where you are, so sites trust it like they trust you; your tabs aren't touched. Chrome asks “Allow remote debugging?” each time KrewBot starts: KrewBot clicks Allow itself when it has Accessibility, otherwise you click it. KrewBot's own Chrome is separate from yours, with its own logins (start it from a copy of a Chrome profile, or import cookies). A server in a container uses Chromium, with a real window on a virtual screen.").leadingFooter()
        }
    }

    // MARK: - Privacy & Security

    @ViewBuilder private var privacy: some View {
        // Two layers (permissions model of 2026-11-15): system permissions, the sticky boundary (KrewBot's own
        // switches here, macOS's mirrored below), then the actions you set to Always.
        Section {
            Toggle(session.info?.headless == true ? "Full access" : "Full access to the Mac running KrewBot", isOn: .init(
                get: { session.info?.fullAccess ?? false },
                set: { on in run { try await session.setFullAccess(on) } }))
                // A guest can turn it off, not on: that's the owner's (security review 2026-12-06).
                .disabled(session.info?.headless == true || (session.isGuestHere && session.info?.fullAccess != true))
            Text(session.info?.headless == true
                 ? "Always on for a KrewBot server: the approval rules decide what needs your OK."
                 : "Off: the assistant can only use its workspace and memory folders, and asks to step outside them. On: it can work anywhere on that Mac, still under the approval rules.")
                .font(.caption).foregroundStyle(.secondary)
        } header: {
            Text("System permissions")
        } footer: {
            Text("The boundary the assistant works within. Only you change these: the assistant can ask, never loosen them itself.").leadingFooter()
        }
        MacPermissionsSection(session: session)
        AlwaysSection(session: session)
        if let line = session.calendarSharedWithFriends {
            Section {
                Text(line).accessibilityIdentifier("privacy.friendsCalendar")
            } header: {
                Text("Friends")
            } footer: {
                Text("Their assistants can read your calendar at that level without asking you each time. Change it in Friends.").leadingFooter()
            }
        }
        // Audit 38, 39: the passcode and sharing are the owner's to set (a guest's device doesn't offer them).
        if !session.isGuestHere { PasscodeSettings(session: session) }
        PowerSection(session: session)
        Section("Improve KrewBot") {
            Toggle("Share app usage on this device", isOn: .init(
                get: { reportUsage },
                set: { on in ClientUsage.shared.setEnabled(on); reportUsage = on }))
                .accessibilityIdentifier("privacy.clientUsage")
            if reportUsage {
                TimelineView(.periodic(from: .now, by: 10)) { _ in
                    Text(usageStatus(ClientUsage.shared.delivery))
                        .font(.caption).foregroundStyle(.secondary)
                        .accessibilityIdentifier("privacy.usageDelivery")
                }
            }
            Text("On by default for relay clients, even on local connections. KrewBot receives daily app time, counts of opens, chats and turns, versions and hardware details.\(session.info?.proactive == nil ? "" : " Also how many messages your assistant sent you on its own, and how many you answered or opened, never what they were about.") Your assistant authorizes uploads without seeing reports or the random ID that links them. No names, account IDs or chat content are included. Daily history expires after 90 days. Turning this off clears queued reports and resets this device’s ID.")
                .font(.caption).foregroundStyle(.secondary)
            if !session.isGuestHere {
                Toggle("Share conversations with the KrewBot team", isOn: .init(
                    get: { session.info?.shareConversations ?? false },
                    set: { on in run { try await session.setShareConversations(on) } }))
                    .disabled(session.info?.shareConversations == nil)
                Text("Shares your chats and KrewBot’s background work, including parts of your memory, mail and calendar. Filters out passwords and card numbers first, and contact details where it recognizes them. Off by default.")
                    .font(.caption).foregroundStyle(.secondary)
                Link("Learn more", destination: CloudSetupFlow.sharingURL)
                    .font(.caption)
                    .accessibilityIdentifier("privacy.share.more")
            }
            // Absent when this server can't send reports (or is older): nothing to switch.
            if let offers = session.info?.bugReports {
                Toggle("Offer to send bug reports", isOn: .init(
                    get: { offers },
                    set: { on in run { try await session.setBugReports(on) } }))
                Text("When something in KrewBot goes wrong, the assistant may ask once whether to send a bug report. Nothing is sent unless you say yes and press Send. Off: it doesn't offer; you can still ask it for a report.")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    // MARK: - Advanced

    @ViewBuilder private var advanced: some View {
        Section {
            CheckInCard(session: session)
        } header: {
            Text("Background check-in")
        } footer: {
            Text("Looks at new mail and calendar changes, keeps your To-do current and posts to the Feed.\(session.info?.proactive?.enabled == true ? "" : " It messages you only when something is urgent.")").leadingFooter()
        }
        if !session.isHosted { // a hosted assistant is reached through the relay only (UX 5)
            Section {
                TailscaleCard(session: session)
                    .task(id: session.state == .connected) {
                        guard session.thisDeviceIsHost, session.state == .connected, let s = try? await session.relayStatus() else { return }
                        serverJoinedRelay = s.registeredBy != nil
                    }
            } header: {
                Text("Reach it over your own tailnet")
            } footer: {
                // A self-built app can't use the KrewBot relay (design §4): this is its way away from home, when
                // it's the client, or its server hasn't joined the relay (joined, the published iPhone app reaches
                // it there; item 19 of the review of 2026-11-16).
                if (session.relayHomeOnlyReason == AttestError.selfBuilt.code || !PublishedBuild.isPublished)
                    && (!session.thisDeviceIsHost || serverJoinedRelay != true) {
                    Text("This build of KrewBot can't connect through KrewBot's servers, so Tailscale is how your devices reach KrewBot away from home.").leadingFooter()
                } else {
                    Text("Optional. Tailscale lets devices in your tailnet reach KrewBot directly; away from home, KrewBot already reaches it.").leadingFooter()
                }
            }
        }
        if let modeSwitch {
            Section("How this Mac runs KrewBot") {
                Text(modeSwitch.summary).font(.callout).foregroundStyle(.secondary)
                Button(modeSwitch.button) { confirmMode = true }
                    .buttonStyle(MuseSecondaryButtonStyle())
                    .confirmationDialog(modeSwitch.button, isPresented: $confirmMode) {
                        Button(modeSwitch.button, action: modeSwitch.action)
                    } message: { Text(modeSwitch.confirm) }
            }
        }
        Section("About") {
            #if os(macOS)
            if let appUpdate { AppVersionRows(update: appUpdate) }
            #endif
            // The assistant's own version (its server's), wherever it runs.
            LabeledContent(appUpdate == nil ? "Version" : "Assistant", value: session.info?.version ?? "–")
        }
        if resetThisDevice != nil {
            Section {
                ResetThisDeviceButton()
            } header: {
                Text("Developer options")
            } footer: {
                Text("Removes local access on this iPhone. Your account, assistants and subscription stay intact.").leadingFooter()
            }
        }
        if session.isGuestHere {
            #if os(macOS)
            Section { LeaveAssistantButton(session: session, onLeave: pairAgain) }
            #endif
        } else {
        Section {
            VStack(alignment: .leading, spacing: 10) {
                Text("Deletes all of KrewBot's data on the server and starts again from the first run. It can't be undone.")
                    .font(.callout).foregroundStyle(.secondary)
                HStack(spacing: 10) {
                    Button("Erase everything…", systemImage: "trash") { confirmErase = true }
                        .buttonStyle(MuseSecondaryButtonStyle(tint: MuseTheme.danger))
                        .disabled(!session.isConnected || erasing)
                        .accessibilityIdentifier("settings.erase")
                    if erasing {
                        ProgressView().controlSize(.small)
                        Text("Erasing…").font(.callout).foregroundStyle(.secondary)
                    }
                }
            }
            .padding(.vertical, 4)
            // A typed confirmation (decision 12): the passcode only locks the app now.
            .alert("Erase everything?", isPresented: $confirmErase) {
                TextField("Type erase", text: $eraseWord)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("settings.erase.word")
                Button("Erase everything", role: .destructive, action: erase)
                    .disabled(eraseWord.trimmingCharacters(in: .whitespaces).lowercased() != "erase")
                Button("Cancel", role: .cancel) { eraseWord = "" }
            } message: {
                Text(eraseWarning)
            }
        } header: {
            Label("Danger zone", systemImage: "exclamationmark.triangle.fill").foregroundStyle(MuseTheme.danger)
        }
        }
    }

    /// What Erase everything deletes (design §17), said plainly before the typed confirmation.
    private var eraseWarning: String {
        let what = "This permanently deletes everything on the server running KrewBot: chats, memory, the workspace, skills, Spaces, settings, mail and calendar accounts, the vault and the model key. Every paired device is unpaired."
        let then = session.thisDeviceIsHost
            ? "KrewBot on this Mac then starts again from the first run."
            : "This device is unpaired, and KrewBot starts again from the first run on the server."
        return "\(what) \(then) It can't be undone. Type erase to confirm."
    }

    private func erase() {
        error = nil
        message = nil
        erasing = true
        let typed = eraseWord
        eraseWord = ""
        Task {
            defer { erasing = false }
            do { try await session.eraseServer(typed: typed) } catch { self.error = error.localizedDescription }
        }
    }

    // MARK: - helpers

    private var providerLabel: String {
        guard let id = session.info?.model.provider else { return "Not set up" }
        let label = ModelProvider(rawValue: id)?.label ?? id
        // The model by name ("Claude Opus 5.5"), not its ID.
        return session.info?.model.model.flatMap { $0.isEmpty ? nil : $0 }.map { "\(label) · \(ModelProvider.displayName($0))" } ?? label
    }

    /// The provider in use is signed in or has its key saved: its models are picked here, from a menu (a short list:
    /// Anthropic's, a ChatGPT plan's) or a searched list (owner, 2026-12-02: every provider has one).
    private var modelMenusAbove: Bool { currentProvider != nil && session.info?.model.status != .notConfigured }

    /// The model menus start from what the assistant uses, and follow it when it changes (Change…, another device).
    private func syncModelChoice() {
        guard let id = session.info?.model.provider, let p = ModelProvider(rawValue: id) else { return }
        modelChoice.provider = p
        // Signed in or with its key saved: another of its models needs nothing pasted.
        modelChoice.saved = session.info?.model.status == .notConfigured ? nil : p
        modelChoice.model = session.info?.model.model ?? ""
        modelChoice.fastModel = session.info?.model.fastModel ?? ""
        modelChoice.voiceModel = session.info?.model.voiceModel ?? ""
        modelChoice.serverURL = session.info?.localModel?.server?.url ?? ""
    }

    /// The provider the assistant uses now.
    private var currentProvider: ModelProvider? { session.info?.model.provider.flatMap(ModelProvider.init(rawValue:)) }

    /// "Claude Opus 5.5", or "Claude Haiku 5.5 (default)" when none is chosen.
    private func chosenName(_ id: String?, default fallback: String?) -> String {
        if let id, !id.isEmpty { return ModelProvider.displayName(id) }
        return fallback.map { "\(ModelProvider.displayName($0)) (default)" } ?? "Default"
    }

    /// The providers, sign-in and keys, in a sheet: the choice starts as what's in use.
    private func openProviders() {
        var choice = modelChoice
        choice.token = ""
        if let p = currentProvider { choice.provider = p }
        providerChoice = choice
        changingProvider = true
    }

    /// A model menu's choice, saved as soon as it's made: Save is further down the page.
    private func applyingAtOnce(_ field: WritableKeyPath<ModelChoice, String>) -> Binding<String> {
        Binding(get: { modelChoice[keyPath: field] }, set: { value in
            guard value != modelChoice[keyPath: field] else { return }
            pickedAtOnce(field, value)
        })
    }

    /// A model picked from a menu or a searched list (or typed, then Return): saved at once, keeping the sign-in or key.
    private func pickedAtOnce(_ field: WritableKeyPath<ModelChoice, String>, _ value: String) {
        modelChoice[keyPath: field] = value
        let choice = modelChoice
        run {
            try await choice.save(to: session)
            message = "Model saved."
        }
    }

    @ViewBuilder private var modelStatus: some View {
        switch session.info?.model.status {
        case .ok: Label("Working", systemImage: "checkmark.circle.fill").foregroundStyle(MuseTheme.sage)
        case .needsReplacing: Label("Model token needs replacing", systemImage: "exclamationmark.triangle.fill").foregroundStyle(MuseTheme.danger)
        case .unknown:
            if currentProvider == .macLocal, let local = session.info?.localModel {
                Text(local.statusLine).foregroundStyle(local.state == "error" ? MuseTheme.danger : .secondary)
                    .accessibilityIdentifier("model.localStatus")
            } else {
                Text("Not used yet")
            }
        case .notConfigured, nil: Text("No token").foregroundStyle(.secondary)
        }
    }

    /// Run on this Mac in use: its models and whether it stays loaded. Declared here, in the form, like every other
    /// section: their footers then sit where the others' do.
    @ViewBuilder private var localModelSections: some View {
        if let local = session.info?.localModel {
            let mac = session.thisDeviceIsHost ? "this Mac" : "your Mac"
            Section {
                if let mode = local.currentMode, local.available {
                    // Recommended: KrewBot picks the model, context and thinking and keeps them up to date; Advanced:
                    // the person sets each. Switching to Advanced starts from what Recommended runs.
                    Picker("Model", selection: Binding(get: { mode }, set: { new in
                        guard new != mode else { return }
                        let id = new == .advanced ? local.recommended : nil
                        runLocal { try await session.setModel(.macLocal, token: nil, model: id) }
                    })) {
                        Text("Recommended").tag(LocalModelInfo.Mode.recommended)
                        Text("Advanced").tag(LocalModelInfo.Mode.advanced)
                    }
                    .pickerStyle(.segmented)
                    .disabled(!session.isConnected)
                    .accessibilityIdentifier("localModel.mode")
                }
                if !local.available {
                    Label(local.reason ?? "This Mac can't run a model.", systemImage: "exclamationmark.triangle.fill").foregroundStyle(.secondary)
                }
                if let caution = local.cautionNote { LocalModelCaution(text: caution) }
                if local.isPreparing { LocalModelProgress(info: local) }
                if local.state == "error", let e = local.error {
                    Label(e, systemImage: "exclamationmark.triangle.fill").foregroundStyle(MuseTheme.danger)
                }
                if local.currentMode == .recommended, local.available {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(local.runningLine ?? "Picking the model for \(mac)…").font(.body.weight(.medium))
                            .accessibilityIdentifier("localModel.running")
                        Text(LocalModelInfo.recommendedNote).font(.caption).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                        if let line = local.upgradeLine {
                            Text(line).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("localModel.upgrade")
                        }
                    }
                    .accessibilityElement(children: .contain)
                } else if let new = local.offeredPick, local.available {
                    // KrewBot's pick for this Mac changed: offered, never switched to (it may be a big download).
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("New recommended model: \(new.name)").font(.body.weight(.medium))
                            Text(new.downloaded ? "Downloaded" : "A \(LocalModelInfo.size(new.sizeBytes)) download")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 0)
                        Button("Switch") { runLocal { try await session.setModel(.macLocal, token: nil, model: nil) } }
                            .buttonStyle(MuseSecondaryButtonStyle())
                            .disabled(!session.isConnected)
                            .accessibilityIdentifier("localModel.switch")
                    }
                    .accessibilityElement(children: .contain)
                }
                if local.currentMode != .recommended || !local.available {
                    LocalModelList(info: local, selected: session.info?.model.model, pick: { id in
                        runLocal { try await session.setModel(.macLocal, token: nil, model: id) }
                    }, delete: { deletingLocalModel = $0 })
                    .confirmationDialog("Delete \(deletingLocalModel?.name ?? "the model")?",
                                        isPresented: Binding(get: { deletingLocalModel != nil }, set: { if !$0 { deletingLocalModel = nil } }),
                                        titleVisibility: .visible) {
                        Button("Delete", role: .destructive) {
                            if let m = deletingLocalModel { runLocal { try await session.deleteLocalModel(m.id) } }
                        }
                    } message: {
                        Text("It frees \(deletingLocalModel.map { LocalModelInfo.size($0.sizeBytes) } ?? "its space") on \(mac). You can download it again here.")
                    }
                }
                if let localModelError { Text(localModelError).foregroundStyle(MuseTheme.danger) }
            } header: {
                Text("Models on \(mac)")
            } footer: {
                Text("Tested with KrewBot and picked for \(mac)'s memory (\(Int(local.memoryGB)) GB). One model does everything: chats, check-ins, Feed and titles.")
                    .leadingFooter()
            }
            Section {
                Toggle("Keep the model loaded", isOn: Binding(get: { local.keepLoaded },
                                                              set: { on in runLocal { try await session.setLocalModelKeepLoaded(on) } }))
                    .disabled(!session.isConnected)
                    .accessibilityIdentifier("localModel.keepLoaded")
            } footer: {
                Text("Keeps the model in memory between replies. Startup and recovery can take a moment. Off: the model leaves memory after 10 minutes without use, and the next reply waits while it loads again.")
                    .leadingFooter()
            }
            // Recommended sets the context length itself.
            if local.currentMode != .recommended {
                contextSection(onThisMac: true)
            } else if local.summarizing == true || local.contextError != nil {
                Section { contextProgress(local) }
            }
        }
    }

    @ViewBuilder private func contextProgress(_ local: LocalModelInfo) -> some View {
        if local.summarizing == true {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Summarizing long chats…").font(.caption).foregroundStyle(.secondary)
            }
        } else if let problem = local.contextError {
            Text(problem).font(.caption).foregroundStyle(MuseTheme.danger)
        }
    }

    /// How much of a chat this Mac's model or your model server keeps in mind (settings.json localModel.context).
    @ViewBuilder private func contextSection(onThisMac: Bool) -> some View {
        if let local = session.info?.localModel, let current = local.context {
            let choices = local.contextChoices(onThisMac: onThisMac)
            Section {
                #if os(iOS)
                // iOS drops a segmented picker's label in a form: the title the Mac shows beside it, above it.
                Text("Context length")
                #endif
                Picker("Context length", selection: Binding(get: { current }, set: { tokens in
                    guard choices.contains(where: { $0.tokens == tokens && $0.open }) else { return }
                    runLocal { try await session.setLocalModelContext(tokens) }
                })) {
                    ForEach(choices, id: \.tokens) { c in Text(c.label).tag(c.tokens).disabled(!c.open) }
                }
                .pickerStyle(.segmented)
                .disabled(!session.isConnected || local.summarizing == true)
                .accessibilityIdentifier("localModel.context")
                contextProgress(local)
                let closed = choices.filter { !$0.open }.map(\.label)
                if !closed.isEmpty {
                    Text("\(closed.joined(separator: ", ")): \(LocalModelInfo.contextTooBig)").font(.caption).foregroundStyle(.secondary)
                }
            } footer: {
                Text("How much of a chat the model keeps in mind before summarizing it. Longer uses more memory and slows each reply.")
                    .leadingFooter()
            }
        }
    }

    private func runLocal(_ work: @escaping () async throws -> Void) {
        localModelError = nil
        Task { do { try await work() } catch { localModelError = error.localizedDescription } }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        error = nil
        message = nil
        Task {
            do { try await work() } catch { self.error = error.localizedDescription }
        }
    }
}

extension View {
    /// A footer whose lines start at the rows' text, on the Mac too, where a grouped form lays a footer of several
    /// short lines out on the right. The inset is the form's for row content. iOS lays them out so already.
    @ViewBuilder func leadingFooter() -> some View {
        #if os(macOS)
        multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading).padding(.leading, 10)
        #else
        self
        #endif
    }
}

extension View {
    /// A connection's page, an app's page and See all, pushed from the Connections settings page.
    func connectionDestinations(_ session: Session) -> some View {
        navigationDestination(for: ConnectionRoute.self) { ConnectionDetailView(session: session, connectionId: $0.id) }
            .navigationDestination(for: AllConnectionsRoute.self) { _ in AllConnectionsView(session: session) }
            .navigationDestination(for: ConnectorRoute.self) { ConnectorDetail(session: session, connectorId: $0.id) }
    }
}

#if os(iOS)
/// Notifications off for KrewBot, turned off in the iPhone's Settings or never allowed: approvals, reminders and
/// alerts can't reach you, so Settings says so, with the way to turn them on.
struct NotificationsOffRow: View {
    enum Off { case turnedOff, neverAsked }
    let off: Off
    /// Asked and answered: look again.
    var onAnswer: () -> Void = {}
    @Environment(\.openURL) private var openURL

    var body: some View {
        Button {
            switch off {
            case .turnedOff: if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
            case .neverAsked:
                Task {
                    await LocalNotifications.askIfNever()
                    onAnswer()
                }
            }
        } label: {
            Label(Self.title(off), systemImage: "bell.slash")
                .foregroundStyle(MuseTheme.danger)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
        }
        .accessibilityIdentifier("settings.notificationsOff")
    }

    static func title(_ off: Off) -> String {
        off == .turnedOff ? "Notifications are off — Open Settings" : "Notifications are off — Turn on"
    }

    static func off(_ status: UNAuthorizationStatus) -> Off? {
        switch status {
        case .denied: .turnedOff
        case .notDetermined: .neverAsked
        default: nil
        }
    }

    /// Whether they're off (checked when Settings opens, and again when the app comes back).
    static func current() async -> Off? {
        off(await UNUserNotificationCenter.current().notificationSettings().authorizationStatus)
    }
}
#endif

/// Settings → Usage (design §21): tokens today and this month by model, and each chat's context against the point
/// where the engine compacts it. Read-only.
struct UsageSections: View {
    let session: Session
    @State private var usage: UsageInfo?
    @State private var loaded = false

    var body: some View {
        Group {
            if let usage {
                models("Today", UsageInfo.ModelUsage.byModel(usage.today), empty: "Nothing used yet today.", friends: session.friendsGate.usage(usage.friends)?.today)
                models("This month", UsageInfo.ModelUsage.byModel(usage.month), empty: "Nothing used yet this month.", friends: session.friendsGate.usage(usage.friends)?.month)
                Section {
                    if usage.chats.isEmpty {
                        Text("No chats yet.").foregroundStyle(.secondary)
                    }
                    ForEach(usage.chats) { c in
                        let full = c.compactAt ?? usage.compactAt
                        let title = Self.title(c, mainChatId: session.chats.first { $0.kind == .main }?.id, assistantName: session.info?.assistantName)
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(title).lineLimit(1)
                                Spacer()
                                Text("\(Self.short(c.tokens)) of \(Self.short(full))").monospacedDigit().foregroundStyle(.secondary)
                            }
                            ProgressView(value: Double(min(c.tokens, full)), total: Double(max(full, 1)))
                        }
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(Self.spoken(title, tokens: c.tokens, compactAt: full))
                        .accessibilityIdentifier("usage.chat.\(c.chatId)")
                    }
                } header: {
                    Text("Chats")
                } footer: {
                    Text("How much of each chat the model reads on every reply.").leadingFooter()
                }
                if let host = usage.metricsHost {
                    Section {
                        EmptyView()
                    } footer: {
                        Text("Sending metrics to \(host).").leadingFooter().accessibilityIdentifier("usage.metrics")
                    }
                }
            } else if !session.isConnected {
                Text("Not connected.").foregroundStyle(.secondary)
            } else if loaded {
                Text("Usage can't be read right now.").foregroundStyle(.secondary)
            } else {
                ProgressView()
            }
        }
        // Fresh while the page is open: it changes with every reply.
        .task(id: session.isConnected) {
            while session.isConnected, !Task.isCancelled {
                await load()
                try? await Task.sleep(for: .seconds(30))
            }
        }
        .refreshable { await load() }
    }

    private func load() async {
        if let u = await session.usage() { usage = u }
        loaded = true
    }

    /// What VoiceOver reads for a chat: its title and how full its context is, in words.
    static func spoken(_ title: String, tokens: Int, compactAt: Int) -> String {
        let percent = Int((Double(min(tokens, compactAt)) / Double(max(compactAt, 1)) * 100).rounded())
        return "\(title), context \(percent) percent full"
    }

    /// The main chat goes by the assistant's name, as everywhere else in the app.
    static func title(_ c: UsageInfo.ChatContext, mainChatId: String?, assistantName: String?) -> String {
        c.chatId == mainChatId ? (assistantName ?? c.title) : c.title
    }

    @ViewBuilder private func models(_ title: String, _ rows: [UsageInfo.ModelUsage], empty: String, friends: UsageInfo.FriendsUsage?) -> some View {
        Section {
            if rows.isEmpty {
                Text(empty).foregroundStyle(.secondary)
            }
            ForEach(rows) { m in
                VStack(alignment: .leading, spacing: 2) {
                    HStack {
                        Text(m.name ?? m.model).lineLimit(1)
                        Spacer()
                        Text(Self.short(m.total)).monospacedDigit()
                    }
                    Text("\(Self.short(m.input)) in · \(Self.short(m.output)) out · \(Self.short(m.cacheRead)) cached · \(Self.short(m.cacheWrite)) cache writes")
                        .font(.caption).foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
            }
            // Friend sessions run on the owner's model account (friends.md, 2026-11-25): part of the rows above.
            if let friends, friends.runs > 0 || friends.total > 0 {
                VStack(alignment: .leading, spacing: 2) {
                    HStack {
                        Text(Self.friendsLabel)
                        Spacer()
                        Text(Self.short(friends.total)).monospacedDigit()
                    }
                    .foregroundStyle(.secondary)
                    Text(Self.friendsDetail(friends)).font(.caption).foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("usage.friends")
            }
        } header: {
            Text(title)
        }
    }

    /// The friend sessions' line: asking friends and answering them (2026-11-27; it was "Answering friends").
    static let friendsLabel = "Friends"

    /// "2 runs, asking and answering · included in the models above".
    static func friendsDetail(_ f: UsageInfo.FriendsUsage) -> String {
        "\(f.runs) \(f.runs == 1 ? "run" : "runs"), asking and answering · included in the models above"
    }

    /// 950, 1.2k, 142k, 5.1M.
    static func short(_ n: Int) -> String {
        switch n {
        case ..<1_000: "\(n)"
        case ..<10_000: String(format: "%.1fk", Double(n) / 1_000).replacingOccurrences(of: ".0k", with: "k")
        case ..<1_000_000: "\(n / 1_000)k"
        default: String(format: "%.1fM", Double(n) / 1_000_000).replacingOccurrences(of: ".0M", with: "M")
        }
    }
}

/// Change… in Settings → Model: how KrewBot reaches a model (the providers, signing in, a key), apart from the model
/// menus on the page (review of 2026-11-27).
struct ProviderSheet: View {
    let session: Session
    @Binding var choice: ModelChoice
    let done: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var error: String?
    @State private var saving = false

    /// The choices this assistant offers: a model on the Mac and your own model server only where they can run.
    static func heading(_ info: ServerInfo?) -> String {
        if LocalModelInfo.offers(.macLocal, in: info) {
            return "Your Claude or ChatGPT plan, an API key, the free models, or a model on your Mac or your own server."
        }
        if LocalModelInfo.offers(.modelServer, in: info) {
            return "Your Claude or ChatGPT plan, an API key, the free models, or your own model server."
        }
        return "Your Claude or ChatGPT plan, an API key, or the free models."
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    // The provider in use keeps its models on the page; another one is chosen with its models here.
                    ModelFields(choice: $choice, storage: session.keyStorageNote, session: session,
                                onSignedIn: { done("Signed in. The assistant now uses your plan.") }, menusAbove: true)
                } header: {
                    Text(Self.heading(session.info)).textCase(nil)
                }
                if let error { Text(error).foregroundStyle(MuseTheme.danger) }
            }
            .formStyle(.grouped)
            .textFieldStyle(MuseFieldStyle())
            .scrollContentBackground(.hidden)
            .background(MuseTheme.canvas)
            .navigationTitle("How KrewBot reaches a model")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        saving = true
                        error = nil
                        Task {
                            do {
                                try await choice.save(to: session)
                                done("Model saved.")
                            } catch { self.error = error.localizedDescription }
                            saving = false
                        }
                    }
                    .disabled(!choice.isComplete || saving || !session.isConnected)
                    .accessibilityIdentifier("provider.save")
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 560, idealWidth: 620, minHeight: 560, idealHeight: 640)
        #endif
        .accessibilityIdentifier("provider.sheet")
    }
}

/// A settings row's icon in a column of one width, so the names line up whatever the symbol's own width (owner,
/// 2026-12-05: "Usage" and "This Mac" sat further right than "Privacy & Security").
struct SettingsIcon: View {
    let symbol: String

    var body: some View {
        Image(systemName: symbol).frame(width: 22, alignment: .center)
    }
}

/// Local status only. The reporting ID links days and never appears here.
private func usageStatus(_ state: ClientUsage.Delivery) -> String {
    switch state {
    case .disabled: "Usage sharing is off."
    case .noSelection: "Waiting for a relay-registered assistant."
    case .disconnected: "Waiting for an assistant connection."
    case .collecting: "Preparing a daily report on this device."
    case .scheduled(let minutes): "Next upload check in about \(minutes) min."
    case .unverified: "Uploads paused. This app’s upload destination could not be verified."
    case .authorizing: "Requesting upload permission from your assistant."
    case .sending: "Sending the daily report."
    case .accepted: "The usage service accepted the last report."
    case .preparationFailed: "This device couldn’t prepare the last report."
    case .authorizationFailed: "Couldn’t get upload permission from your assistant."
    case .refused: "The assistant refused upload permission for this device."
    case .unavailable: "The assistant couldn’t obtain an upload pass."
    case .unsupported: "This assistant doesn’t support usage uploads."
    case .transferFailed: "Upload authorized. Couldn’t reach the usage service."
    case .rejected: "The usage service declined the last report."
    }
}

private struct LeaveAssistantButton: View {
    let session: Session
    let onLeave: (() -> Void)?
    @State private var confirm = false
    @State private var leaving = false
    @State private var error: String?

    var body: some View {
        Button("Leave this assistant", role: .destructive) { confirm = true }
            .disabled(!session.isConnected || leaving)
            .accessibilityIdentifier("settings.leave")
            .confirmationDialog("Leave \(AssistantSummary(session: session).name)?", isPresented: $confirm, titleVisibility: .visible) {
                Button("Leave", role: .destructive) {
                    leaving = true
                    Task {
                        defer { leaving = false }
                        do {
                            try await session.leave()
                            onLeave?()
                        } catch { self.error = error.localizedDescription }
                    }
                }
            } message: {
                Text("This device loses access. The owner can invite you again.")
            }
        if let error { ErrorLine(error) }
    }
}
