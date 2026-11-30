// Friends (docs/localmuse/friends.md): other people's assistants yours can talk to. The list, a labelled
// invite to show (QR or link) or one to paste (opening it is the consent: no accept step), and each friend's
// page: what your assistant may share with theirs, the questions you asked them (side chats, a word the screens
// don't use) and everything said, Rename and Remove.
import LocalMuseCore
import SwiftUI

struct FriendsView: View {
    let session: Session
    @State private var inviting = false
    @State private var adding = false
    @State private var error: String?

    var body: some View {
        Group {
            if session.friends.isEmpty && session.openFriendInvites.isEmpty {
                VStack(spacing: 0) {
                    MuseEmptyState(title: "No friends yet", symbol: "person.2",
                                   detail: "Your assistant can ask a friend's assistant things, like when they're free. You choose what it may share.")
                    buttons.padding(.bottom, 40)
                }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        if !session.friends.isEmpty {
                            Text("Friends").font(MuseTheme.headline).padding(.top, 4)
                            ForEach(session.friends) { f in
                                NavigationLink {
                                    FriendDetailView(session: session, friendId: f.id)
                                } label: {
                                    FriendRow(friend: f)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        invites
                        buttons.padding(.top, 8)
                        if let error { Text(error).font(.callout).foregroundStyle(MuseTheme.danger) }
                    }
                    .padding(24)
                    .frame(maxWidth: MuseTheme.column)
                    .frame(maxWidth: .infinity)
                    .animation(.snappy, value: session.friends)
                }
            }
        }
        .background(MuseTheme.canvas)
        .navigationTitle("Friends")
        .task(id: "\(session.isConnected)\(inviting)") {
            if session.isConnected, !inviting { try? await session.loadFriendInvites() }
        }
        .sheet(isPresented: $inviting) { FriendInviteSheet(session: session) }
        .sheet(isPresented: $adding) { AddFriendSheet(session: session) }
    }

    /// Your invites nobody has opened yet, each with a Cancel (2026-11-27): the link stops working at once.
    @ViewBuilder private var invites: some View {
        ForEach(session.openFriendInvites) { i in
            HStack(spacing: 12) {
                Image(systemName: "hourglass").foregroundStyle(.secondary)
                Text(FriendCopy.openInvite(label: i.label, expiresAt: i.expiresAt.date))
                    .font(.callout).foregroundStyle(.secondary)
                Spacer(minLength: 4)
                Button("Cancel") {
                    Task {
                        do { try await session.cancelFriendInvite(i.id) } catch { self.error = error.localizedDescription }
                    }
                }
                .buttonStyle(MuseQuietButtonStyle())
                .accessibilityLabel("Cancel the invite for \(i.label)")
            }
            .museCard(padding: 12)
        }
    }

    private var buttons: some View {
        // Side by side when they fit; stacked on a small iPhone, rather than squeezed.
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) { buttonPair }
            VStack(spacing: 10) { buttonPair }
        }
        .disabled(!session.isConnected)
        .frame(maxWidth: .infinity)
    }

    @ViewBuilder private var buttonPair: some View {
        Button("Invite a friend", systemImage: "qrcode") { inviting = true }
            .buttonStyle(MusePrimaryButtonStyle())
        // Opening the invite a friend sent you (2026-11-27: "Add a friend" read like a second way to invite).
        Button("Paste their invite", systemImage: "link") { adding = true }
            .buttonStyle(MuseSecondaryButtonStyle())
    }
}

/// A friend in the list: a face, the name and where things stand.
struct FriendRow: View {
    let friend: Friend

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: "person.crop.circle")
                .font(.system(size: 20))
                .foregroundStyle(MuseTheme.accent)
                .frame(width: 46, height: 46)
                .background(MuseTheme.wash, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
            VStack(alignment: .leading, spacing: 4) {
                Text(friend.name).font(MuseTheme.headline).lineLimit(1)
                if friend.theirName != friend.name {
                    Text(friend.theirName).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                // "Friends" on every row of the Friends list says nothing: only a friendship still being made shows.
                if friend.status != .friends { FriendStatusPill(status: friend.status) }
                if let activity = friend.activity {
                    Text(activity.line()).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        .accessibilityIdentifier("friend.activity")
                }
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
        }
        .museCard(padding: 14)
        .contentShape(Rectangle())
    }
}

