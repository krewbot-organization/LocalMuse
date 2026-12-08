// A Space (design §16, decisions of 2026-11-08): the page the agent built, shown in a web view with no
// network. The app fetches the HTML over its connection; a content policy put first in the page blocks
// every load (scripts and styles only inline, pictures only data:), the web view keeps no data, and every
// navigation is cancelled (links to websites open in the browser). The page keeps state through
// window.krewbot.load() / save(value), which the app passes to the server.
import LocalMuseCore
import SwiftUI
import WebKit

/// The page as the web view gets it: the content policy first, then the page.
enum SpaceDocument {
    static let contentPolicy =
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"

    /// Puts the policy before anything in the page can run (after a leading doctype, so the page keeps
    /// standards mode). Later policies in the page can only add restrictions.
    static func wrap(_ html: String) -> String {
        let meta = "<meta http-equiv=\"Content-Security-Policy\" content=\"\(contentPolicy)\">"
        if let doctype = html.range(of: #"^\s*<!doctype[^>]*>"#, options: [.regularExpression, .caseInsensitive]) {
            return String(html[..<doctype.upperBound]) + meta + String(html[doctype.upperBound...])
        }
        return meta + html
    }

    /// WebRTC off in every frame before any page script runs: the content policy doesn't cover ICE/STUN, so a
    /// page could otherwise send its data out through a peer connection's lookups (audit #47).
    static let noWebRTC = """
        (() => {
          for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCIceCandidate", "RTCSessionDescription", "RTCRtpSender", "RTCRtpReceiver", "RTCRtpTransceiver"]) {
            try { delete window[name]; } catch (e) {}
            try { Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false }); } catch (e) {}
          }
          try { if (navigator.mediaDevices) Object.defineProperty(navigator, "mediaDevices", { value: undefined, writable: false, configurable: false }); } catch (e) {}
        })();
        """

    /// window.krewbot, installed before the page's scripts. `state` is the saved JSON text (or nil).
    static func bridge(state: String?) -> String {
        let initial = state.flatMap { s in (try? JSONSerialization.jsonObject(with: Data(s.utf8), options: .fragmentsAllowed)) != nil ? s : nil } ?? "null"
        return """
        (() => {
          let current = \(initial);
          const post = (v) => window.webkit.messageHandlers.krewbot.postMessage(JSON.stringify(v));
          Object.defineProperty(window, "krewbot", { value: Object.freeze({
            load: () => Promise.resolve(current === null ? null : JSON.parse(JSON.stringify(current))),
            save: (value) => { const text = JSON.stringify(value === undefined ? null : value); current = JSON.parse(text); post(current); return Promise.resolve(); },
          }), writable: false, configurable: false });
        })();
        """
    }

    /// Watches for the user's own clicks on links, in a world the page's scripts can't reach: a link opens only when
    /// the user clicked it (`isTrusted`), never when a script clicks one with the page's data in its address. On the
    /// window, at document start, so it hears the click before any listener of the page can change the link.
    static let tapWatcher = """
    const note = (e) => {
      const a = e.isTrusted ? e.composedPath().find((n) => n instanceof HTMLAnchorElement && n.href) : null;
      if (a) window.webkit.messageHandlers.krewbotTap.postMessage(a.href);
    };
    window.addEventListener("click", note, true);
    window.addEventListener("auxclick", note, true);
    """
}

