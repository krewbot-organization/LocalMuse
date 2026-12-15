import LocalMuseCore
import SwiftUI

// The assistant's browsers as Muse shows them (owner, 2026-12-03): a live card in the chat that opened one, and the
// panel's Browser tab with every one open. Both open the live view (BrowserView), where the user can take over.

/// The live picture of one of the assistant's browsers, watched while it shows. The session counts the watches, so
/// the chat's card and the panel's at once are one watch on the server.
struct BrowserThumbnail: View {
    let session: Session
    let browserId: String

    var body: some View {
        Color.clear
            .aspectRatio(16 / 10, contentMode: .fit)
            .overlay(alignment: .top) {
                // The preview: decoded off the main thread, at most four times a second (BrowserFrameSlot).
                if let frame = session.frameSlot(browserId).preview, let image = platformImage(frame) {
                    image.resizable().scaledToFill().opacity(frame.live ? 1 : 0.5)
                } else if !session.pausedBrowsers.contains(browserId) {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .overlay { if session.pausedBrowsers.contains(browserId) { BrowserPausedLabel() } }
            .background(MuseTheme.wash)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(MuseTheme.line))
            .task(id: "\(browserId)-\(session.isConnected)") {
                guard session.isConnected else { return }
                do { try await session.watchBrowser(browserId) } catch { return }
                while !Task.isCancelled { try? await Task.sleep(for: .seconds(3600)) }
                await session.unwatchBrowser(browserId)
            }
    }
}

/// A paused live view's words, over its last picture: a tap resumes it (design §14).
struct BrowserPausedLabel: View {
    var body: some View {
        Label("Paused, tap to resume", systemImage: "play.fill")
            .font(.callout.weight(.medium))
            .padding(.horizontal, 14).padding(.vertical, 8)
            .background(.regularMaterial, in: Capsule())
            .accessibilityLabel("Live view paused. Tap to resume")
    }
}

/// One browser, as Muse's card: "Browser", what it's on, its live picture, and Open browser over the picture.
struct BrowserSessionCard: View {
    let session: Session
    let browser: BrowserInfo
    /// In a reply: what the assistant is doing in it now ("Entering Stockholm as the destination"), or nil.
    var activity: String? = nil
    /// In a reply that's finished: "Done · " before what it's on (Muse's "Completed").
    var finished = false
    @Environment(\.museNavigate) private var navigate
    @State private var open = false

    /// The site, without "www." ("" for a page with no host, a data: or about: one).
    private var domain: String { BrowserOpenings.domain(browser.url) }

    /// Whose it is, the page's title and the site, those there are: "Yours now · Wikipedia · wikipedia.org".
    private var status: String {
        let title = browser.title.trimmingCharacters(in: .whitespaces)
        let parts = [browser.takenOver ? "Yours now" : "", title, title == domain ? "" : domain]
        let line = parts.filter { !$0.isEmpty }.joined(separator: " · ")
        return line.isEmpty ? "Open" : line
    }

    /// The card's line: what it's doing while the reply works, "Done · …" after, else what it's on.
    private var subtitle: String {
        if let activity, !browser.takenOver { return activity }
        if !browser.takenOver && !ChatView.hasPage(browser.url) { return "Preparing browser…" }
        return finished && !browser.takenOver ? "Done · \(status)" : status
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                Image(systemName: browser.takenOver ? "hand.raised" : "globe")
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(MuseTheme.sage)
                    .frame(width: 36, height: 36)
                    .background(MuseTheme.sage.opacity(0.14), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                VStack(alignment: .leading, spacing: 1) {
                    Text("Browser").font(.headline)
                    Text(subtitle).font(.callout).foregroundStyle(.secondary).lineLimit(1)
                        .contentTransition(.opacity)
                        .animation(.easeInOut(duration: 0.2), value: subtitle)
                }
            }
            .accessibilityElement(children: .combine)
            Button(action: openIt) {
                if !browser.takenOver && !ChatView.hasPage(browser.url) {
                    Label("Open browser", systemImage: "arrow.up.left.and.arrow.down.right")
                        .font(.callout.weight(.medium))
                } else {
                    BrowserThumbnail(session: session, browserId: browser.id)
                        .overlay(alignment: .bottomTrailing) {
                            Label("Open browser", systemImage: "arrow.up.left.and.arrow.down.right")
                                .font(.callout.weight(.medium))
                                .padding(.horizontal, 12).padding(.vertical, 7)
                                .background(.regularMaterial, in: Capsule())
                                .padding(10)
                        }
                        .contentShape(Rectangle())
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Open browser, \(subtitle)")
            .accessibilityIdentifier("browser.open")
        }
        .padding(12)
        .background(MuseTheme.agentBubble, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .sheet(isPresented: $open) {
            // Where there's no navigation (Quick Ask): the live view in a sheet.
            #if os(macOS)
            VStack(spacing: 0) {
                BrowserView(session: session, browserId: browser.id)
                Divider()
                HStack {
                    Spacer()
                    Button("Done") { open = false }.buttonStyle(MuseSecondaryButtonStyle())
                }
                .padding(12)
            }
            .museAppearance()
            .frame(minWidth: 700, minHeight: 520)
            #else
            NavigationStack {
                BrowserView(session: session, browserId: browser.id)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { open = false } } }
            }
            #endif
        }
    }