struct FriendStatusPill: View {
    let status: Friend.Status

    var body: some View {
        switch status {
        case .friends: MuseStatusPill(title: "Friends", symbol: "checkmark", tint: MuseTheme.sage)
        case .invited: MuseStatusPill(title: "Reaching their assistant…", symbol: "hourglass", tint: .secondary)
        case .removed: MuseStatusPill(title: "Not friends", symbol: "person.slash", tint: .secondary)
        }
    }
}

// MARK: - Invite and add

/// A one-time invite for a friend, labelled with who it's for: a QR code to scan and the link to send (24
/// hours, works once). Whoever opens it becomes your friend, so send it only to them.
struct FriendInviteSheet: View {
    let session: Session
    @State private var label = ""
    /// The owner's name, carried by the invite (the friend lists them under it): prefilled from settings.json
    /// user.name, editable, and saved there when it changes (decision of 2026-11-26: never "the owner").
    @State private var yourName = ""
    @State private var making = false
    @State private var invite: FriendInvite?
    @State private var error: String?
    @State private var copied = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 16) {
            Text("Invite a friend").font(MuseTheme.title)
            if invite == nil, !making {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Who is it for?").font(MuseTheme.headline)
                    TextField("Their name, like Marco", text: $label)
                        .textFieldStyle(MuseFieldStyle())
                        .onSubmit { Task { await make() } }
                    Text("They'll be listed under this name. Whoever opens the invite becomes your friend, so send it only to them.")
                        .font(.caption).foregroundStyle(.secondary)
                    Text("Your name, as your friend sees it").font(MuseTheme.headline).padding(.top, 6)
                    TextField("Your name", text: $yourName)
                        .textFieldStyle(MuseFieldStyle())
                        .onSubmit { Task { await make() } }
                    if let error { Text(error).font(.callout).foregroundStyle(MuseTheme.danger) }
                }
                Button("Make invite") { Task { await make() } }
                    .buttonStyle(MusePrimaryButtonStyle())
                    .disabled(!FriendInviteNames.ready(label: label, yourName: yourName) || !session.isConnected)
            }
            if let invite {
                if let image = qrImage(invite.link) {
                    Image(platformImage: image).interpolation(.none).resizable().scaledToFit().frame(width: 200, height: 200)
                        .padding(14)
                        .background(.white, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
                        .shadow(color: MuseTheme.accent.opacity(0.15), radius: 12, y: 4)
                        .accessibilityLabel("Invite QR code")
                }
                Text("Have \(label) scan this with their iPhone camera, or send them the link.")
                    .font(.callout).multilineTextAlignment(.center)
                Text(invite.link)
                    .font(.caption.monospaced()).foregroundStyle(.secondary)
                    .lineLimit(2).truncationMode(.middle)
                    .textSelection(.enabled)
                HStack(spacing: 10) {
                    Button(copied ? "Copied" : "Copy link", systemImage: copied ? "checkmark" : "doc.on.doc") {
                        copyToClipboard(invite.link)
                        copied = true
                    }
                    .buttonStyle(MuseSecondaryButtonStyle())
                    ShareLink(item: invite.link) { Label("Share", systemImage: "square.and.arrow.up") }
                        .buttonStyle(MuseSecondaryButtonStyle())
                }
                Text("Works once · expires \(invite.expiresAt.date, format: .relative(presentation: .named))")
                    .font(.caption).foregroundStyle(.secondary)
            } else if making {
                ProgressView().padding(40)
            }
            if invite == nil {
                // One primary button at a time: Make invite is the one until there's an invite.
                Button("Cancel") { dismiss() }.buttonStyle(MuseSecondaryButtonStyle())
            } else {
                Button("Done") { dismiss() }
                    .buttonStyle(MusePrimaryButtonStyle())
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(24)
        .friendSheetFrame()
        .background(MuseTheme.canvas)
        .museAppearance()
        .onAppear { if yourName.isEmpty { yourName = session.info?.userName ?? "" } }
    }

    private func make() async {
        let name = label.trimmingCharacters(in: .whitespacesAndNewlines)
        guard FriendInviteNames.ready(label: label, yourName: yourName), !making else { return }
        error = nil
        making = true
        defer { making = false }
        do {
            if let save = FriendInviteNames.toSave(yourName: yourName, known: session.info?.userName) {
                try await session.setUserName(save)
            }
            invite = try await session.createFriendInvite(label: name)
        } catch { self.error = error.localizedDescription }
    }
}

