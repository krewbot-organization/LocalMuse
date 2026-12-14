import LocalMuseCore
import SwiftUI

// "Run on this Mac" (a model on the Mac running KrewBot) and "Your model server": the first run's card, Settings →
// Model's list, and the chat's card while the model downloads or loads. The same on the Mac and the iPhone.

extension LocalModelInfo {
    /// Offered on this assistant: never hosted (no GPU there; the server refuses it too), nor by a server from before
    /// it. "Run on this Mac" needs a Mac: not on a container.
    static func offers(_ provider: ModelProvider, in info: ServerInfo?) -> Bool {
        guard let info, let local = info.localModel, info.hosted != true else { return false }
        // A Mac that can't run it (Intel, under the list's smallest tier) shows it greyed with the reason; a build without the
        // runtime (no reason given) doesn't show it.
        return provider != .macLocal || (!info.headless && (local.available || local.reason != nil))
    }

    /// The first-run card's words: web search, browsing and apps still reach the internet.
    static let privacyNote = "Private and free: the model runs on this Mac."

    /// The first run's line: what it costs to start, or why this Mac can't.
    var pitch: String {
        guard available else { return reason ?? "This Mac can't run a model." }
        guard let m = model(nil), !m.downloaded else { return "Private and free. Runs on this Mac." }
        return "Private and free. Needs a \(Self.size(m.sizeBytes)) download."
    }

    /// The models listed: the ones that fit this Mac at some context length. One too big at any shows only while
    /// downloaded (so it can be deleted) or in use (a new model list can make it too big).
    func listed(current: String?) -> [Model] {
        models.filter { ($0.fitsShortest ?? $0.fits) || $0.downloaded || $0.id == current }
    }

    /// Why a listed model can't be picked: it needs the shorter context, or it's too big for this Mac at any.
    func whyNot(_ m: Model) -> String {
        guard m.fitsShortest == true, let shortest = contextChoices(onThisMac: true).min(by: { $0.tokens < $1.tokens })
        else { return "Too big for this Mac's memory" }
        return "Needs the \(shortest.label) context"
    }

    /// The caution for a Mac with little memory for a model, shown only where it can run one.
    var cautionNote: String? { available ? memoryNote : nil }

    /// "12.1 GB": one decimal, like the download line (the file formatter says "12.11 GB").
    static func size(_ bytes: Int64) -> String { String(format: "%.1f GB", Double(bytes) / 1e9) }
}

/// The tested models that fit this Mac (`listed`), the one in use ticked; one that doesn't fit the context chosen is
/// greyed with why, a bigger one than advised is warned about. `delete`: downloaded ones not in use can be deleted
/// (Settings).
struct LocalModelList: View {
    let info: LocalModelInfo
    /// The model chosen; nil or empty: the recommended one.
    let selected: String?
    let pick: (String) -> Void
    var delete: ((LocalModelInfo.Model) -> Void)?

    var body: some View {
        let current = info.model(selected)?.id
        ForEach(info.listed(current: current)) { m in
            HStack(alignment: .top, spacing: 10) {
                Button { if m.id != current { pick(m.id) } } label: {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: m.id == current ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(m.id == current ? MuseTheme.accent : Color.secondary)
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(m.name).font(.body.weight(.medium))
                                if m.id == info.recommended {
                                    Text("Recommended").font(.caption2.weight(.semibold))
                                        .padding(.horizontal, 6).padding(.vertical, 2)
                                        .background(MuseTheme.wash, in: Capsule())
                                }
                            }
                            Text(LocalModelInfo.size(m.sizeBytes) + (m.downloaded ? " · Downloaded" : ""))
                                .font(.caption).foregroundStyle(.secondary)
                            if !m.fits {
                                Text(info.whyNot(m)).font(.caption).foregroundStyle(.secondary)
                            } else if !m.advised {
                                Label("Bigger than advised for this Mac: replies may be slow, and other apps may slow down.",
                                      systemImage: "exclamationmark.triangle.fill")
                                    .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                            }
                            if let note = m.note, m.advised {
                                Text(note).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!m.fits || !info.available)
                if let delete, m.downloaded, m.id != current {
                    Button("Delete", role: .destructive) { delete(m) }
                        .buttonStyle(.borderless).font(.callout)
                        .accessibilityLabel("Delete \(m.name)")
                }
            }
            .opacity(m.fits && info.available ? 1 : 0.5)
            .accessibilityElement(children: .contain)
            .accessibilityAddTraits(m.id == current ? .isSelected : [])
            .accessibilityIdentifier("localModel.\(m.id)")
        }
    }
}