    private func openIt() {
        // "Paused, tap to resume": the tap that opens it resumes it too.
        if session.pausedBrowsers.contains(browser.id) { Task { try? await session.resumeBrowser(browser.id) } }
        #if os(macOS)
        // Beside the chat, with the chat's other browsers as tabs (Muse's, owner 2026-12-08).
        ItemPanelState.shared.show(.browser(chatId: browser.chatId, id: browser.id))
        #else
        if let navigate { navigate(.browser(browser.id)) } else { open = true }
        #endif
    }
}

/// A worker's browser once it closed, as Muse's "Completed" card: the task, and the page's last picture, which
/// Open preview shows large (2026-12-13).
struct FinishedBrowserCard: View {
    let finished: FinishedBrowser
    let task: String
    @State private var previewing = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                Image(systemName: "checkmark")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(MuseTheme.sage)
                    .frame(width: 36, height: 36)
                    .background(MuseTheme.sage.opacity(0.14), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                VStack(alignment: .leading, spacing: 1) {
                    Text("Browser").font(.headline)
                    Text("Completed · \(task)").font(.callout).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            .accessibilityElement(children: .combine)
            if let frame = finished.frame, let image = platformImage(frame) {
                Button { previewing = true } label: {
                    Color.clear.aspectRatio(16 / 10, contentMode: .fit)
                        .overlay(alignment: .top) { image.resizable().scaledToFill() }
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(MuseTheme.line))
                        .overlay(alignment: .bottomTrailing) {
                            Label("Open preview", systemImage: "arrow.up.left.and.arrow.down.right")
                                .font(.callout.weight(.medium))
                                .padding(.horizontal, 12).padding(.vertical, 7)
                                .background(.regularMaterial, in: Capsule())
                                .padding(10)
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open preview of the last page")
                .accessibilityIdentifier("browser.preview")
                .sheet(isPresented: $previewing) {
                    VStack(spacing: 0) {
                        ScrollView { image.resizable().scaledToFit() }
                        Divider()
                        HStack {
                            Text(BrowserOpenings.domain(finished.info.url)).font(.callout).foregroundStyle(.secondary)
                            Spacer()
                            Button("Done") { previewing = false }.buttonStyle(MuseSecondaryButtonStyle())
                        }
                        .padding(12)
                    }
                    .museAppearance()
                    #if os(macOS)
                    .frame(minWidth: 700, minHeight: 520)
                    #endif
                }
            }
        }
        .padding(12)
        .background(MuseTheme.agentBubble, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    }
}

/// The panel's Browser tab: every browser the assistant has open, newest first, each live.
struct PanelBrowsers: View {
    let session: Session

    var body: some View {
        if session.browsers.isEmpty {
            ContentUnavailableView("Browser", systemImage: "display",
                                   description: Text("Nothing open. When \(session.info?.assistantName ?? session.credentials.name) uses a browser, you can watch it here."))
        } else {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    let n = session.browsers.count
                    Text(n == 1 ? "1 browser session" : "\(n) browser sessions").font(.headline)
                    ForEach(session.browsers.sorted { $0.lastUsedAt > $1.lastUsedAt }) { browser in
                        BrowserSessionCard(session: session, browser: browser)
                    }
                }
                .padding(.horizontal, 16).padding(.bottom, 16)
            }
        }
    }
}

/// What the chat says about its browsers: which reply opened each one (its `browser_open` said "Opened browser
/// <id>", server/src/mcp/tools/browser.ts), the user's words that led to it, and a page's site.
enum BrowserOpenings {
    /// The browsers a reply opened or acted in, in the order it first did.
    static func ids(in message: Message) -> [String] {
        guard message.author == .agent else { return [] }
        var seen = Set<String>()
        return message.parts.compactMap { if case .tool(let t) = $0 { ChatView.usedBrowser(t) } else { nil } }
            .filter { seen.insert($0).inserted }
    }

    /// For each of `ids`, the latest reply among `messages` that opened or used it (ids are reused once a page closes).
    static func openers(_ ids: Set<String>, in messages: [Message]) -> [String: String] {
        var opener: [String: String] = [:]
        for message in messages.reversed() where message.author == .agent {
            for id in Self.ids(in: message) where ids.contains(id) && opener[id] == nil { opener[id] = message.id }
            if opener.count == ids.count { break }
        }
        return opener
    }

    /// What the user asked that led to `browserId`: their last message before the reply that opened it, on one
    /// line (nil when that reply isn't among `messages`).
    static func request(for browserId: String, in messages: [Message]) -> String? {
        guard let opener = openers([browserId], in: messages)[browserId],
              let at = messages.firstIndex(where: { $0.id == opener }) else { return nil }
        guard let ask = messages[..<at].last(where: { $0.author == .user }) else { return nil }
        let text = ask.parts.compactMap { if case .text(let t) = $0 { t.text } else { nil } }.joined(separator: " ")
        let line = text.split(whereSeparator: \.isNewline).joined(separator: " ").trimmingCharacters(in: .whitespaces)
        return line.isEmpty ? nil : line
    }

    /// The site, without "www." ("" for a page with no host, a data: or about: one).
    static func domain(_ url: String) -> String {
        guard let host = URL(string: url)?.host(), !host.isEmpty else { return "" }
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }
}