/// The invite sheet's two names: who it's for, and the owner's own (carried by the invite).
enum FriendInviteNames {
    static func trimmed(_ s: String) -> String { s.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// Both names said.
    static func ready(label: String, yourName: String) -> Bool { !trimmed(label).isEmpty && !trimmed(yourName).isEmpty }

    /// The owner's name to save as user.name first: when it's new or changed; nil when settings.json has it already.
    static func toSave(yourName: String, known: String?) -> String? {
        let name = trimmed(yourName)
        return name.isEmpty || name == trimmed(known ?? "") ? nil : name
    }
}

/// Paste a friend's invite link: opening it makes you friends (their invite was their consent).
struct AddFriendSheet: View {
    let session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var error: String?
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Paste their invite").font(MuseTheme.headline)
            Text("Paste the invite link your friend sent you. It starts with krewbot://friend. You become friends once their assistant is reached.")
                .font(.callout).foregroundStyle(.secondary)
            TextField("krewbot://friend?…", text: $text, axis: .vertical)
                .lineLimit(3...6)
                .textFieldStyle(MuseFieldStyle())
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
                .onSubmit(go)
            if let error { Text(error).font(.callout).foregroundStyle(MuseTheme.danger) }
            HStack {
                Button("Cancel") { dismiss() }.buttonStyle(MuseSecondaryButtonStyle())
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button("Add friend", action: go)
                    .buttonStyle(MusePrimaryButtonStyle())
                    .keyboardShortcut(.defaultAction)
                    .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy || !session.isConnected)
            }
        }
        .padding(24)
        .friendSheetFrame()
        .background(MuseTheme.canvas)
        .museAppearance()
        .presentationDetents([.medium])
    }

    private func go() {
        guard let invite = FriendInviteLink(text) else {
            error = "That isn't a friend invite. Copy the whole link and try again."
            return
        }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await session.useFriendInvite(invite.link)
                dismiss()
            } catch { self.error = error.localizedDescription }
        }
    }
}

// MARK: - A friend's page

/// What your assistant may share with this friend, the questions you asked them, everything said, Rename and
/// Remove. `setup` is the one-screen sharing setup right after becoming friends (no questions or log yet): its
/// Done saves what was chosen (2026-11-27: Done used to close it and drop the choices unless Save came first).
struct FriendDetailView: View {
    let session: Session
    let friendId: String
    var setup = false
    @Environment(\.dismiss) private var dismiss
    @State private var draft = SharingDraft()
    /// The sharing the draft started from: a change from elsewhere replaces the draft unless it was edited.
    @State private var base: FriendSharing?
    @State private var library: [LocalMuseCore.LibraryItem] = []
    @State private var saving = false
    @State private var error: String?
    @State private var confirmRemove = false
    @State private var renaming = false
    @State private var newName = ""
    @State private var asking = false

    private var friend: Friend? { session.friends.first { $0.id == friendId } }
    private var edited: Bool { base.map { draft.sharing != $0.normalized } ?? false }

