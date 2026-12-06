import LocalMuseCore
import SwiftUI

// MARK: - The secrets vault (design §15)

/// Settings → Vault: name, kind, site and last use for each entry. Values are never shown after saving.
struct VaultCard: View {
    let session: Session
    @State private var entries: [VaultEntry] = []
    @State private var adding = false
    @State private var confirmRemove: VaultEntry?
    @State private var error: String?

    var body: some View {
        Group { rows }
            .task(id: "\(session.isConnected)-\(session.vaultRevision)") {
                guard session.isConnected else { return }
                if let list = try? await session.vault() { entries = list }
            }
            .sheet(isPresented: $adding) {
                VaultEntryForm(session: session, request: nil, messageId: nil) { entries = $0 }
            }
            .confirmationDialog("Remove \(confirmRemove?.name ?? "")?", isPresented: .init(get: { confirmRemove != nil }, set: { if !$0 { confirmRemove = nil } }), titleVisibility: .visible) {
                Button("Remove", role: .destructive) {
                    guard let e = confirmRemove else { return }
                    Task {
                        do { entries = try await session.removeVault(e.name) } catch { self.error = error.localizedDescription }
                    }
                }
            } message: {
                Text("Commands that use {{vault:\(confirmRemove?.name ?? "")}} will stop working.")
            }
    }

    @ViewBuilder private var rows: some View {
        if entries.isEmpty { Text("Nothing saved yet.").foregroundStyle(.secondary) }
        ForEach(entries) { e in
            HStack {
                Image(systemName: e.kind == .login ? "person.badge.key" : "key")
                    .foregroundStyle(.secondary)
                VStack(alignment: .leading) {
                    Text(e.name)
                    Text(detail(e)).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if !session.isGuestHere {
                    Button(role: .destructive) { confirmRemove = e } label: { Image(systemName: "trash").museIconTarget() }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("Remove \(e.name)")
                }
            }
        }
        // The vault is the owner's on a shared assistant (security review 2026-12-06).
        if session.isGuestHere {
            Text("This assistant is shared with you: only its owner changes the vault.").font(.caption).foregroundStyle(.secondary)
        } else {
            Button("Add to the vault…", systemImage: "plus") { adding = true }
                .buttonStyle(MuseSecondaryButtonStyle())
                .disabled(!session.isConnected)
        }
        if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
    }

    private func detail(_ e: VaultEntry) -> String {
        var parts = [e.kind == .login ? "Login" : "Secret"]
        if let site = e.site { parts.append(site) }
        if let used = e.lastUsedAt {
            parts.append("used " + Date(timeIntervalSince1970: TimeInterval(used) / 1000).formatted(.relative(presentation: .named)))
        } else {
            parts.append("never used")
        }
        return parts.joined(separator: " · ")
    }
}

/// The agent's request in a chat ("Add openai-key to the vault"): the user types the value here and the
/// agent never sees it.
struct VaultRequestCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    @State private var open = false

    var body: some View {
        if let req = card.vault {
            MuseChatCard(title: "Add **\(req.name)** to the vault", symbol: req.kind == .login ? "person.badge.key.fill" : "key.fill", done: card.done == true,
                         receipt: "Saved **\(req.name)** to the vault") {
                if let reason = req.reason { Text(reason).foregroundStyle(.secondary) }
                if card.done == true {
                    Label("Saved", systemImage: "checkmark.circle").foregroundStyle(MuseTheme.sage)
                } else if session.isGuestHere {
                    Text("This assistant is shared with you: only its owner can add this to the vault.").foregroundStyle(.secondary)
                } else {
                    Button(req.kind == .login ? "Enter login…" : "Enter secret…") { open = true }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .disabled(!session.isConnected)
                }
                Label("I'll never see what you type.", systemImage: "eye.slash").font(.caption).foregroundStyle(.secondary)
            }
            .sheet(isPresented: $open) {
                VaultEntryForm(session: session, request: req, messageId: messageId) { _ in }
            }
        }
    }
}

/// Adding (or replacing) an entry, from Settings or from a request card.
struct VaultEntryForm: View {
    let session: Session
    let request: VaultRequest?
    let messageId: String?
    let saved: ([VaultEntry]) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var kind: VaultKind = .secret
    @State private var site = ""
    @State private var value = ""
    @State private var username = ""
    @State private var password = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        MuseSheet(symbol: kind == .login ? "person.badge.key.fill" : "key.fill",
                  title: request.map { "Add \($0.name)" } ?? (kind == .login ? "Add a login" : "Add a secret"),
                  note: "The assistant never sees what you type here.", noteSymbol: "eye.slash",
                  actionTitle: "Save", canAct: canSave && session.isConnected, busy: busy, error: error, minHeight: 460,
                  action: save) {
            if request == nil {
                Picker("Kind", selection: $kind) {
                    Text("Secret").tag(VaultKind.secret)
                    Text("Login").tag(VaultKind.login)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(maxWidth: 260)
            }
            VStack(alignment: .leading, spacing: 10) {
                field("Name, e.g. shop-example", text: $name)
                field("Site or service (optional)", text: $site)
                MuseFootnote(text: "Commands use it as `{{vault:\(name.isEmpty ? "name" : name.lowercased())\(kind == .login ? ".password" : "")}}`.")
                Divider().padding(.vertical, 4)
                if kind == .secret {
                    SecureField("Value", text: $value).textContentType(.password)
                } else {
                    field("Username", text: $username).textContentType(.username)
                    SecureField("Password", text: $password).textContentType(.password)
                }
                MuseFootnote(text: session.vaultStorageNote)
            }
            .museCard()
        }
        .onAppear {
            if let r = request {
                name = r.name
                kind = r.kind
                site = r.site ?? ""
            }
        }
    }

    private func field(_ title: String, text: Binding<String>) -> some View {
        TextField(title, text: text)
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            #endif
    }

    private var canSave: Bool {
        !name.trimmingCharacters(in: .whitespaces).isEmpty && (kind == .secret ? !value.isEmpty : !password.isEmpty)
    }

    private func save() {
        busy = true
        error = nil
        let p = VaultSave(
            name: name.trimmingCharacters(in: .whitespaces),
            kind: kind,
            site: site.isEmpty ? nil : site,
            value: kind == .secret ? value : nil,
            username: kind == .login ? username : nil,
            password: kind == .login ? password : nil,
            messageId: messageId
        )
        Task {
            defer { busy = false }
            do {
                saved(try await session.saveVault(p))
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}
