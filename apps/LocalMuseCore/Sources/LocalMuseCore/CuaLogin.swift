import Foundation

/// A login card for a browser window on this Mac (Computer use): code here fills it, never the model. Only Chrome,
/// Edge and Brave: the tab's address comes from Cua's binding to the browser (the browser's own record of the tab,
/// not the page), and is checked right before filling. Only into that window's password field and the username
/// field just before it. Nothing it reads or types is ever returned.
public struct CuaLogin {
    public typealias Call = @MainActor (_ tool: String, _ arguments: [String: Any]) async throws -> [String: Any]

    public struct Failure: LocalizedError {
        public let errorDescription: String?
        public init(_ text: String) { errorDescription = text }
    }

    let call: Call
    /// Cua's browser bindings belong to an explicit session.
    let session: String

    public init(session: String, call: @escaping Call) {
        self.session = session
        self.call = call
    }

    /// Which browser an app is, by its bundle ID: "chrome", "edge", "brave", "safari" or "other".
    public static func browser(bundleID: String?) -> String {
        switch bundleID ?? "" {
        case "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev", "com.google.Chrome.canary": return "chrome"
        case "com.microsoft.edgemac", "com.microsoft.edgemac.Beta", "com.microsoft.edgemac.Dev": return "edge"
        case "com.brave.Browser", "com.brave.Browser.beta", "com.brave.Browser.nightly": return "brave"
        case "com.apple.Safari", "com.apple.SafariTechnologyPreview": return "safari"
        default: return "other"
        }
    }

    static let cardBrowsers: Set<String> = ["chrome", "edge", "brave"]

    /// A web address's site (lowercased, without "www."), for http and https only.
    public static func site(of url: String) -> String? {
        guard let u = URL(string: url), ["http", "https"].contains(u.scheme?.lowercased() ?? ""), let host = u.host?.lowercased(), !host.isEmpty
        else { return nil }
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }

    /// The card's site or one of its subdomains.
    public static func onSite(_ url: String, _ site: String) -> Bool {
        guard let host = Self.site(of: url), !site.isEmpty else { return false }
        return host == site || host.hasSuffix("." + site)
    }

    /// What the server needs for the card: the browser, its active tab's address, whether a password field shows.
    public func target(pid: Int32, window: Int, bundleID: String?) async throws -> [String: Any] {
        let browser = Self.browser(bundleID: bundleID)
        guard Self.cardBrowsers.contains(browser) else { return ["browser": browser] }
        let url = try await address(pid: pid, window: window)
        let found = try await fields(pid: pid, window: window)
        return ["browser": browser, "url": url, "password": found.password != nil]
    }

    /// Fills the login into the window and submits it.
    public func fill(pid: Int32, window: Int, bundleID: String?, site: String, username: String, password: String) async throws {
        guard Self.cardBrowsers.contains(Self.browser(bundleID: bundleID)) else { throw Failure("That window isn't Chrome, Edge or Brave, so nothing was filled in.") }
        guard !password.isEmpty else { throw Failure("The password is empty.") }
        let found = try await fields(pid: pid, window: window)
        guard let field = found.password else { throw Failure("No password field shows in that window any more, so nothing was filled in.") }
        // Right before filling: the tab is still on the card's site.
        guard Self.onSite(try await address(pid: pid, window: window), site) else {
            throw Failure("The window isn't on \(site) any more, so nothing was filled in.")
        }
        if !username.isEmpty, let user = found.user { try await type(user, username) }
        try await type(field, password)
        try await ok("press_key", ["element_token": field, "key": "return"])
    }

    /// The active tab's address, from Cua's binding to the browser window.
    func address(pid: Int32, window: Int) async throws -> String {
        let r = try await ok("get_browser_state", ["pid": Int(pid), "window_id": window, "session": session])
        let tabs = (r["structuredContent"] as? [String: Any])?["tabs"] as? [[String: Any]] ?? []
        guard let tab = tabs.first(where: { $0["active"] as? Bool == true }) ?? (tabs.count == 1 ? tabs.first : nil),
              let url = tab["url"] as? String else { throw Failure("The browser's tab couldn't be read, so nothing was filled in.") }
        return url
    }

    /// The window's first password field (secure accessibility subrole) and the text field just before it.
    func fields(pid: Int32, window: Int) async throws -> (user: String?, password: String?) {
        let r = try await ok("get_window_state", ["pid": Int(pid), "window_id": window, "tree_format": "elements"])
        let elements = (r["structuredContent"] as? [String: Any])?["elements"] as? [[String: Any]] ?? []
        guard let at = elements.firstIndex(where: { $0["subrole"] as? String == "AXSecureTextField" && $0["element_token"] is String }) else {
            return (nil, nil)
        }
        let user = elements[..<at].last {
            ["AXTextField", "AXComboBox"].contains($0["role"] as? String ?? "") && $0["subrole"] as? String != "AXSecureTextField" && $0["element_token"] is String
        }
        return (user?["element_token"] as? String, elements[at]["element_token"] as? String)
    }

    /// Replaces a field's text by typing (web fields ignore accessibility value writes).
    func type(_ token: String, _ text: String) async throws {
        try await ok("click", ["element_token": token])
        try await ok("hotkey", ["element_token": token, "keys": ["cmd", "a"]])
        try await ok("type_text", ["element_token": token, "text": text])
    }

    /// A Cua call that must work. Its error text is never passed on: it could echo what was typed.
    @discardableResult
    func ok(_ tool: String, _ arguments: [String: Any]) async throws -> [String: Any] {
        let r = try await call(tool, arguments)
        if r["isError"] as? Bool == true { throw Failure("The Mac couldn't fill in the login, so nothing was submitted.") }
        return r
    }
}