    var body: some View {
        Group {
            if let friend {
                form(friend)
            } else {
                ContentUnavailableView("Not a friend anymore", systemImage: "person.slash")
            }
        }
        .navigationTitle(friend?.name ?? "Friend")
        .task(id: session.isConnected) {
            guard session.isConnected else { return }
            if !setup {
                try? await session.loadFriendMessages(friendId)
                try? await session.loadFriendConversations(friendId)
            }
            library = (try? await session.library()) ?? library
        }
        .onChange(of: friend?.sharing, initial: true) { _, sharing in
            guard let sharing, !edited else { return }
            draft = SharingDraft(sharing)
            base = sharing
        }
        .onChange(of: friend == nil) { _, gone in if gone { dismiss() } }
        // Leaving the page keeps what was changed (2026-11-27), as the setup screen's Done does; widening is
        // announced on the other devices as when saved by hand.
        .onDisappear {
            guard FriendPageLeave.saves(edited: edited, setup: setup), friend != nil else { return }
            let sharing = draft.sharing
            Task { try? await session.setFriendSharing(friendId, sharing) }
        }
        .toolbar {
            if setup {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        switch FriendSetupDone.action(edited: edited) {
                        case .save: save(thenDismiss: true)
                        case .dismiss: dismiss()
                        }
                    }
                    .disabled(saving)
                }
            }
        }
    }

    private func form(_ friend: Friend) -> some View {
        Form {
            Section {
                EmptyView()
            } header: {
                VStack(alignment: .leading, spacing: 6) {
                    Text(friend.name).font(MuseTheme.title).foregroundStyle(.primary)
                    if friend.theirName != friend.name {
                        Text("Calls themselves \(friend.theirName)").font(.caption).foregroundStyle(.secondary)
                    }
                    FriendStatusPill(status: friend.status)
                    if setup {
                        Text("You're friends now. Choose what your assistant may tell \(friend.name)'s assistant. Nothing is shared until you choose; you can change it any time in Friends.")
                            .font(.callout).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.top, 4)
                    }
                }
                .textCase(nil)
                .padding(.bottom, 4)
            }
            if !setup, friend.status == .friends {
                Section {
                    Button("Ask their assistant…", systemImage: "bubble.left.and.text.bubble.right") { asking = true }
                } footer: {
                    Text("Or just ask in any chat, like “ask \(friend.name) if Thursday works”.")
                }
            }
            sharing(friend)
            if !setup {
                sideChats(friend)
                log(friend)
                Section {
                    Button("Rename…") { newName = friend.name; renaming = true }
                    Button("Remove…", role: .destructive) { confirmRemove = true }
                }
            }
            if let error { Text(error).foregroundStyle(MuseTheme.danger) }
        }
        .formStyle(.grouped)
        .textFieldStyle(MuseFieldStyle())
        .scrollContentBackground(.hidden)
        .disabled(!session.isConnected)
        .frame(maxWidth: 640)
        .frame(maxWidth: .infinity)
        .background(MuseTheme.canvas)
        .confirmationDialog("Remove \(friend.name)?", isPresented: $confirmRemove, titleVisibility: .visible) {
            Button("Remove", role: .destructive) { run { try await session.removeFriend(friend.id) } }
        } message: {
            Text("Your assistants stop talking and what you shared is forgotten. They aren't told. Only a new invite makes you friends again.")
        }
        .alert("Rename", isPresented: $renaming) {
            TextField("Name", text: $newName)
            Button("Cancel", role: .cancel) {}
            Button("Rename") {
                let name = newName.trimmingCharacters(in: .whitespacesAndNewlines)
                if !name.isEmpty { run { try await session.renameFriend(friend.id, name) } }
            }
        }
        .sheet(isPresented: $asking) {
            AskFriendSheet(session: session, friendId: friend.id, message: "")
        }
    }

    // MARK: Sharing

    @ViewBuilder private func sharing(_ friend: Friend) -> some View {
        Section {
            Picker("Calendar", selection: $draft.calendar) {
                Text("Off").tag(FriendSharing.Calendar.off)
                Text("Free or busy").tag(FriendSharing.Calendar.freeBusy)
                Text("Details").tag(FriendSharing.Calendar.details)
            }
        } header: {
            Text("What your assistant may share")
        } footer: {
            Text("\(FriendCopy.calendarFooter(draft.calendar)) Their assistant sees only what you choose on this screen. Sharing more is announced on your other devices.")
        }
        // No wiki pages here: the wiki is the assistant's own memory, shown nowhere else (2026-11-26). The draft
        // keeps any `wikiPages` set in settings.json, so editing the rest never drops them.
        Section("Spaces") {
            ForEach(draft.spaces, id: \.self) { name in
                removable(session.spaces.first { $0.name == name }?.title ?? name) { draft.spaces.removeAll { $0 == name } }
            }
            let more = session.spaces.filter { !draft.spaces.contains($0.name) }
            if !more.isEmpty {
                Menu("Add a Space") {
                    ForEach(more) { s in Button(s.title) { draft.spaces.append(s.name) } }
                }
            } else if draft.spaces.isEmpty {
                Text("No Spaces yet.").foregroundStyle(.secondary)
            }
        }
        Section("Library") {
            ForEach(draft.library, id: \.self) { id in
                removable(library.first { $0.id == id }?.name ?? id) { draft.library.removeAll { $0 == id } }
            }
            let more = library.filter { !draft.library.contains($0.id) }
            if !more.isEmpty {
                Menu("Add from Library") {
                    ForEach(more) { item in Button(item.name) { draft.library.append(item.id) } }
                }
            } else if draft.library.isEmpty {
                Text("Nothing in your Library yet.").foregroundStyle(.secondary)
            }
        }
        Section {
            TextField("What your assistant may tell them", text: $draft.note, axis: .vertical).lineLimit(2...6)
            TextField("Rules, like “travel and food yes, nothing about work”", text: $draft.rules, axis: .vertical).lineLimit(2...6)
        } header: {
            Text("In your words")
        }
        // Not sharing: whether your check-ins may suggest asking them (friends.md "Mode"). Nothing is ever sent
        // on its own. ("When you ask" / "Also on its own", under the sharing, read like their assistant could
        // contact you, or yours could write to them by itself.)
        Section {
            Picker("Suggest questions for \(friend.name)", selection: $draft.mode) {
                Text("No").tag(FriendSharing.Mode.onRequest)
                Text("Yes, in the Feed").tag(FriendSharing.Mode.alsoProactive)
            }
        } header: {
            Text("Asking \(friend.name)")
        } footer: {
            Text("Your assistant asks \(friend.name)'s assistant only when you tell it to. With suggestions on, your check-in may also suggest a question in the Feed; nothing is sent until you tap it and send it.")
        }
        if !setup { saveRow }
    }

    /// Save and Undo (the setup screen's Done saves instead); leaving the page saves too.
    private var saveRow: some View {
        Section {
            HStack {
                Button("Save") { save() }
                    .buttonStyle(MusePrimaryButtonStyle())
                    .disabled(!edited || saving)
                Button("Undo changes") { if let base { draft = SharingDraft(base) } }
                    .buttonStyle(MuseQuietButtonStyle())
                    .disabled(!edited || saving)
                if saving { ProgressView().controlSize(.small) }
            }
        } footer: {
            Text("Changes are also saved when you leave this page.")
        }
    }

    private func removable(_ title: String, remove: @escaping () -> Void) -> some View {
        HStack {
            Text(title).lineLimit(1)
            Spacer()
            Button(action: remove) { Image(systemName: "minus.circle").museIconTarget() }
                .buttonStyle(.borderless)
                .foregroundStyle(.secondary)
                .accessibilityLabel("Stop sharing \(title)")
        }
    }

    private func save(thenDismiss: Bool = false) {
        let sharing = draft.sharing
        saving = true
        error = nil
        Task {
            defer { saving = false }
            do {
                try await session.setFriendSharing(friendId, sharing)
                if let now = friend?.sharing { base = now; draft = SharingDraft(now) }
                if thenDismiss { dismiss() }
            } catch { self.error = error.localizedDescription }
        }
    }

    // MARK: Side chats and the log

    @ViewBuilder private func sideChats(_ friend: Friend) -> some View {
        let chats = (session.friendConversations[friendId] ?? []).filter { $0.direction == .out }
        Section {
            if chats.isEmpty {
                Text("Nothing asked yet.").foregroundStyle(.secondary)
            }
            ForEach(chats) { c in
                NavigationLink {
                    FriendConversationView(session: session, friend: friend, conversation: c)
                } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(c.request ?? "Question").lineLimit(2)
                        HStack(spacing: 6) {
                            Text(FriendCopy.state(c.state, friend: friend.name)).foregroundStyle(c.state == .done ? MuseTheme.sage : MuseTheme.apricot)
                            Text(c.updatedAt.date, format: .relative(presentation: .named)).foregroundStyle(.secondary)
                        }
                        .font(.caption)
                    }
                }
            }
        } header: {
            Text("Questions you asked")
        } footer: {
            Text("When you ask \(friend.name) something, your assistant talks with theirs and posts the answer in your chat.")
        }
    }

    @ViewBuilder private func log(_ friend: Friend) -> some View {
        let messages = session.friendMessages[friendId] ?? []
        Section("Everything your assistants said") {
            if session.hasMoreFriendMessages[friendId] == true {
                Button("Show earlier") { run { try await session.loadEarlierFriendMessages(friendId) } }
                    .buttonStyle(MuseQuietButtonStyle())
            }
            if messages.isEmpty {
                Text("Nothing yet.").foregroundStyle(.secondary)
            }
            ForEach(messages) { m in
                FriendMessageRow(message: m, theirs: friend.name, yours: session.info?.assistantName ?? "Your assistant")
            }
        }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        error = nil
        Task {
            do { try await work() } catch { self.error = error.localizedDescription }
        }
    }
}

