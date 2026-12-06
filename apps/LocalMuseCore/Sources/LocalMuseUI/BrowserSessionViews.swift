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
                if let frame = session.browserFrames[browserId], let image = platformImage(frame) {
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
    @Environment(\.museNavigate) private var navigate
    @State private var open = false

    /// The site, without "www." ("" for a page with no host, a data: or about: one).
    private var domain: String {
        guard let host = URL(string: browser.url)?.host(), !host.isEmpty else { return "" }
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }

    /// Whose it is, the page's title and the site, those there are: "Yours now · Wikipedia · wikipedia.org".
    private var status: String {
        let title = browser.title.trimmingCharacters(in: .whitespaces)
        let parts = [browser.takenOver ? "Yours now" : "", title, title == domain ? "" : domain]
        let line = parts.filter { !$0.isEmpty }.joined(separator: " · ")
        return line.isEmpty ? "Open" : line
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
                    Text(status).font(.callout).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            .accessibilityElement(children: .combine)
            Button(action: openIt) {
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
            .buttonStyle(.plain)
            .accessibilityLabel("Open browser, \(status)")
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
        if let navigate { navigate(.browser(browser.id)) } else { open = true }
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