/// Runs one Space in a WKWebView. Separate from SwiftUI so tests can drive it.
@MainActor
final class SpaceWebController: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    let webView: WKWebView
    /// Called with the JSON text the page saved (debounced).
    var onSave: (String) -> Void = { _ in }
    /// Called for a link to a website the user activated.
    var onOpenLink: (URL) -> Void = { _ in }
    private var pendingSave: Task<Void, Never>?
    /// Where the tap watcher runs, apart from the page.
    let tapWorld = WKContentWorld.world(name: "krewbot-taps")
    /// The link the user last clicked, and when.
    private var tapped: (url: URL, at: ContinuousClock.Instant)?
    private let saveDelay: Duration

    init(saveDelay: Duration = .milliseconds(400)) {
        self.saveDelay = saveDelay
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        #if os(iOS)
        config.allowsInlineMediaPlayback = true
        #endif
        webView = WKWebView(frame: .zero, configuration: config)
        super.init()
        config.userContentController.add(WeakHandler(self), name: "krewbot")
        config.userContentController.add(WeakHandler(self), contentWorld: tapWorld, name: "krewbotTap")
        webView.navigationDelegate = self
        #if os(macOS)
        webView.setValue(false, forKey: "drawsBackground")
        #else
        webView.isOpaque = false
        webView.backgroundColor = .clear
        #endif
    }

    func load(html: String, state: String?) {
        flush()
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        controller.addUserScript(WKUserScript(source: SpaceDocument.noWebRTC, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        controller.addUserScript(WKUserScript(source: SpaceDocument.bridge(state: state), injectionTime: .atDocumentStart, forMainFrameOnly: true))
        controller.addUserScript(WKUserScript(source: SpaceDocument.tapWatcher, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: tapWorld))
        webView.loadHTMLString(SpaceDocument.wrap(html), baseURL: nil)
    }

    /// Saves anything still waiting (when the view goes away).
    func flush() {
        guard let task = pendingSave else { return }
        task.cancel()
        pendingSave = nil
        if let last = lastSaved { onSave(last) }
    }

    private var lastSaved: String?

    nonisolated func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let text = message.body as? String else { return }
        MainActor.assumeIsolated {
            if message.name == "krewbotTap" {
                if let url = URL(string: text) { tapped = (url, .now) }
                return
            }
            lastSaved = text
            pendingSave?.cancel()
            pendingSave = Task { [weak self, saveDelay] in
                try? await Task.sleep(for: saveDelay)
                guard !Task.isCancelled, let self else { return }
                self.pendingSave = nil
                self.onSave(text)
            }
        }
    }

    /// Only the page itself loads; a link the user taps to a website opens in the browser; nothing else.
    nonisolated func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        MainActor.assumeIsolated {
            let url = action.request.url
            if action.navigationType == .other, url?.absoluteString == "about:blank" || url == nil {
                return decisionHandler(.allow)
            }
            decisionHandler(.cancel)
            guard action.navigationType == .linkActivated, let url = AgentLink.url(url) else { return }
            // The watcher's note of the click may arrive just after the navigation: wait for it a moment.
            Task { [weak self] in
                for _ in 0..<5 {
                    guard let self else { return }
                    if let t = self.tapped, t.url == url, ContinuousClock.now - t.at < .seconds(2) {
                        self.tapped = nil
                        return self.onOpenLink(url)
                    }
                    try? await Task.sleep(for: .milliseconds(100))
                }
            }
        }
    }
}

/// WKUserContentController keeps its handlers alive; this breaks the cycle.
private final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: (any WKScriptMessageHandler)?
    init(_ target: any WKScriptMessageHandler) { self.target = target }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) { target?.userContentController(c, didReceive: m) }
}

#if os(macOS)
private struct SpaceWebHost: NSViewRepresentable {
    let controller: SpaceWebController
    func makeNSView(context: Context) -> WKWebView { controller.webView }
    func updateNSView(_ view: WKWebView, context: Context) {}
}
#else
private struct SpaceWebHost: UIViewRepresentable {
    let controller: SpaceWebController
    func makeUIView(context: Context) -> WKWebView { controller.webView }
    func updateUIView(_ view: WKWebView, context: Context) {}
}
#endif

/// A Space's page in its web view: loaded over the connection, saving what the page saves, reloaded when the agent
/// changes it. The Space's screen (SpaceView) and the Mac's item panel (ItemPanel) show it.
struct SpacePageContent: View {
    let session: Session
    let name: String
    @Environment(\.openURL) private var openURL
    @State private var controller = SpaceWebController()
    @State private var loadedPage: Int64?
    @State private var error: String?
    /// The page's last save didn't reach the server.
    @State private var saveError: String?