/// The download or the loading.
struct LocalModelProgress: View {
    let info: LocalModelInfo

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let d = info.download {
                Text(info.downloadLine ?? "").font(.callout).fixedSize(horizontal: false, vertical: true)
                ProgressView(value: Double(d.received), total: Double(max(d.total, d.received, 1)))
                    .tint(MuseTheme.accent)
            } else if info.state == "loading" {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading the model…").font(.callout)
                }
            }
        }
    }
}

/// A caution under Run on this Mac (a Mac with little memory for a model): small, orange, like the list's "Bigger
/// than advised" line, and wrapping in a narrow card.
struct LocalModelCaution: View {
    let text: String

    var body: some View {
        // The sign beside the first line, however many lines the text wraps to in a narrow card.
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            Image(systemName: "exclamationmark.triangle.fill").accessibilityHidden(true)
            Text(text).fixedSize(horizontal: false, vertical: true)
        }
        .font(.caption).foregroundStyle(.orange)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("localModel.memoryNote")
    }
}

/// The chat's card while the model on the Mac downloads or loads: messages sent meanwhile wait for it.
struct LocalModelCard: View {
    let info: LocalModelInfo

    var body: some View {
        MuseChatCard(title: "Getting the model ready",
                     symbol: info.download != nil ? "arrow.down.circle" : "cpu") {
            LocalModelProgress(info: info)
            Text("Messages you send now wait, and are answered once it's ready.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityIdentifier("chat.localModel")
    }
}

/// Your model server's address and key. Connect only tests them and lists the models; the sheet's Save keeps
/// them. In Settings, with the server in use, the button saves them once they work.
struct ModelServerFields: View {
    let session: Session
    @Binding var url: String
    @Binding var key: String
    /// Settings: the button saves them once they work.
    var saves = false
    /// The address whose models were listed, and those models (nil: none listed).
    var listed: ((String?, [CatalogModel]) -> Void)? = nil
    @State private var saving = false
    @State private var error: String?

    private var server: LocalModelInfo.Server? { session.info?.localModel?.server }
    private var changed: Bool { url.trimmingCharacters(in: .whitespaces) != (server?.url ?? "") || !key.isEmpty }

    var body: some View {
        museTextField("Address, e.g. http://ollama:11434", text: $url)
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            .keyboardType(.URL)
            #endif
            .accessibilityIdentifier("modelServer.url")
            .task(id: server?.url) {
                guard let listed else { return }
                guard let url = server?.url else { return listed(nil, []) }
                let models = await session.listModels(.modelServer)
                listed(models.isEmpty ? nil : url, models)
            }
        museSecureField(server?.hasKey == true ? "Key saved (paste to replace)" : "Key (optional)", text: $key)
        HStack(spacing: 10) {
            Button(saves ? "Save" : "Connect") { connect() }
                .buttonStyle(MuseSecondaryButtonStyle())
                .disabled(saving || !changed || url.trimmingCharacters(in: .whitespaces).isEmpty || !session.isConnected)
                .accessibilityIdentifier("modelServer.connect")
            if let server, !changed {
                Label("Saved: \(server.url)", systemImage: "checkmark.circle.fill").font(.caption).foregroundStyle(.secondary)
            }
        }
        // Only the server's own: localModel.error is the model on this Mac's.
        if let problem = error {
            Text(problem).font(.caption).foregroundStyle(MuseTheme.danger)
        }
        Text("An OpenAI-compatible server you run, like Ollama or llama.cpp. Plain http only for addresses on your own network; https for any other.")
            .font(.caption).foregroundStyle(.secondary)
    }

    private func connect() {
        saving = true
        error = nil
        Task {
            defer { saving = false }
            do {
                let address = url.trimmingCharacters(in: .whitespaces), typed = key.filter { !$0.isWhitespace }
                // The saved key goes only to the saved address: a new one gets the key typed, if any.
                let models = try await session.listServerModels(url: address, key: typed.isEmpty ? nil : typed)
                guard !models.isEmpty else {
                    listed?(nil, [])
                    return error = "No models found there. Check the address and the key."
                }
                listed?(address, models)
                if saves {
                    try await ModelChoice(provider: .modelServer, serverURL: url, serverKey: key).saveServer(to: session)
                    key = ""
                }
            } catch { self.error = error.localizedDescription }
        }
    }
}

/// Settings → Model with your model server in use: its address and key, changed apart from the model.
struct ModelServerSection: View {
    let session: Session
    @State private var url = ""
    @State private var key = ""

    var body: some View {
        Section("Your model server") {
            ModelServerFields(session: session, url: $url, key: $key, saves: true)
        }
        .task(id: session.info?.localModel?.server?.url) { url = session.info?.localModel?.server?.url ?? "" }
    }
}