/// One message in a friend's log: who, what kind, the text, when, and whether ours has reached them.
struct FriendMessageRow: View {
    let message: FriendMessage
    let theirs: String
    let yours: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Image(systemName: message.direction == .in ? "arrow.down.left" : "arrow.up.right")
                    .foregroundStyle(message.direction == .in ? MuseTheme.accent : MuseTheme.sage)
                Text(message.direction == .in ? theirs : yours).font(.caption.weight(.semibold))
                Text(Self.kind(message.kind)).font(.caption).foregroundStyle(.secondary)
                Spacer(minLength: 4)
                if message.direction == .out, !message.delivered {
                    Label("Not delivered yet", systemImage: "clock").font(.caption2).foregroundStyle(MuseTheme.apricot)
                }
                Text(message.createdAt.date.formatted(date: .abbreviated, time: .shortened))
                    .font(.caption2).foregroundStyle(.secondary).monospacedDigit()
            }
            if !message.text.isEmpty {
                Text(message.text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    static func kind(_ k: FriendMessage.Kind) -> String {
        switch k {
        case .ask: "asked"
        case .reply: "answered"
        case .waiting: "will answer later"
        case .end: "finished"
        }
    }
}

/// Opening a friend's invite (2026-11-27): with several assistants, ask which one first; then confirm, asking your
/// name when this assistant doesn't know it; once chosen with the name known, just add.
enum FriendInviteOpening {
    enum Step: Equatable { case chooseAssistant, confirm, add }

    static func needsName(_ known: String?) -> Bool { FriendInviteNames.trimmed(known ?? "").isEmpty }

    static func step(assistants: Int, chosen: Bool, knownName: String?) -> Step {
        if !chosen { return assistants > 1 ? .chooseAssistant : .confirm }
        return needsName(knownName) ? .confirm : .add
    }
}

/// Leaving a friend's page saves what was changed, like the setup screen's Done (2026-11-27).
enum FriendPageLeave {
    static func saves(edited: Bool, setup: Bool) -> Bool { edited && !setup }
}

/// The friend setup screen's Done: it saves what was chosen when anything was (2026-11-27), or just closes.
enum FriendSetupDone: Equatable {
    case save, dismiss
    static func action(edited: Bool) -> FriendSetupDone { edited ? .save : .dismiss }
}

/// Friends' words that depend on state, in one place (tested in UILogicTests).
enum FriendCopy {
    /// A question you asked a friend, on their page: "waiting" is their side checking with its owner, or busy.
    static func state(_ s: FriendConversation.State, friend: String) -> String {
        switch s {
        case .open: "Asking…"
        case .waiting: "Waiting for \(friend)"
        case .done: "Done"
        }
    }

    /// "Waiting: invite for Marco · expires in 20 h".
    static func openInvite(label: String, expiresAt: Date, now: Date = Date()) -> String {
        let hours = max(1, Int((expiresAt.timeIntervalSince(now) / 3600).rounded(.up)))
        return "Waiting: invite for \(label) · expires in \(hours) h"
    }

    /// What each calendar level lets their assistant see (it reads event titles and places at Details).
    static func calendarFooter(_ c: FriendSharing.Calendar) -> String {
        switch c {
        case .off: "Calendar off: their assistant can't see when you're free."
        case .freeBusy: "Free or busy: only the times you're busy, no titles or places."
        case .details: "Details: each event's title, time and place."
        }
    }

    /// The confirmation when a friend's invite is opened. With several assistants on this device it names the one
    /// chosen; `askName`: the field above it asks your name (the invite sheet's words, 2026-11-26).
    static func acceptMessage(assistant: String?, severalAssistants: Bool, askName: Bool = false) -> String {
        let name = askName ? "Your name, as your friend sees it. " : ""
        guard severalAssistants, let assistant, !assistant.isEmpty else {
            return name + "You become friends as soon as their assistant is reached. Nothing is shared until you choose what."
        }
        return name + "\(assistant) becomes their friend. Nothing is shared until you choose what."
    }
}

/// A friend card's words (friends.md "Cards"): an answer is sent, a suggestion is put in your chat, "always share"
/// widens a friend's sharing. "Okay to go ahead?" and "Allow once" don't say any of that, and "Allow once" on an
/// "always share" card says the opposite (2026-11-27).
enum FriendCard {
    static func title(tool: String) -> String? {
        switch tool {
        case "friend_send_answer": "Send this answer?"
        case "friend_propose": "A suggestion from a friend"
        case "friend_share_always": "Always share this?"
        default: nil
        }
    }

    static func approve(tool: String) -> String? {
        switch tool {
        case "friend_send_answer": "Send"
        case "friend_propose": "Add to my chat"
        case "friend_share_always": "Always share"
        default: nil
        }
    }

    static func reject(tool: String) -> String? {
        switch tool {
        case "friend_send_answer": "Don't send"
        case "friend_propose": "Dismiss"
        case "friend_share_always": "Not now"
        default: nil
        }
    }

    /// Send sends exactly the field's text: an empty one would send "couldn't get an answer" under a Send button.
    static func canSend(_ text: String) -> Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}

/// The sharing being edited, with the defaults filled in.
struct SharingDraft: Equatable {
    var mode: FriendSharing.Mode = .onRequest
    var calendar: FriendSharing.Calendar = .off
    var wikiPages: [String] = []
    var spaces: [String] = []
    var library: [String] = []
    var note = ""
    var rules = ""

    init() {}

    init(_ s: FriendSharing) {
        mode = s.mode ?? .onRequest
        calendar = s.calendar ?? .off
        wikiPages = s.wikiPages ?? []
        spaces = s.spaces ?? []
        library = s.library ?? []
        note = s.note ?? ""
        rules = s.rules ?? ""
    }

    /// As sent: defaults and empties left out.
    var sharing: FriendSharing {
        FriendSharing(mode: mode, calendar: calendar, wikiPages: wikiPages, spaces: spaces, library: library, note: note, rules: rules).normalized
    }
}

/// One side chat, read-only: what you asked, the exchange, and what was posted back to your chat.
struct FriendConversationView: View {
    let session: Session
    let friend: Friend
    let conversation: FriendConversation

    var body: some View {
        let current = session.friendConversations[friend.id]?.first { $0.id == conversation.id } ?? conversation
        let messages = session.conversationMessages[conversation.id] ?? []
        Form {
            if let request = current.request {
                Section("You asked") { Text(request).textSelection(.enabled) }
            }
            Section("With \(friend.name)'s assistant") {
                if messages.isEmpty { Text("Nothing sent yet.").foregroundStyle(.secondary) }
                ForEach(messages) { m in
                    FriendMessageRow(message: m, theirs: friend.name, yours: session.info?.assistantName ?? "Your assistant")
                }
            }
            if let result = current.result {
                Section("Posted to your chat") { Text(result).textSelection(.enabled) }
            }
        }
        .formStyle(.grouped)
        .scrollContentBackground(.hidden)
        .background(MuseTheme.canvas)
        .navigationTitle("Asking \(friend.name)")
        .task(id: "\(session.isConnected)\(current.updatedAt)") {
            guard session.isConnected else { return }
            try? await session.loadConversationMessages(friend.id, conversation.id)
        }
    }
}

/// Asking a friend from a Feed suggestion or the friend's page: the whole outgoing message, editable, sent
/// only when you tap Ask (friends.md: check-ins only suggest).
struct AskFriendSheet: View {
    let session: Session
    let friendId: String
    @State var message: String
    @Environment(\.dismiss) private var dismiss
    @State private var error: String?
    @State private var busy = false

    init(session: Session, friendId: String, message: String) {
        self.session = session
        self.friendId = friendId
        _message = State(initialValue: message)
    }

    private var friend: Friend? { session.friends.first { $0.id == friendId && $0.status == .friends } }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let friend {
                Text("Ask \(friend.name)'s assistant").font(MuseTheme.headline)
                TextField("What to find out", text: $message, axis: .vertical)
                    .lineLimit(3...8)
                    .textFieldStyle(MuseFieldStyle())
                Text("Their assistant sees this message and only what you share with \(friend.name). The answer comes to your main chat, with a notification.")
                    .font(.caption).foregroundStyle(.secondary)
            } else {
                Text("That friend isn't on your list anymore.").font(.callout).foregroundStyle(.secondary)
            }
            if let error { Text(error).font(.callout).foregroundStyle(MuseTheme.danger) }
            HStack {
                Button("Cancel") { dismiss() }.buttonStyle(MuseSecondaryButtonStyle())
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button("Ask", action: go)
                    .buttonStyle(MusePrimaryButtonStyle())
                    .keyboardShortcut(.defaultAction)
                    .disabled(friend == nil || message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy || !session.isConnected)
            }
        }
        .padding(24)
        .friendSheetFrame()
        .background(MuseTheme.canvas)
        .museAppearance()
        .presentationDetents([.medium])
    }

    private func go() {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await session.askFriend(friendId, message.trimmingCharacters(in: .whitespacesAndNewlines))
                dismiss()
            } catch { self.error = error.localizedDescription }
        }
    }
}