    private var space: Space? { session.spaces.first { $0.name == name } }

    var body: some View {
        ZStack {
            SpaceWebHost(controller: controller)
            if let error { ContentUnavailableView("Couldn't open this Space", systemImage: "exclamationmark.triangle", description: Text(error)) }
            else if loadedPage == nil { ProgressView() }
        }
        .overlay(alignment: .bottom) {
            if let saveError {
                Text("Couldn't save this page's changes: \(saveError)")
                    .font(.caption).foregroundStyle(MuseTheme.danger)
                    .padding(8).background(.thinMaterial, in: Capsule()).padding(8)
            }
        }
        // Reload when the agent changes the page (not when only its saved state changed).
        .task(id: "\(session.isConnected)-\(space?.pageUpdatedAt ?? 0)") { await load() }
        .onAppear {
            controller.onOpenLink = { openURL($0) }
            controller.onSave = { text in
                let save = session.saveSpaceState(name, state: text)
                Task {
                    do {
                        try await save.value
                        saveError = nil
                    } catch {
                        saveError = error.localizedDescription
                    }
                }
            }
        }
        .onDisappear { controller.flush() }
    }

    private func load() async {
        guard session.isConnected, let pageAt = space?.pageUpdatedAt, pageAt != loadedPage else { return }
        controller.flush()
        do {
            let page = try await session.space(name)
            controller.load(html: page.html, state: page.state)
            loadedPage = page.space.pageUpdatedAt
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// A Space's screen: the page, with Pin and Delete in the toolbar.
struct SpaceView: View {
    let session: Session
    let name: String
    /// Opened from the Library: its X goes back there. The rail's Space is a top-level page (the rail leaves it), and a
    /// dismiss there would close the main window.
    var closable = false
    @Environment(\.dismiss) private var dismiss
    @State private var confirmDelete = false

    private var space: Space? { session.spaces.first { $0.name == name } }

    var body: some View {
        SpacePageContent(session: session, name: name)
        // The page fills the screen, Muse's (both platforms).
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        #if os(macOS)
        // Muse's one bar: the title, then its … and an X (no back arrow) when opened from the Library.
        .navigationBarBackButtonHidden(closable)
        #endif
        .background(MuseTheme.canvas)
        .navigationTitle(space?.title ?? name)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .toolbar {
            if let space {
                #if os(iOS)
                // One … (Muse's): Pin or Unpin, then Delete.
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button(space.pinned ? "Unpin" : "Pin", systemImage: space.pinned ? "pin.slash" : "pin") {
                            Task { try? await session.setSpacePinned(name, pinned: !space.pinned) }
                        }
                        Divider()
                        Button("Delete", systemImage: "trash", role: .destructive) { confirmDelete = true }
                    } label: { Image(systemName: "ellipsis") }
                    .accessibilityLabel("Space options")
                }
                #else
                ToolbarItemGroup(placement: .primaryAction) {
                    Menu {
                        Button(space.pinned ? "Unpin" : "Pin", systemImage: space.pinned ? "pin.slash" : "pin") {
                            Task { try? await session.setSpacePinned(name, pinned: !space.pinned) }
                        }
                        Divider()
                        Button("Delete", systemImage: "trash", role: .destructive) { confirmDelete = true }
                    } label: { Image(systemName: "ellipsis") }
                    .menuIndicator(.hidden)
                    .accessibilityLabel("Space options")
                    .panelTip("Options")
                    if closable {
                        Button("Close", systemImage: "xmark") { dismiss() }
                            .labelStyle(.iconOnly)
                            .keyboardShortcut(.cancelAction)
                            .panelTip("Close")
                    }
                }
                #endif
            }
        }
        .confirmationDialog("Delete \(space?.title ?? name)?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete", role: .destructive) {
                Task {
                    try? await session.deleteSpace(name)
                    if closable { dismiss() }
                }
            }
        } message: { Text("The page and what it saved are deleted from ~/KrewBot/spaces.") }
    }
}
