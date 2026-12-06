import LocalMuseCore
import SwiftUI

// "Run on this Mac" (a model on the Mac running KrewBot) and "Your model server": the first run's card, Settings →
// Model's list, and the chat's card while the model downloads or loads. The same on the Mac and the iPhone.

extension LocalModelInfo {
    /// Offered on this assistant: never hosted (no GPU there; the server refuses it too), nor by a server from before
    /// it. "Run on this Mac" needs a Mac: not on a container.
    static func offers(_ provider: ModelProvider, in info: ServerInfo?) -> Bool {
        guard let info, info.localModel != nil, info.hosted != true else { return false }
        return provider != .macLocal || !info.headless
    }

    /// The first-run card's words: web search, browsing and apps still reach the internet.
    static let privacyNote = "Private and free: the model runs on this Mac."

    /// The first run's line: what it costs to start, or why this Mac can't.
    var pitch: String {
        guard available else { return reason ?? "This Mac can't run a model." }
        guard let m = model(nil), !m.downloaded else { return "Private and free. Runs on this Mac." }
        return "Private and free. Needs a \(Self.size(m.sizeBytes)) download."
    }

    /// "12.1 GB": one decimal, like the download line (the file formatter says "12.11 GB").
    static func size(_ bytes: Int64) -> String { String(format: "%.1f GB", Double(bytes) / 1e9) }
}

/// The tested models, the one in use ticked. One too big for the Mac's memory can't be picked; a bigger one than
/// advised is warned about. `delete`: downloaded ones not in use can be deleted (Settings).
struct LocalModelList: View {
    let info: LocalModelInfo
    /// The model chosen; nil or empty: the recommended one.
    let selected: String?
    let pick: (String) -> Void
    var delete: ((LocalModelInfo.Model) -> Void)?

    var body: some View {
        let current = info.model(selected)?.id
        ForEach(info.models) { m in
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
                                Text("Too big for this Mac's memory").font(.caption).foregroundStyle(.secondary)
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

/// The download (with "Download anyway" when it waits on a metered network) or the loading.
struct LocalModelProgress: View {
    let session: Session
    let info: LocalModelInfo
    @State private var resuming = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let d = info.download {
                Text(info.downloadLine ?? "").font(.callout).fixedSize(horizontal: false, vertical: true)
                ProgressView(value: Double(d.received), total: Double(max(d.total, d.received, 1)))
                    .tint(d.paused == nil ? MuseTheme.accent : .orange)
                switch d.paused {
                case "expensive_network":
                    Text("This network is marked as metered or Low Data, so the download waits for another one.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    Button("Download anyway") { resume() }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .disabled(resuming || !session.isConnected)
                        .accessibilityIdentifier("localModel.downloadAnyway")
                case "low_disk":
                    Text("Free up space on the Mac to go on: the model needs \(LocalModelInfo.size(d.total)) and 2 GB to spare.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                default:
                    EmptyView()
                }
            } else if info.state == "loading" {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading the model…").font(.callout)
                }
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
    }

    private func resume() {
        resuming = true
        error = nil
        Task {
            defer { resuming = false }
            do { try await session.resumeLocalModelDownload() } catch { self.error = error.localizedDescription }
        }
    }
}

/// The chat's card while the model on the Mac downloads or loads: messages sent meanwhile wait for it.
struct LocalModelCard: View {
    let session: Session
    let info: LocalModelInfo

    var body: some View {
        MuseChatCard(title: info.download?.paused != nil ? "Download paused" : "Getting the model ready",
                     symbol: info.download != nil ? "arrow.down.circle" : "cpu") {
            LocalModelProgress(session: session, info: info)
            Text("Messages you send now wait, and are answered once it's ready.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityIdentifier("chat.localModel")
    }
}

/// Settings → Model with "Run on this Mac" in use: the models, the download, keep loaded.
struct LocalModelSections: View {
    let session: Session
    @State private var deleting: LocalModelInfo.Model?
    @State private var error: String?

    private var mac: String { session.thisDeviceIsHost ? "this Mac" : "your Mac" }

    var body: some View {
        if let local = session.info?.localModel {
            Section {
                if !local.available {
                    Label(local.reason ?? "This Mac can't run a model.", systemImage: "exclamationmark.triangle.fill").foregroundStyle(.secondary)
                }
                if local.isPreparing { LocalModelProgress(session: session, info: local) }
                if local.state == "error", let e = local.error {
                    Label(e, systemImage: "exclamationmark.triangle.fill").foregroundStyle(MuseTheme.danger)
                }
                LocalModelList(info: local, selected: session.info?.model.model, pick: { id in
                    run { try await session.setModel(.macLocal, token: nil, model: id) }
                }, delete: { deleting = $0 })
                if let error { Text(error).foregroundStyle(MuseTheme.danger) }
            } header: {
                Text("Models on \(mac)")
            } footer: {
                Text("Tested with KrewBot and picked for \(mac)'s memory (\(Int(local.memoryGB)) GB). One model does everything: chats, check-ins, Feed and titles.")
            }
            .confirmationDialog("Delete \(deleting?.name ?? "the model")?", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                                titleVisibility: .visible) {
                Button("Delete", role: .destructive) {
                    if let m = deleting { run { try await session.deleteLocalModel(m.id) } }
                }
            } message: {
                Text("It frees \(deleting.map { LocalModelInfo.size($0.sizeBytes) } ?? "its space") on \(mac). You can download it again here.")
            }
            Section {
                Toggle("Keep the model loaded", isOn: Binding(get: { local.keepLoaded },
                                                              set: { on in run { try await session.setLocalModelKeepLoaded(on) } }))
                    .disabled(!session.isConnected)
                    .accessibilityIdentifier("localModel.keepLoaded")
            } footer: {
                Text("Replies start at once. Off: the model leaves memory after 10 minutes without use, and the next reply waits while it loads again.")
            }
        }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        error = nil
        Task { do { try await work() } catch { self.error = error.localizedDescription } }
    }
}

/// Your model server's address and key. Connect saves them, so its models can be listed.
struct ModelServerFields: View {
    let session: Session
    @Binding var url: String
    @Binding var key: String
    /// The saved server's address once it listed its models (nil: none listed).
    var listed: ((String?) -> Void)? = nil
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
                guard let url = server?.url else { return listed(nil) }
                let models = await session.listModels(.modelServer)
                listed(models.isEmpty ? nil : url)
            }
        museSecureField(server?.hasKey == true ? "Key saved (paste to replace)" : "Key (optional)", text: $key)
        HStack(spacing: 10) {
            Button("Connect") { connect() }
                .buttonStyle(MuseSecondaryButtonStyle())
                .disabled(saving || !changed || url.trimmingCharacters(in: .whitespaces).isEmpty || !session.isConnected)
                .accessibilityIdentifier("modelServer.connect")
            if let server, !changed {
                Label("Saved: \(server.url)", systemImage: "checkmark.circle.fill").font(.caption).foregroundStyle(.secondary)
            }
        }
        if let problem = error ?? (session.info?.localModel?.state == "error" ? session.info?.localModel?.error : nil) {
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
                try await ModelChoice(provider: .modelServer, serverURL: url, serverKey: key).saveServer(to: session)
                key = ""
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
            ModelServerFields(session: session, url: $url, key: $key)
        }
        .task(id: session.info?.localModel?.server?.url) { url = session.info?.localModel?.server?.url ?? "" }
    }
}