/// A Feed "ask a friend" link, for `.sheet(item:)`.
struct AskSheetItem: Identifiable {
    let link: FriendAskLink
    var id: String { link.friendId + "\u{0}" + link.message }
}

/// Right after becoming friends: the one-screen setup of what to share with them (nothing is shared until
/// you choose; sharing more is announced on every device).
struct FriendSetupSheet: View {
    let session: Session
    let friend: Friend
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        // Its Done (in FriendDetailView) saves what was chosen, then closes.
        NavigationStack {
            FriendDetailView(session: session, friendId: friend.id, setup: true)
        }
        #if os(macOS)
        .frame(minWidth: 460, minHeight: 560)
        #endif
        .museAppearance()
    }
}

extension View {
    /// A Friends sheet's size: a fixed-width panel on the Mac; on the iPhone the phone's width, scrolling when the
    /// keyboard or a large text size makes it taller than the screen (a minimum width wider than the phone made
    /// these sheets overflow and look zoomed in, 2026-11-26).
    @ViewBuilder func friendSheetFrame() -> some View {
        #if os(macOS)
        frame(minWidth: 380, maxWidth: 520)
        #else
        ScrollView { frame(maxWidth: .infinity) }.scrollBounceBehavior(.basedOnSize)
        #endif
    }
}
