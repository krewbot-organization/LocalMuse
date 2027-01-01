// The Mac tools (design §13, decisions of 2026-11-07): the server defines them and their permission rules;
// this runs them on this Mac when the server forwards a call over the app's socket. Each answer is plain
// text for the agent (or a screenshot).
import AppKit
import ApplicationServices
import Contacts
import DeviceCheck
import EventKit
import Foundation
import LocalMuseCore
import NaturalLanguage
import PDFKit
import ScreenCaptureKit
import SQLite3

@MainActor
final class MacToolsHost: MacHost {
    func desktop(owner: String, assistant: String, args: [String: JSONValue]) async -> MacToolResult {
        await CuaDesktop.shared.run(owner: owner, assistant: assistant, args: args)
    }

    func revokeDesktop(_ owner: String) { CuaDesktop.shared.revoke(owner) }
    var desktopInUse: Bool { CuaDesktop.shared.inUse }
    func lockDesktop(_ locked: Bool) { CuaDesktop.shared.lock(locked) }

    private let events = EKEventStore()
    private let contacts = CNContactStore()

    static let baseTools = [
        "mac_calendar_events", "mac_calendar_create", "mac_calendar_update", "mac_calendar_delete", "mac_reminders_list", "mac_reminder_create", "mac_reminder_complete", "mac_reminder_update",
        "mac_contacts_search", "mac_contact_create", "mac_contact_update", "mac_contact_add", "mac_notes_search", "mac_note_read", "mac_note_create", "mac_note_edit", "mac_spotlight",
        "mac_window_screenshot", "mac_clipboard_read", "mac_clipboard_write",
        // Not an agent tool: a server elsewhere brings a site's logins over from this Mac's Chrome.
        "mac_cookies_read",
        // Not an agent tool: which of this Mac's browser profiles have cookies for a site (names only, no
        // Keychain), so KrewBot's own browser can offer to sign in from the one signed in (site_login card).
        "mac_cookie_profiles",
        // Not an agent tool: how to connect to the user's Chrome (its DevToolsActivePort file), which
        // macOS lets this app read but not the server it starts.
        "mac_chrome_endpoint",
        // Not an agent tool: setting up the user's Chrome (design §14, decisions of 2026-11-14) asks macOS
        // for Accessibility. (The server checks it and clicks Chrome's Allow itself, in a fresh process:
        // this app's own AXIsProcessTrusted stays stale after the user turns it on.)
        "mac_accessibility_request",
        // Not an agent tool: Settings → Privacy & Security on another device lists this Mac's permissions.
        "mac_permissions",
        // Not an agent tool: "Remind me on my Mac" from the iPhone (a mac_access card).
        "mac_notify",
        // Not an agent tool: what a site's copy button put on this Mac's clipboard while the user was in the
        // browser from the iPhone, for the iPhone's clipboard (the count alone unless it changed).
        "mac_pasteboard",
        // Not an agent tool: the names in an upload to the KrewBot team, so the server masks them before it leaves
        // (design §21, "Redaction"). Only the server this app runs asks.
        "mac_find_names",
        // Not an agent tool: a call of an MCP server the person added on this Mac (Session runs it, MacMCP).
        "mac_mcp",
    ]
    /// What each tool needs from macOS (a mac_access kind). Checked before it runs: without it the tool
    /// doesn't run and the server asks with a card, rather than macOS prompting mid-task (design §13).
    static let needs: [String: String] = [
        "mac_calendar_events": "calendars", "mac_calendar_create": "calendars", "mac_calendar_update": "calendars", "mac_calendar_delete": "calendars",
        "mac_reminders_list": "reminders", "mac_reminder_create": "reminders", "mac_reminder_complete": "reminders", "mac_reminder_update": "reminders",
        "mac_contacts_search": "contacts", "mac_contact_create": "contacts", "mac_contact_update": "contacts", "mac_contact_add": "contacts",
        "mac_notes_search": "automation-notes", "mac_note_read": "automation-notes", "mac_note_create": "automation-notes", "mac_note_edit": "automation-notes",
        "mac_window_screenshot": "screen-recording",
        "mac_message_send": "automation-messages",
    ]
    static let messagesTools = MacUse.messagesTools
    static let maxText = 40_000

    /// Each assistant gets Messages only with its own switch (MacUse, security #27); this is what Full Disk Access allows.
    /// Asked fresh here (Settings, turning Messages on), which also updates the answer the tool list keeps.
    var messagesReadable: Bool {
        let readable = Messages.readable
        Self.messagesReadableKept.set(readable)
        return readable
    }
    /// The tool list is read on the main thread for every Mac call: Messages' readability (a file opened and read)
    /// is asked there at most every 10 s, and DeviceCheck's support (a synchronous call to another process) once.
    static let messagesReadableKept = KeptAnswer(keep: 10) { Messages.readable }
    /// Not an agent tool: a fresh DeviceCheck token, so the server this app runs can attest its assistant with the
    /// relay without asking anyone (design §4, "Assistant attestation"). Only the published build lists it (a
    /// self-built app's tokens never check out), and only where DeviceCheck works; the server takes it only from
    /// the app running it.
    static let deviceCheckTool = "mac_devicecheck_token"
    static let deviceCheckSupported = KeptAnswer { PublishedBuild.isPublished && DCDevice.current.isSupported }
    var deviceCheckTools: [String] { Self.deviceCheckSupported.value ? [Self.deviceCheckTool] : [] }

    var availableTools: [String] {
        Self.baseTools + (Self.messagesReadableKept.value ? Self.messagesTools : []) + deviceCheckTools
    }

    func enableMessages() async throws {
        guard Messages.readable else {
            await openPermission("full-disk-access")
            throw ToolError("Turn on Full Disk Access for KrewBot in System Settings (it just opened), then press Turn on again.")
        }
    }

    func appleAccess(_ connection: String) -> AppleAccess {
        switch connection {
        case "apple_contacts":
            switch CNContactStore.authorizationStatus(for: .contacts) {
            case .authorized, .limited: return .granted
            case .notDetermined: return .notDetermined
            default: return .denied
            }
        case "apple_calendar", "apple_reminders":
            switch EKEventStore.authorizationStatus(for: connection == "apple_calendar" ? .event : .reminder) {
            case .fullAccess: return .granted
            case .notDetermined: return .notDetermined
            default: return .denied
            }
        default: return .notDetermined
        }
    }

    func requestAppleAccess(_ connection: String) async -> Bool {
        switch connection {
        case "apple_contacts": return (try? await contacts.requestAccess(for: .contacts)) == true
        case "apple_calendar": return (try? await events.requestFullAccessToEvents()) == true
        case "apple_reminders": return (try? await events.requestFullAccessToReminders()) == true
        default: return false
        }
    }

    func permissions() async -> [MacPermission] { await MacPermissions.read() }

    func desktopPermissions() async -> [MacPermission] {
        await MacPermissions.read(ids: Set(MacPermission.desktop))
    }

    func openPermission(_ id: String) async {
        await MacPermissions.open(id) { await self.requestAppleAccess($0) }
    }

    func primeScreenCapture() async {
        guard CGPreflightScreenCaptureAccess(),
              let display = try? await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true).displays.first
        else { return }
        let config = SCStreamConfiguration()
        config.width = 2
        config.height = 2
        _ = try? await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(display: display, excludingWindows: []), configuration: config)
    }

    private static let keychainQueue = DispatchQueue(label: "krewbot.browser-keys", qos: .userInitiated, attributes: .concurrent)

    /// Blocking Keychain work on GCD's threads.
    private static func onKeychainQueue<T>(_ body: @escaping () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { c in keychainQueue.async { c.resume(with: Result { try body() }) } }
    }

    func setPermission(_ id: String, on: Bool) async {
        // Turning it on asks macOS for Chrome's key, which blocks while its prompt is up: off the main actor.
        if id == "keychain-browsers" { _ = try? await Self.onKeychainQueue { BrowserKeys.shared.set(on: on) }; return }
        MacPermissions.set(id, on: on)
    }

    func readCookies(from browser: CookieBrowser, site: String?) async throws -> [Cookie] {
        try await readCookies(from: browser, site: site, profile: nil)
    }

    func readCookies(from browser: CookieBrowser, site: String?, profile: String?) async throws -> [Cookie] {
        // The Keychain prompt blocks the calling thread, and reads that need the key wait for it: on threads of their own,
        // never Swift's shared pool, where enough waiting reads would stall every task, the connection's too.
        try await Self.onKeychainQueue { try CookieReader.read(browser, site: site, profile: profile) }
    }

    func run(tool: String, args: [String: JSONValue]) async -> MacToolResult {
        // Told apart from "nothing new" and from an app without it.
        if tool == "mac_messages_since", !messagesReadable { return .needs("full-disk-access") }
        guard availableTools.contains(tool) else { return .error("This Mac can't run \(tool) right now.") }
        if let kind = Self.needs[tool], !(await MacPermissions.granted(kind)) { return .needs(kind) }
        // Finding a contact's messages by name reads Contacts.
        if tool == "mac_messages_search", let contact = args["contact"]?.string, !Messages.isHandle(contact),
           !(await MacPermissions.granted("contacts")) { return .needs("contacts") }
        do {
            var result = try await dispatch(tool, Args(args))
            // Keep answers to a size the agent can use (and the socket takes).
            if result.text.count > Self.maxText, tool != "mac_cookies_read", tool != "mac_cookie_profiles", tool != "mac_find_names", tool != "mac_messages_since" {
                result.text = String(result.text.prefix(Self.maxText)) + "\n… (cut: \(result.text.count) characters in all)"
            }
            return result
        } catch let failure as CookieReader.Failure where tool == "mac_cookie_profiles" && failure.requiresFullDiskAccess {
            return .needs("full-disk-access")
        } catch {
            return .error(error.localizedDescription)
        }
    }

    private func dispatch(_ tool: String, _ a: Args) async throws -> MacToolResult {
        switch tool {
        case "mac_calendar_events": return MacToolResult(text: try await calendarEvents(a))
        case "mac_calendar_create": return MacToolResult(text: try await calendarCreate(a))
        case "mac_calendar_update": return MacToolResult(text: try await calendarUpdate(a))
        case "mac_calendar_delete": return MacToolResult(text: try await calendarDelete(a))
        case "mac_reminders_list": return MacToolResult(text: try await remindersList(a))
        case "mac_reminder_create": return MacToolResult(text: try await reminderCreate(a))
        case "mac_reminder_complete": return MacToolResult(text: try await reminderComplete(a))
        case "mac_reminder_update": return MacToolResult(text: try await reminderUpdate(a))
        case "mac_contacts_search": return MacToolResult(text: try await contactsSearch(try a.string("query")))
        case "mac_contact_create": return MacToolResult(text: try await contactCreate(a))
        case "mac_contact_update": return MacToolResult(text: try await contactUpdate(a))
        case "mac_contact_add": return MacToolResult(text: try await contactUpdate(a, keepOld: true))
        case "mac_notes_search": return MacToolResult(text: try await Notes.search(try a.string("query")))
        case "mac_note_read": return MacToolResult(text: try await Notes.read(try a.string("id")))
        case "mac_note_create": return MacToolResult(text: try await Notes.create(title: try a.string("title"), body: a.optional("body") ?? "", folder: a.optional("folder")))
        case "mac_note_edit": return MacToolResult(text: try await Notes.edit(id: try a.string("id"), append: a.optional("append"), body: a.optional("body")))
        case "mac_spotlight":
            return MacToolResult(text: try await spotlight(try a.string("query"), limit: a.int("limit") ?? 20, onlyIn: Self.strings(a.values["onlyIn"])))
        case "mac_window_screenshot":
            let (jpeg, title) = try await Screenshot.frontWindow(app: a.optional("app"))
            return .jpeg(jpeg, text: "Screenshot of \(title)")
        case "mac_clipboard_read":
            return MacToolResult(text: NSPasteboard.general.string(forType: .string).map { "The clipboard has:\n\($0)" } ?? "The clipboard has no text.")
        case "mac_cookies_read":
            // One site's cookies from the user's Chrome (or the browser and profile named), as JSON (the
            // server's browser takes them as is).
            let browser = a.optional("browser").flatMap(CookieBrowser.init(rawValue:)) ?? .chrome
            // One specific site, never every site's (security #27).
            let site = try a.site()
            let cookies = try await readCookies(from: browser, site: site, profile: a.optional("profile"))
            let json = try JSONEncoder().encode(cookies)
            return MacToolResult(text: String(decoding: json, as: UTF8.self))
        case "mac_find_names":
            guard case .array(let list)? = a.values["texts"] else { throw ToolError("Missing texts.") }
            let texts = list.compactMap(\.string)
            let people = contactNamesForRedaction()
            let found = await Task.detached { NameFinder.names(in: texts, known: people) }.value
            return MacToolResult(text: String(decoding: try JSONEncoder().encode(found), as: UTF8.self))
        case "mac_cookie_profiles":
            let site = try a.site()
            let found = try await Task.detached { try CookieReader.profileCookies(site: site) }.value
            return MacToolResult(text: String(decoding: try JSONEncoder().encode(found), as: UTF8.self))
        case "mac_chrome_endpoint":
            // Chrome's remote-debugging port and browser path, as Chrome wrote them ("9222\n/devtools/browser/…").
            let file = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Application Support/Google/Chrome/DevToolsActivePort")
            guard FileManager.default.fileExists(atPath: file.path) else { throw ToolError("missing: Chrome's remote debugging is off.") }
            do {
                return MacToolResult(text: try String(contentsOf: file, encoding: .utf8))
            } catch {
                throw ToolError("blocked: macOS won't let KrewBot read Chrome's folder (\(error.localizedDescription)).")
            }
        case "mac_accessibility_request":
            // macOS adds KrewBot to the Accessibility list (switched off) and shows its own prompt; the
            // settings open there, with the helper beside them, so the user only flips the switch.
            await openPermission("accessibility")
            return MacToolResult(text: "opened")
        case "mac_permissions":
            // All of them (Settings), or some (the server checking an open mac_access card).
            var ids: Set<String>?
            if case .array(let list)? = a.values["ids"] { ids = Set(list.compactMap(\.string)) }
            return MacToolResult(text: String(decoding: try JSONEncoder().encode(await MacPermissions.read(ids: ids)), as: UTF8.self))
        case Self.deviceCheckTool:
            // Apple's material only for the publisher's relays (item 1 of the review of 2026-11-16): the server says
            // which relay it's for. The codes are the server's to keep (relay.status), never shown raw.
            let relay: String? = a.optional("relay")
            guard let relay, let url = URL(string: relay), PublishedBuild.allowsAttestation(relay: url) else {
                return .error("relay_not_allowed")
            }
            do { return MacToolResult(text: try await DCDevice.current.generateToken().base64EncodedString()) } catch {
                return .error("apple_unavailable")
            }
        case "mac_notify":
            // Errors, so the iPhone shows why (the server passes only an error's text on).
            switch await Notifier.remind(title: try a.string("title"), body: try a.string("body"), chatId: a.optional("chatId")) {
            case .delivered: return MacToolResult(text: "Shown on the Mac.")
            case .asking: return .error(Notifier.askingText)
            case .off: return .error(Notifier.offText)
            }
        case "mac_pasteboard":
            let count = NSPasteboard.general.changeCount
            let since = a.int("since")
            var out: [String: Any] = ["count": count]
            if since != nil, since != count, let text = NSPasteboard.general.string(forType: .string) { out["text"] = text }
            let json = try JSONSerialization.data(withJSONObject: out)
            return MacToolResult(text: String(decoding: json, as: UTF8.self))
        case "mac_clipboard_write":
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(try a.string("text"), forType: .string)
            return MacToolResult(text: "Copied to the clipboard.")
        case "mac_messages_search":
            return MacToolResult(text: try await Messages.search(contact: a.optional("contact"), query: a.optional("query"), limit: a.int("limit") ?? 30, contacts: contactHandles, names: contactNames()))
        case "mac_messages_since": return MacToolResult(text: try await textsSince(a))
        case "mac_messages_chats":
            let names = contactNames()
            let found = try Messages.chats(limit: a.int("limit") ?? 30, query: a.optional("query"), chat: a.optional("chat"), names: names)
            return MacToolResult(text: found.isEmpty ? "No chats found." : found.map { Messages.chatLine($0, names: names) }.joined(separator: "\n"))
        case "mac_messages_read":
            return MacToolResult(text: try Messages.thread(chat: try a.string("chat"), before: a.int("before").map(Int64.init), limit: a.int("limit") ?? 50, names: contactNames()))
        case "mac_messages_attachment":
            guard let id = a.int("attachment") else { throw ToolError("attachment is required") }
            return try await Messages.attachment(Int64(id))
        case "mac_message_send":
            return MacToolResult(text: try await Messages.send(to: a.optional("to"), chat: a.optional("chat"), text: a.optional("text") ?? "", file: a.optional("file")))
        default: return .error("Unknown Mac tool \(tool)")
        }
    }

    // MARK: Calendar and Reminders (EventKit)

    private func calendarAccess() async throws {
        guard EKEventStore.authorizationStatus(for: .event) == .fullAccess else { throw ToolError("The user hasn't allowed KrewBot to use Calendar (System Settings → Privacy & Security → Calendars).") }
    }

    private func remindersAccess() async throws {
        guard EKEventStore.authorizationStatus(for: .reminder) == .fullAccess else { throw ToolError("The user hasn't allowed KrewBot to use Reminders (System Settings → Privacy & Security → Reminders).") }
        // An account without Reminders turned on has no lists, and nothing can be added or read.
        guard !events.calendars(for: .reminder).isEmpty else {
            throw ToolError("Reminders isn't set up on this Mac: it has no lists. The user can turn it on in System Settings → Apple Account → iCloud → Reminders (or another account), then try again.")
        }
    }

    private func calendarEvents(_ a: Args) async throws -> String {
        try await calendarAccess()
        // `id` with `json`: one event, for the server's approval card before it's changed or deleted.
        if let id = a.optional("id") { return try eventDetails(try event(id)) }
        let from = try a.date("from"), to = try a.date("to")
        let query = a.optional("query")?.lowercased()
        let found = events.events(matching: events.predicateForEvents(withStart: from, end: to, calendars: nil))
            .filter { e in
                guard let q = query else { return true }
                return [e.title, e.location, e.notes].compactMap { $0?.lowercased() }.contains { $0.contains(q) }
            }
            .sorted { $0.startDate < $1.startDate }
        // `json`: the server's own reads (a friend's free/busy, friends.md), as data rather than lines.
        if a.bool("json") == true {
            let iso = ISO8601DateFormatter()
            let rows: [[String: Any]] = found.prefix(500).map { e in
                var row: [String: Any] = [
                    "summary": e.title ?? "",
                    "start": iso.string(from: e.startDate),
                    "end": iso.string(from: e.endDate),
                    "allDay": e.isAllDay,
                    "status": e.status == .canceled ? "cancelled" : "confirmed",
                ]
                if let l = e.location, !l.isEmpty { row["location"] = l }
                // The Birthdays calendar (from Contacts), whatever it's called in the Mac's language.
                if e.calendar.type == .birthday { row["kind"] = "birthday" }
                return row
            }
            let data = try JSONSerialization.data(withJSONObject: rows)
            return String(decoding: data, as: UTF8.self)
        }
        if found.isEmpty { return "No events." }
        return found.prefix(200).map { e in
            var line = "- \(e.title ?? "(no title)"): \(e.isAllDay ? "all day \(Format.day(e.startDate))" : "\(Format.time(e.startDate)) to \(Format.time(e.endDate))") [\(e.calendar.title)]"
            if let l = e.location, !l.isEmpty { line += " at \(l)" }
            if e.hasAttendees { line += " (\(e.attendees?.count ?? 0) guests)" }
            if let notes = MacEventNotes.line(e.notes) { line += " notes: “\(notes)”" }
            return line + " (id \(Self.eventID(e).text))"
        }.joined(separator: "\n")
    }

    private func calendarCreate(_ a: Args) async throws -> String {
        try await calendarAccess()
        let e = EKEvent(eventStore: events)
        e.title = try a.string("title")
        e.startDate = try a.date("start")
        e.endDate = try a.date("end")
        e.isAllDay = a.bool("allDay") ?? false
        e.location = a.optional("location")
        e.notes = a.optional("notes")
        e.calendar = try calendar(named: a.optional("calendar"), for: .event) ?? events.defaultCalendarForNewEvents
        try events.save(e, span: .thisEvent)
        return "Added “\(e.title ?? "")” to \(e.calendar.title) on \(Format.time(e.startDate)) (id \(Self.eventID(e).text))."
    }

    private static func eventID(_ e: EKEvent) -> MacEventID {
        MacEventID(item: e.calendarItemIdentifier, occurrence: e.hasRecurrenceRules ? e.occurrenceDate : nil)
    }

    /// The event with that id: for a repeating one, the occurrence the id names.
    private func event(_ id: String) throws -> EKEvent {
        let id = MacEventID(id)
        guard let item = events.calendarItem(withIdentifier: id.item) as? EKEvent else { throw ToolError("No event with that id.") }
        guard let date = id.occurrence else { return item }
        // An occurrence is only found by looking through a span of dates; it may have been moved from its own.
        let year: TimeInterval = 366 * 86_400
        let near = events.predicateForEvents(withStart: date - year, end: date + year, calendars: [item.calendar])
        guard let one = events.events(matching: near).first(where: {
            $0.calendarItemIdentifier == id.item && abs($0.occurrenceDate.timeIntervalSince(date)) < 1
        }) else { throw ToolError("No event with that id at that date.") }
        return one
    }

    private func eventDetails(_ e: EKEvent) throws -> String {
        let guests = (e.attendees ?? []).filter { !$0.isCurrentUser }.map { g in
            g.url.scheme == "mailto" ? String(g.url.absoluteString.dropFirst("mailto:".count)) : g.name ?? "a guest"
        }
        let row: [String: Any] = [
            "title": e.title ?? "",
            "start": e.isAllDay ? Format.day(e.startDate) : Format.time(e.startDate),
            "end": e.isAllDay ? Format.day(e.endDate) : Format.time(e.endDate),
            "allDay": e.isAllDay,
            "calendar": e.calendar.title,
            "repeats": e.hasRecurrenceRules,
            "guests": guests,
        ]
        return String(decoding: try JSONSerialization.data(withJSONObject: row), as: UTF8.self)
    }

    private func editable(_ e: EKEvent) throws {
        guard e.calendar.allowsContentModifications else { throw ToolError("The calendar “\(e.calendar.title)” is read-only.") }
    }

    private func calendarUpdate(_ a: Args) async throws -> String {
        try await calendarAccess()
        let e = try event(try a.string("id"))
        try editable(e)
        let newStart = a.optional("start") == nil ? nil : try a.date("start")
        let newEnd = a.optional("end") == nil ? nil : try a.date("end")
        guard let times = MacEventTimes.changed(start: e.startDate, end: e.endDate, newStart: newStart, newEnd: newEnd) else {
            throw ToolError("The event would end before it starts.")
        }
        if let allDay = a.bool("allDay") { e.isAllDay = allDay }
        if newStart != nil || newEnd != nil {
            e.startDate = times.start
            e.endDate = times.end
        }
        if let title = a.optional("title") { e.title = title }
        if let location = a.optional("location") { e.location = location }
        if let notes = a.optional("notes") { e.notes = notes }
        if let calendar = try calendar(named: a.optional("calendar"), for: .event) { e.calendar = calendar }
        try events.save(e, span: a.bool("future") == true ? .futureEvents : .thisEvent, commit: true)
        let when = e.isAllDay ? "all day \(Format.day(e.startDate))" : "\(Format.time(e.startDate)) to \(Format.time(e.endDate))"
        return "Changed “\(e.title ?? "")”: \(when) [\(e.calendar.title)] (id \(Self.eventID(e).text))."
    }

    private func calendarDelete(_ a: Args) async throws -> String {
        try await calendarAccess()
        let e = try event(try a.string("id"))
        try editable(e)
        let title = e.title ?? ""
        let future = a.bool("future") == true
        try events.remove(e, span: future ? .futureEvents : .thisEvent, commit: true)
        return "Deleted “\(title)”\(future ? " and every later one" : "")."
    }

    private func remindersList(_ a: Args) async throws -> String {
        try await remindersAccess()
        let lists = try calendar(named: a.optional("list"), for: .reminder).map { [$0] }
        let predicate = a.bool("includeCompleted") == true
            ? events.predicateForReminders(in: lists)
            : events.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: lists)
        let found: [EKReminder] = await withCheckedContinuation { c in
            events.fetchReminders(matching: predicate) { c.resume(returning: $0 ?? []) }
        }
        let lines = found.prefix(300).map { r in
            var line = "- [\(r.isCompleted ? "x" : " ")] \(r.title ?? "") (id \(r.calendarItemIdentifier), \(r.calendar.title))"
            if let due = r.dueDateComponents?.date ?? r.dueDateComponents.flatMap({ Calendar.current.date(from: $0) }) { line += " due \(Format.time(due))" }
            return line
        }
        let body = lines.isEmpty ? "No reminders." : lines.joined(separator: "\n")
        // Every list is named, empty ones too: a list with nothing in it must not look missing.
        if lists != nil { return body }
        return body + "\n" + ReminderLists.line(events.calendars(for: .reminder).map(\.title), counts: found.map(\.calendar.title))
    }

    private func reminderCreate(_ a: Args) async throws -> String {
        try await remindersAccess()
        let r = EKReminder(eventStore: events)
        r.title = try a.string("title")
        r.notes = a.optional("notes")
        if a.optional("due") != nil {
            r.dueDateComponents = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: try a.date("due"))
        }
        r.calendar = try calendar(named: a.optional("list"), for: .reminder) ?? events.defaultCalendarForNewReminders()
        try events.save(r, commit: true)
        return "Added the reminder “\(r.title ?? "")” to \(r.calendar.title) (id \(r.calendarItemIdentifier))."
    }

    private func reminderComplete(_ a: Args) async throws -> String {
        try await remindersAccess()
        guard let r = events.calendarItem(withIdentifier: try a.string("id")) as? EKReminder else { throw ToolError("No reminder with that id.") }
        r.isCompleted = a.bool("done") ?? true
        try events.save(r, commit: true)
        return "“\(r.title ?? "")” is \(r.isCompleted ? "done" : "not done")."
    }

    private func reminderUpdate(_ a: Args) async throws -> String {
        try await remindersAccess()
        guard let r = events.calendarItem(withIdentifier: try a.string("id")) as? EKReminder else { throw ToolError("No reminder with that id.") }
        if let title: String = a.optional("title") { r.title = title }
        if let notes: String = a.optional("notes") { r.notes = notes }
        if a.optional("due") != nil {
            r.dueDateComponents = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: try a.date("due"))
            // An alarm at the old time would still go off there: it moves with the reminder.
            if let alarms = r.alarms, !alarms.isEmpty, let due = r.dueDateComponents.flatMap({ Calendar.current.date(from: $0) }) {
                r.alarms = [EKAlarm(absoluteDate: due)]
            }
        }
        if let list = try calendar(named: a.optional("list"), for: .reminder) { r.calendar = list }
        try events.save(r, commit: true)
        var text = "Changed “\(r.title ?? "")” in \(r.calendar.title)"
        if let due = r.dueDateComponents.flatMap({ Calendar.current.date(from: $0) }) { text += ", due \(Format.time(due))" }
        return text + "."
    }

    private func calendar(named name: String?, for type: EKEntityType) throws -> EKCalendar? {
        guard let name else { return nil }
        guard let c = events.calendars(for: type).first(where: { $0.title.localizedCaseInsensitiveCompare(name) == .orderedSame }) else {
            throw ToolError("No \(type == .event ? "calendar" : "list") named “\(name)”. There are: \(events.calendars(for: type).map(\.title).joined(separator: ", ")).")
        }
        return c
    }

    // MARK: Contacts

    private static let contactKeys: [CNKeyDescriptor] = [
        CNContactGivenNameKey, CNContactFamilyNameKey, CNContactOrganizationNameKey, CNContactEmailAddressesKey, CNContactPhoneNumbersKey,
        CNContactPostalAddressesKey, CNContactTypeKey,
    ].map { $0 as CNKeyDescriptor }

    private func contactsAccess() async throws {
        guard CNContactStore.authorizationStatus(for: .contacts) == .authorized else { throw ToolError("The user hasn't allowed KrewBot to use Contacts (System Settings → Privacy & Security → Contacts).") }
    }

    private func findContacts(_ query: String) throws -> [CNContact] {
        let predicate: NSPredicate
        if query.contains("@") {
            predicate = CNContact.predicateForContacts(matchingEmailAddress: query)
        } else if query.filter(\.isNumber).count >= 5, query.allSatisfy({ $0.isNumber || " +-()".contains($0) }) {
            predicate = CNContact.predicateForContacts(matching: CNPhoneNumber(stringValue: query))
        } else {
            predicate = CNContact.predicateForContacts(matchingName: query)
        }
        var found = try contacts.unifiedContacts(matching: predicate, keysToFetch: Self.contactKeys)
        if found.isEmpty, !query.contains("@") {
            // Company names aren't covered by the name predicate.
            let request = CNContactFetchRequest(keysToFetch: Self.contactKeys)
            try contacts.enumerateContacts(with: request) { c, stop in
                if c.organizationName.localizedCaseInsensitiveContains(query) { found.append(c) }
                if found.count >= 50 { stop.pointee = true }
            }
        }
        return found
    }

    private func contactsSearch(_ query: String) async throws -> String {
        try await contactsAccess()
        let found = try findContacts(query)
        if found.isEmpty { return "No contacts match “\(query)”." }
        return found.prefix(50).map { c in
            let name = [c.givenName, c.familyName].filter { !$0.isEmpty }.joined(separator: " ")
            var parts = [name.isEmpty ? c.organizationName : name]
            if !name.isEmpty, !c.organizationName.isEmpty { parts.append("(\(c.organizationName))") }
            // A detail kept when a newer one was added says so, so a lookup gives the current one.
            func old(_ label: String?) -> String { label == Self.oldLabel ? " (old)" : "" }
            parts += c.emailAddresses.map { "\($0.value)" + old($0.label) }
            parts += c.phoneNumbers.map { $0.value.stringValue + old($0.label) }
            parts += c.postalAddresses.map { Self.oneLine($0.value) + old($0.label) }
            parts.append("id: \(c.identifier)")
            return "- " + parts.joined(separator: " · ")
        }.joined(separator: "\n")
    }

    /// A postal address on one line, as the person's region writes it.
    static func oneLine(_ p: CNPostalAddress) -> String {
        CNPostalAddressFormatter.string(from: p, style: .mailingAddress)
            .split(whereSeparator: \.isNewline).joined(separator: ", ")
    }

    /// A postal address from the tool's `address` object (the parts it has).
    private static func postal(_ value: JSONValue?) -> CNPostalAddress? {
        guard case .object(let o)? = value else { return nil }
        let p = CNMutablePostalAddress()
        p.street = o["street"]?.string ?? ""
        p.city = o["city"]?.string ?? ""
        p.state = o["state"]?.string ?? ""
        p.postalCode = o["postalCode"]?.string ?? ""
        p.country = o["country"]?.string ?? ""
        return p
    }

    private static func strings(_ value: JSONValue?) -> [String] {
        guard case .array(let a)? = value else { return [] }
        return a.compactMap(\.string)
    }

    private static func displayName(_ c: CNContact) -> String {
        let name = [c.givenName, c.familyName].filter { !$0.isEmpty }.joined(separator: " ")
        return name.isEmpty ? c.organizationName : name
    }

    /// Adds a person (or, with `company`, a business or place) to the default container, then reads it back.
    private func contactCreate(_ a: Args) async throws -> String {
        try await contactsAccess()
        let name = try a.string("name")
        let c = CNMutableContact()
        let company = a.bool("company") == true
        if company {
            c.contactType = .organization
            c.organizationName = name
        } else {
            let parts = PersonNameComponentsFormatter().personNameComponents(from: name)
            c.givenName = parts?.givenName ?? name
            c.familyName = parts?.familyName ?? ""
            c.organizationName = a.optional("organization") ?? ""
        }
        let label = company ? CNLabelWork : CNLabelHome
        c.phoneNumbers = Self.strings(a.values["phones"]).map { CNLabeledValue(label: CNLabelPhoneNumberMain, value: CNPhoneNumber(stringValue: $0)) }
        c.emailAddresses = Self.strings(a.values["emails"]).map { CNLabeledValue(label: label, value: $0 as NSString) }
        if let p = Self.postal(a.values["address"]) { c.postalAddresses = [CNLabeledValue(label: label, value: p)] }
        let save = CNSaveRequest()
        save.add(c, toContainerWithIdentifier: nil)
        try contacts.execute(save)
        guard let saved = try? contacts.unifiedContact(withIdentifier: c.identifier, keysToFetch: Self.contactKeys) else {
            throw ToolError("The contact could not be verified. Search Contacts before trying again.")
        }
        return "Added contact “\(Self.displayName(saved))” (id: \(saved.identifier))."
    }

    /// Replaces a contact's main (first) phone, email or address, keeping the others. The name must still match,
    /// so an edit approved for one person never lands on another.
    /// keepOld (mac_contact_add): the new detail becomes the main one with the old one's label, and the old one stays,
    /// labelled old. Nothing is lost; adding the same detail again changes nothing.
    private func contactUpdate(_ a: Args, keepOld: Bool = false) async throws -> String {
        try await contactsAccess()
        let id = try a.string("id"), name = try a.string("name")
        guard let found = try? contacts.unifiedContact(withIdentifier: id, keysToFetch: Self.contactKeys),
              Self.displayName(found) == name, let c = found.mutableCopy() as? CNMutableContact else {
            throw ToolError("Contact missing or renamed. Search Contacts again.")
        }
        let label = c.contactType == .organization ? CNLabelWork : CNLabelHome
        func replaceFirst<T: Equatable>(_ list: [CNLabeledValue<T>], _ value: T, _ fallback: String) -> [CNLabeledValue<T>] {
            guard let first = list.first else { return [CNLabeledValue(label: fallback, value: value)] }
            if keepOld {
                if first.value == value { return list }
                return [CNLabeledValue(label: first.label == Self.oldLabel ? fallback : (first.label ?? fallback), value: value),
                        first.settingLabel(Self.oldLabel)] + list.dropFirst()
            }
            return [first.settingValue(value)] + list.dropFirst()
        }
        if let phone = a.optional("phone") { c.phoneNumbers = replaceFirst(c.phoneNumbers, CNPhoneNumber(stringValue: phone), CNLabelPhoneNumberMain) }
        if let email = a.optional("email") { c.emailAddresses = replaceFirst(c.emailAddresses, email as NSString, label) }
        if let p = Self.postal(a.values["address"]) { c.postalAddresses = replaceFirst(c.postalAddresses, p, label) }
        let save = CNSaveRequest()
        save.update(c)
        try contacts.execute(save)
        guard let saved = try? contacts.unifiedContact(withIdentifier: id, keysToFetch: Self.contactKeys) else {
            throw ToolError("The change could not be verified. Search Contacts before trying again.")
        }
        let shown = [saved.phoneNumbers.first?.value.stringValue, saved.emailAddresses.first.map { "\($0.value)" },
                     saved.postalAddresses.first.map { Self.oneLine($0.value) }].compactMap { $0 }
        return "Updated “\(name)” (id: \(id)): " + shown.joined(separator: " · ")
    }

    /// The label of a contact detail kept when a newer one was added.
    static let oldLabel = "old"

    private var contactNamesCache: (at: Date, names: [String])?

    /// Every contact's full, given and family name, for redaction: none unless KrewBot may already read Contacts
    /// (never asks). Read again at most every 10 minutes.
    private func contactNamesForRedaction() -> [String] {
        guard CNContactStore.authorizationStatus(for: .contacts) == .authorized else { return [] }
        if let c = contactNamesCache, c.at.timeIntervalSinceNow > -600 { return c.names }
        var names = Set<String>()
        try? contacts.enumerateContacts(with: CNContactFetchRequest(keysToFetch: Self.contactKeys)) { c, _ in
            let full = [c.givenName, c.familyName].filter { !$0.isEmpty }.joined(separator: " ")
            for n in [full, c.givenName, c.familyName] where n.count >= 3 { names.insert(n) }
        }
        contactNamesCache = (Date(), Array(names))
        return contactNamesCache!.names
    }

    /// The phone numbers and emails of the contacts matching a name (for Messages).
    /// handle → a contact's name, for every phone and email in Contacts (when KrewBot may read it).
    private func contactNames() -> Messages.Names {
        guard CNContactStore.authorizationStatus(for: .contacts) == .authorized else { return { _ in nil } }
        let map = (try? Self.contactsByHandle()) ?? [:]
        return { map[Messages.normalize($0)]?.name }
    }

    /// The server's look for new texts that name a day or time (TextsSince). Off the main thread; Contacts is read only
    /// once something is found, and only when already allowed: this never asks for it.
    private func textsSince(_ a: Args) async throws -> String {
        func when(_ key: String) throws -> Date? { try a.optional(key) == nil ? nil : a.date(key) }
        let request = TextsSince.Request(cursor: a.optional("cursor"), since: try when("since"), notBefore: try when("notBefore"),
                                         words: Self.strings(a.values["words"]), chats: Self.strings(a.values["chats"]), limit: a.int("limit"))
        let allowed = CNContactStore.authorizationStatus(for: .contacts) == .authorized
        return try await Task.detached(priority: .utility) {
            var people: [String: TextsSince.Contact]?
            func name(_ handle: String) throws -> TextsSince.Contact? {
                let key = Messages.normalize(handle)
                guard allowed, !key.isEmpty else { return nil }
                // A failed read fails the look, or people in Contacts would count as strangers and be passed over.
                if people == nil { people = try Self.contactsByHandle() }
                return people?[key]
            }
            let path = Messages.dbPath
            return try TextsSince.json(TextsSince.look(request, path: path, store: MessagesStore.mark(path: path), contacts: allowed, names: name))
        }.value
    }

    /// Every phone and email in Contacts (normalized) → the contact.
    private nonisolated static func contactsByHandle() throws -> [String: TextsSince.Contact] {
        var map: [String: TextsSince.Contact] = [:]
        let keys = [CNContactGivenNameKey, CNContactFamilyNameKey, CNContactOrganizationNameKey, CNContactEmailAddressesKey, CNContactPhoneNumbersKey]
        try CNContactStore().enumerateContacts(with: CNContactFetchRequest(keysToFetch: keys.map { $0 as CNKeyDescriptor })) { c, _ in
            let full = [c.givenName, c.familyName].filter { !$0.isEmpty }.joined(separator: " ")
            let name = full.isEmpty ? c.organizationName : full
            guard !name.isEmpty else { return }
            let contact = TextsSince.Contact(name: name, company: full.isEmpty)
            for h in c.emailAddresses.map({ "\($0.value)" }) + c.phoneNumbers.map({ $0.value.stringValue }) { map[Messages.normalize(h)] = contact }
        }
        return map
    }

    private func contactHandles(_ name: String) async -> [String] {
        guard CNContactStore.authorizationStatus(for: .contacts) == .authorized, let found = try? findContacts(name) else { return [] }
        return found.flatMap { c in c.emailAddresses.map { "\($0.value)" } + c.phoneNumbers.map { $0.value.stringValue } }
    }

    // MARK: Spotlight

    /// `onlyIn`: folders of the person's own home ("~/Documents"), searched one by one; nothing else is looked at.
    private func spotlight(_ query: String, limit: Int, onlyIn: [String] = []) async throws -> String {
        // mdfind has no "--" (it failed every search); a leading space keeps a query starting with "-" a query.
        guard !onlyIn.isEmpty else {
            let out = try await Process.output("/usr/bin/mdfind", [" " + query], timeout: 20, maxLines: limit)
            let paths = out.split(separator: "\n").prefix(limit)
            return paths.isEmpty ? "Nothing found." : paths.joined(separator: "\n")
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        var paths: [Substring] = []
        for folder in onlyIn where folder.hasPrefix("~/") && !folder.contains("..") {
            let dir = home + folder.dropFirst()
            let out = try await Process.output("/usr/bin/mdfind", ["-onlyin", dir, " " + query], timeout: 20, maxLines: limit)
            paths += out.split(separator: "\n").filter { $0.hasPrefix(dir + "/") }
            if paths.count >= limit { break }
        }
        return paths.isEmpty ? "Nothing found." : paths.prefix(limit).joined(separator: "\n")
    }
}

// MARK: - Notes (AppleScript)

enum Notes {
    static func search(_ query: String) async throws -> String {
        let out = try await Script.run("""
        on run argv
          set q to item 1 of argv
          set out to ""
          set n to 0
          tell application "Notes"
            repeat with x in (notes whose name contains q or plaintext contains q)
              set n to n + 1
              if n > 25 then exit repeat
              -- Not "body": inside Notes' tell block that names the note's own property.
              set excerpt to plaintext of x
              if length of excerpt > 160 then set excerpt to text 1 thru 160 of excerpt
              -- Some notes' container has no name to read (the error ended the whole search).
              set place to ""
              try
                set place to ", in " & (name of container of x)
              end try
              set out to out & "- " & name of x & " (id " & id of x & place & "): " & excerpt & linefeed
            end repeat
          end tell
          return out
        end run
        """, [query])
        return out.isEmpty ? "No notes match “\(query)”." : out
    }

    static func read(_ id: String) async throws -> String {
        try await Script.run("""
        on run argv
          tell application "Notes"
            set x to note id (item 1 of argv)
            return name of x & linefeed & linefeed & plaintext of x
          end tell
        end run
        """, [id])
    }

    static func create(title: String, body: String, folder: String?) async throws -> String {
        let html = "<h1>\(escape(title))</h1>" + body.split(separator: "\n", omittingEmptySubsequences: false).map { "<div>\(escape(String($0)))</div>" }.joined()
        let script = folder == nil
            ? """
            on run argv
              tell application "Notes" to set x to make new note with properties {body:item 1 of argv}
              return id of x
            end run
            """
            : """
            on run argv
              tell application "Notes" to set x to make new note at folder (item 2 of argv) with properties {body:item 1 of argv}
              return id of x
            end run
            """
        let id = try await Script.run(script, [html] + (folder.map { [$0] } ?? []))
        return "Created the note “\(title)” (id \(id.trimmingCharacters(in: .whitespacesAndNewlines)))."
    }

    /// `append` adds lines at the end; `body` replaces the text below the title (the note keeps its name).
    static func edit(id: String, append: String?, body: String?) async throws -> String {
        guard (append == nil) != (body == nil) else { throw ToolError("Give exactly one of append or body.") }
        let divs = { (text: String) in text.split(separator: "\n", omittingEmptySubsequences: false).map { "<div>\(escape(String($0)))</div>" }.joined() }
        let name: String
        if let append {
            name = try await Script.run("""
            on run argv
              tell application "Notes"
                set x to note id (item 1 of argv)
                set body of x to (body of x) & (item 2 of argv)
                return name of x
              end tell
            end run
            """, [id, divs(append)])
        } else {
            // The title stays: read it, then write it back as the note's heading above the new text.
            name = try await Script.run("""
            on run argv
              tell application "Notes" to return name of note id (item 1 of argv)
            end run
            """, [id])
            let heading = "<h1>\(escape(name.trimmingCharacters(in: .whitespacesAndNewlines)))</h1>"
            _ = try await Script.run("""
            on run argv
              tell application "Notes" to set body of note id (item 1 of argv) to (item 2 of argv)
            end run
            """, [id, heading + divs(body ?? "")])
        }
        let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return append != nil ? "Added to the note “\(title)”." : "Replaced the text of the note “\(title)”."
    }

    private static func escape(_ s: String) -> String {
        s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
    }
}

// MARK: - Messages (chat.db, Full Disk Access; sending through the Messages app)

enum Messages {
    static var dbPath: String { FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Messages/chat.db").path }
    static var readable: Bool { FileManager.default.isReadableFile(atPath: dbPath) && (try? FileHandle(forReadingFrom: URL(fileURLWithPath: dbPath)))?.readData(ofLength: 16).count == 16 }

    /// To one person over iMessage: argv = handle, text, file path or "".
    static let sendScript = """
    on run argv
      tell application "Messages"
        set s to 1st account whose service type = iMessage
        set p to participant (item 1 of argv) of s
        if item 2 of argv is not "" then send (item 2 of argv) to p
      end tell
      if item 3 of argv is not "" then
        set f to POSIX file (item 3 of argv)
        tell application "Messages" to send f to p
      end if
    end run
    """
    /// Into an existing chat (a group's only way): argv = chat id, text, file path or "". Works.
    static let sendToChatScript = """
    on run argv
      tell application "Messages"
        set c to chat id (item 1 of argv)
        if item 2 of argv is not "" then send (item 2 of argv) to c
      end tell
      if item 3 of argv is not "" then
        set f to POSIX file (item 3 of argv)
        tell application "Messages" to send f to c
      end if
    end run
    """

    /// handle → name, from Contacts when KrewBot may read it (otherwise handles stay as they are).
    typealias Names = (String) -> String?

    // MARK: Chats

    struct Chat { let rowid: Int64; let id: String; let name: String; let group: Bool; let members: [String]; let last: Date?; let unread: Int }

    static func chatId(service: String, group: Bool, identifier: String) -> String { MessagesStore.chatId(service: service, group: group, identifier: identifier) }
    static func identifier(of id: String) -> String { MessagesStore.identifier(of: id) }

    static func chats(limit: Int, query: String?, chat: String?, names: Names) throws -> [Chat] {
        try withDb { db in
            var sql = """
            SELECT c.ROWID, COALESCE(c.service_name,'iMessage'), c.chat_identifier, COALESCE(c.display_name,''), c.style,
              (SELECT MAX(m.date) FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = c.ROWID),
              (SELECT COUNT(*) FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = c.ROWID AND m.is_from_me = 0 AND m.is_read = 0)
            FROM chat c
            """
            if chat != nil { sql += " WHERE c.chat_identifier = ?1" }
            sql += " ORDER BY 6 DESC"
            var out: [Chat] = []
            try Self.query(db, sql, chat.map { [identifier(of: $0)] } ?? []) { s in
                let rowid = sqlite3_column_int64(s, 0)
                let group = sqlite3_column_int(s, 4) == 43
                let members = try handles(db, chat: rowid)
                let c = Chat(
                    rowid: rowid, id: chatId(service: text(s, 1), group: group, identifier: text(s, 2)), name: text(s, 3), group: group,
                    members: members, last: sqlite3_column_type(s, 5) == SQLITE_NULL ? nil : date(sqlite3_column_int64(s, 5)), unread: Int(sqlite3_column_int(s, 6)))
                if let q = query?.lowercased(), !(chatLine(c, names: names).lowercased().contains(q)) { return out.count < limit }
                out.append(c)
                return out.count < limit
            }
            return out
        }
    }

    /// "Sconfi (group: Ann Rossi, +1 312…) [iMessage;+;chat123], last 2026-11-26 10:04, 2 unread"
    static func chatLine(_ c: Chat, names: Names) -> String {
        let people = c.members.map { h in names(h).map { "\($0) <\(h)>" } ?? h }
        let title = c.group ? "\(c.name.isEmpty ? unnamed(c.members, names: names) : c.name) (group: \(people.joined(separator: ", ")))" : people.joined(separator: ", ")
        var line = "\(title) [\(c.id)]"
        if let last = c.last { line += ", last \(Format.time(last))" }
        if c.unread > 0 { line += ", \(c.unread) unread" }
        return line
    }

    /// An unnamed group by its people: "Ann, Bo and 3 more".
    static func unnamed(_ members: [String], names: Names) -> String {
        let first = members.prefix(2).map { names($0)?.split(separator: " ").first.map(String.init) ?? $0 }
        return members.count > 2 ? "\(first.joined(separator: ", ")) and \(members.count - 2) more" : first.joined(separator: " and ")
    }

    // MARK: A chat's thread

    static func thread(chat: String, before: Int64?, limit: Int, names: Names) throws -> String {
        try withDb { db in
            var lines: [String] = []
            var sql = """
            SELECT m.ROWID, m.date, m.is_from_me, COALESCE(h.id,''), m.text, m.attributedBody FROM chat c
            JOIN chat_message_join j ON j.chat_id = c.ROWID JOIN message m ON m.ROWID = j.message_id LEFT JOIN handle h ON h.ROWID = m.handle_id
            WHERE c.chat_identifier = ?1
            """
            if before != nil { sql += " AND m.ROWID < ?2" }
            sql += " ORDER BY m.date DESC LIMIT \(limit)"
            var oldest: Int64?
            try Self.query(db, sql, [identifier(of: chat)] + (before.map { [String($0)] } ?? [])) { s in
                let rowid = sqlite3_column_int64(s, 0)
                oldest = rowid
                let who = sqlite3_column_int(s, 2) != 0 ? "me" : (names(text(s, 3)) ?? text(s, 3))
                let body = messageText(s, text: 4, body: 5)
                let files = try attachments(db, message: rowid)
                if body.isEmpty, files.isEmpty { return true }
                var line = "#\(rowid) \(Format.time(date(sqlite3_column_int64(s, 1)))) \(who): \(body)"
                for f in files { line += " [attachment \(f.rowid): \(f.name), \(f.kind), \(ByteCountFormatter.string(fromByteCount: f.bytes, countStyle: .file))]" }
                lines.append(line)
                return true
            }
            if lines.isEmpty { return before == nil ? "No messages in this chat (or no chat \(chat))." : "No older messages." }
            return lines.reversed().joined(separator: "\n") + (lines.count == limit ? "\nOlder: mac_messages_read with before \(oldest!)." : "")
        }
    }

    struct Attachment { let rowid: Int64; let name: String; let kind: String; let bytes: Int64; let path: String }

    static func attachments(_ db: OpaquePointer?, message: Int64) throws -> [Attachment] {
        var out: [Attachment] = []
        try Self.query(db, """
        SELECT a.ROWID, COALESCE(a.transfer_name,''), COALESCE(a.mime_type,''), a.total_bytes, COALESCE(a.filename,'')
        FROM message_attachment_join x JOIN attachment a ON a.ROWID = x.attachment_id WHERE x.message_id = ?1
        """, [String(message)]) { s in
            out.append(Attachment(rowid: sqlite3_column_int64(s, 0), name: text(s, 1), kind: text(s, 2), bytes: sqlite3_column_int64(s, 3), path: text(s, 4)))
            return true
        }
        return out
    }

    /// One attachment for the agent: a photo as a JPEG (1568 px at most, as a window screenshot), a PDF's or a
    /// text file's text; anything else by name only.
    static func attachment(_ rowid: Int64) async throws -> MacToolResult {
        let a: Attachment = try withDb { db in
            var found: Attachment?
            try Self.query(db, "SELECT ROWID, COALESCE(transfer_name,''), COALESCE(mime_type,''), total_bytes, COALESCE(filename,'') FROM attachment WHERE ROWID = ?1", [String(rowid)]) { s in
                found = Attachment(rowid: rowid, name: text(s, 1), kind: text(s, 2), bytes: sqlite3_column_int64(s, 3), path: text(s, 4))
                return false
            }
            guard let found else { throw ToolError("No attachment \(rowid).") }
            return found
        }
        let path = (a.path as NSString).expandingTildeInPath
        guard FileManager.default.fileExists(atPath: path) else { throw ToolError("\(a.name) isn't on this Mac (Messages keeps it in iCloud only).") }
        let ext = (a.name as NSString).pathExtension.lowercased()
        if a.kind.hasPrefix("image/") || ["heic", "jpg", "jpeg", "png", "gif", "tiff"].contains(ext) {
            let out = FileManager.default.temporaryDirectory.appendingPathComponent("lm-attachment-\(UUID().uuidString).jpg")
            defer { try? FileManager.default.removeItem(at: out) }
            _ = try await Process.output("/usr/bin/sips", ["-s", "format", "jpeg", "-Z", "1568", "-s", "formatOptions", "70", path, "--out", out.path], timeout: 20)
            guard let jpeg = try? Data(contentsOf: out), !jpeg.isEmpty else { throw ToolError("Couldn't open the photo \(a.name).") }
            return .jpeg(jpeg, text: "Photo \(a.name)")
        }
        if a.kind == "application/pdf" || ext == "pdf" {
            guard let text = PDFDocument(url: URL(fileURLWithPath: path))?.string, !text.isEmpty else { throw ToolError("\(a.name) has no text to read.") }
            return MacToolResult(text: "\(a.name):\n\(text)")
        }
        if a.kind.hasPrefix("text/"), let text = try? String(contentsOfFile: path, encoding: .utf8) { return MacToolResult(text: "\(a.name):\n\(text)") }
        return MacToolResult(text: "\(a.name) (\(a.kind.isEmpty ? ext : a.kind), \(ByteCountFormatter.string(fromByteCount: a.bytes, countStyle: .file))): KrewBot can open photos, PDFs and text files only.")
    }

    // MARK: Sending

    /// A file goes out from Messages' own attachments folder: from anywhere else it stays "sending" (2026-11-26).
    static func staged(_ file: String) throws -> String {
        guard FileManager.default.fileExists(atPath: (file as NSString).expandingTildeInPath) else { throw ToolError("No file at \(file) on this Mac.") }
        // The real file, links resolved, checked against the forbidden list: that's the one copied.
        let src: URL
        do { src = try SendableFile.check(file) } catch { throw ToolError(error.localizedDescription) }
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Messages/Attachments/KrewBot/\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let dst = dir.appendingPathComponent(src.lastPathComponent)
        try FileManager.default.copyItem(at: src, to: dst)
        // A link put in the way after the check: what was copied isn't the checked file, and isn't sent.
        guard (try? FileManager.default.attributesOfItem(atPath: dst.path)[.type] as? FileAttributeType) == .typeRegular,
              src.resolvingSymlinksInPath() == src else {
            try? FileManager.default.removeItem(at: dir)
            throw ToolError("\(file) changed while it was being sent: try again.")
        }
        return dst.path
    }

    static func send(to: String?, chat: String?, text: String, file: String?) async throws -> String {
        let path = try file.map(staged) ?? ""
        if let chat {
            try await Script.run(sendToChatScript, [chat, text, path])
        } else if let to {
            try await Script.run(sendScript, [to, text, path])
        } else {
            throw ToolError("Say who: `to` or `chat`.")
        }
        return file == nil ? "Sent." : "Sent. Files from KrewBot are new: if it shows \"sending\" for long in Messages, tell the user."
    }

    // MARK: Search (now with the chat each message is in)

    static func search(contact: String?, query: String?, limit: Int, contacts: (String) async -> [String], names: Names) async throws -> String {
        var handles: [String] = []
        if let contact {
            handles = isHandle(contact) ? [contact] : await contacts(contact)
            if handles.isEmpty { return "No contact named “\(contact)” with a phone number or email." }
        }
        let rows = try read(limit: limit, handles: handles, query: query, names: names)
        if rows.isEmpty { return "No messages found." }
        return rows.map { r in
            let who = r.fromMe ? "me" : (names(r.handle) ?? r.handle)
            let place = r.group ? "in \(r.chatName.isEmpty ? "a group" : r.chatName)" : "with \(names(r.handle) ?? r.handle)"
            return "\(Format.time(r.date)) \(place) [\(r.chat)] \(who): \(r.text)"
        }.joined(separator: "\n")
    }

    struct Row { let date: Date; let fromMe: Bool; let handle: String; let text: String; let chat: String; let chatName: String; let group: Bool }

    static func read(limit: Int, handles: [String], query: String?, names: Names) throws -> [Row] {
        try withDb { db in
            // The contact's handles are matched in SQL (emails exactly, phone numbers by their last digits), so
            // older conversations are found too; text in attributedBody can only be searched after decoding.
            let wanted = handles.map(normalize).filter { !$0.isEmpty }
            let handleClause = wanted.isEmpty ? "" : "WHERE (" + wanted.enumerated().map { i, _ in "lower(h.id) LIKE ?\(i + 1)" }.joined(separator: " OR ") + ")"
            let sql = """
            SELECT m.date, m.is_from_me, COALESCE(h.id, ''), m.text, m.attributedBody, COALESCE(c.service_name,'iMessage'), COALESCE(c.chat_identifier,''), COALESCE(c.display_name,''), COALESCE(c.style,45)
            FROM message m LEFT JOIN handle h ON m.handle_id = h.ROWID LEFT JOIN chat_message_join j ON j.message_id = m.ROWID LEFT JOIN chat c ON c.ROWID = j.chat_id
            \(handleClause) ORDER BY m.date DESC LIMIT \(query == nil ? limit * 2 : 20_000)
            """
            var out: [Row] = []
            try Self.query(db, sql, wanted.map { "%" + $0 }) { s in
                let handle = text(s, 2)
                if !wanted.isEmpty, !wanted.contains(normalize(handle)) { return true }
                let body = messageText(s, text: 3, body: 4)
                if body.isEmpty { return true }
                // The words are in the text, or name the person the message is from or to.
                if let q = query, !body.localizedCaseInsensitiveContains(q), names(handle)?.localizedCaseInsensitiveContains(q) != true { return true }
                let group = sqlite3_column_int(s, 8) == 43
                out.append(Row(date: date(sqlite3_column_int64(s, 0)), fromMe: sqlite3_column_int(s, 1) != 0, handle: handle, text: body,
                               chat: chatId(service: text(s, 5), group: group, identifier: text(s, 6)), chatName: text(s, 7), group: group))
                return out.count < limit
            }
            return out.reversed()
        }
    }

    // MARK: chat.db helpers

    static func withDb<T>(_ body: (OpaquePointer?) throws -> T) throws -> T {
        var h: OpaquePointer?
        guard sqlite3_open_v2(dbPath, &h, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { throw ToolError("Can't open Messages: KrewBot needs Full Disk Access.") }
        defer { sqlite3_close(h) }
        return try body(h)
    }

    /// Runs `sql` with text parameters ?1, ?2…; `row` returns false to stop.
    static func query(_ db: OpaquePointer?, _ sql: String, _ params: [String], _ row: (OpaquePointer?) throws -> Bool) throws {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { throw ToolError("Couldn't read Messages: \(String(cString: sqlite3_errmsg(db)))") }
        defer { sqlite3_finalize(stmt) }
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        for (i, p) in params.enumerated() { sqlite3_bind_text(stmt, Int32(i + 1), p, -1, transient) }
        while sqlite3_step(stmt) == SQLITE_ROW { if try !row(stmt) { break } }
    }

    static func handles(_ db: OpaquePointer?, chat: Int64) throws -> [String] {
        var out: [String] = []
        try Self.query(db, "SELECT h.id FROM chat_handle_join x JOIN handle h ON h.ROWID = x.handle_id WHERE x.chat_id = ?1 ORDER BY h.id", [String(chat)]) { s in
            out.append(text(s, 0))
            return true
        }
        return out
    }

    static func text(_ s: OpaquePointer?, _ i: Int32) -> String { sqlite3_column_text(s, i).map { String(cString: $0) } ?? "" }

    /// A message's text: the text column, or decoded from attributedBody; the attachment placeholder removed.
    static func messageText(_ s: OpaquePointer?, text i: Int32, body: Int32) -> String {
        var t = text(s, i)
        if t.isEmpty, let p = sqlite3_column_blob(s, body) { t = attributedBodyText(Data(bytes: p, count: Int(sqlite3_column_bytes(s, body)))) ?? "" }
        return t.replacingOccurrences(of: "\u{FFFC}", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func date(_ raw: Int64) -> Date { MessagesStore.date(raw) }

    /// A phone number or email, rather than a name to look up in Contacts.
    static func isHandle(_ s: String) -> Bool { s.contains("@") || s.filter(\.isNumber).count >= 5 }

    static func normalize(_ handle: String) -> String { MessagesStore.normalize(handle) }

    static func attributedBodyText(_ data: Data) -> String? { MessagesStore.attributedBodyText(data) }
}

// MARK: - Screenshot of a window

enum Screenshot {
    /// The front window of the named app, or of whatever is in front (other than KrewBot).
    static func frontWindow(app: String?, pid: pid_t? = nil, windowID: Int? = nil) async throws -> (Data, String) {
        let me = ProcessInfo.processInfo.processIdentifier
        let list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
        let window = list.first { w in
            guard let owner = w[kCGWindowOwnerPID as String] as? pid_t, owner != me else { return false }
            if let pid {
                guard owner == pid else { return false }
                // A named window may be a floating panel. Never substitute a sibling or another app.
                if let windowID { return w[kCGWindowNumber as String] as? Int == windowID }
                return w[kCGWindowLayer as String] as? Int == 0
            }
            return (w[kCGWindowLayer as String] as? Int) == 0
                && (app.map { ((w[kCGWindowOwnerName as String] as? String) ?? "").localizedCaseInsensitiveContains($0) } ?? true)
        }
        guard let window, let id = window[kCGWindowNumber as String] as? Int else { throw ToolError(app.map { "No open window of \($0)." } ?? "No window to capture.") }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("lm-window-\(UUID().uuidString).jpg")
        defer { try? FileManager.default.removeItem(at: file) }
        _ = try await Process.output("/usr/sbin/screencapture", ["-x", "-o", "-t", "jpg", "-l", String(id), file.path])
        // A model looks at about 1568 px on the long side: send that, not a 5K Retina capture.
        _ = try? await Process.output("/usr/bin/sips", ["-Z", "1568", "-s", "formatOptions", "70", file.path], timeout: 10)
        guard let data = try? Data(contentsOf: file), !data.isEmpty else {
            throw ToolError("Couldn't capture the window. KrewBot needs Screen Recording (System Settings → Privacy & Security).")
        }
        let owner = window[kCGWindowOwnerName as String] as? String ?? "a window"
        let title = window[kCGWindowName as String] as? String
        return (data, title.map { "\(owner): \($0)" } ?? owner)
    }
}

// MARK: - Helpers

struct ToolError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

/// A tool call's arguments.
struct Args {
    let values: [String: JSONValue]
    init(_ values: [String: JSONValue]) { self.values = values }

    func string(_ key: String) throws -> String {
        guard let s = values[key]?.string else { throw ToolError("Missing \(key).") }
        return s
    }
    func optional(_ key: String) -> String? { values[key]?.string }
    /// One site, as "example.com": never every site's cookies at once (an empty site, "*", "com" or "co.uk").
    /// shortcut: a two-letter country's common second levels only, not the whole public suffix list.
    func site() throws -> String {
        let s = try string("site").trimmingCharacters(in: .whitespaces).lowercased()
        let labels = s.split(separator: ".", omittingEmptySubsequences: false)
        let suffixOnly = labels.count == 2 && labels[1].count == 2 && ["co", "com", "org", "net", "gov", "edu", "ac", "ne", "or"].contains(labels[0])
        guard labels.count >= 2, !labels.contains(where: \.isEmpty), !s.contains("*"), !suffixOnly else { throw ToolError("Name one site, e.g. example.com.") }
        return s
    }
    func int(_ key: String) -> Int? { values[key]?.number.map { Int($0) } }
    func bool(_ key: String) -> Bool? { values[key]?.bool }
    func date(_ key: String) throws -> Date {
        let s = try string(key)
        if let d = Format.parse(s) { return d }
        throw ToolError("\(key) isn't an ISO 8601 date: \(s)")
    }
}

enum Format {
    static func parse(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        if let d = f.date(from: s) { return d }
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: s) { return d }
        // A local time with no zone, or a bare date.
        let local = DateFormatter()
        local.locale = Locale(identifier: "en_US_POSIX")
        for format in ["yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd"] {
            local.dateFormat = format
            if let d = local.date(from: s) { return d }
        }
        return nil
    }

    static func time(_ d: Date) -> String {
        let f = ISO8601DateFormatter()
        f.timeZone = .current
        return f.string(from: d)
    }
    static func day(_ d: Date) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = .current
        f.dateFormat = "yyyy-MM-dd"
        return f.string(from: d)
    }
}

enum Script {
    /// Runs an AppleScript with arguments (osascript, off the main thread).
    @discardableResult
    static func run(_ source: String, _ args: [String]) async throws -> String {
        try await Process.output("/usr/bin/osascript", AppleScriptCommand.arguments(source, args))
    }
}

extension Process {
    /**
     Runs a program and returns its standard output; throws with its standard error on failure. Stops it
     after `timeout` seconds, or once `maxLines` lines are read (a broad Spotlight search can run for a minute).
     */
    static func output(_ path: String, _ args: [String], timeout: TimeInterval = 25, maxLines: Int? = nil) async throws -> String {
        try await Task.detached {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: path)
            p.arguments = args
            let out = Pipe(), err = Pipe()
            p.standardOutput = out
            p.standardError = err
            let lock = NSLock()
            var data = Data(), errData = Data(), lines = 0, cut = false
            out.fileHandleForReading.readabilityHandler = { h in
                let chunk = h.availableData
                lock.withLock {
                    guard !cut else { return }
                    data.append(chunk)
                    if let maxLines {
                        lines += chunk.reduce(0) { $1 == 0x0A ? $0 + 1 : $0 }
                        if lines >= maxLines {
                            cut = true
                            p.terminate()
                        }
                    }
                }
            }
            err.fileHandleForReading.readabilityHandler = { h in
                let chunk = h.availableData
                lock.withLock { if errData.count < 64_000 { errData.append(chunk) } }
            }
            try p.run()
            let deadline = DispatchTime.now() + timeout
            let timer = DispatchSource.makeTimerSource()
            var timedOut = false
            timer.schedule(deadline: deadline)
            timer.setEventHandler {
                lock.withLock { timedOut = !cut }
                p.terminate()
            }
            timer.resume()
            p.waitUntilExit()
            timer.cancel()
            out.fileHandleForReading.readabilityHandler = nil
            err.fileHandleForReading.readabilityHandler = nil
            let (o, e, wasCut, late) = lock.withLock { (data, errData, cut, timedOut) }
            if late { throw ToolError("\((path as NSString).lastPathComponent) took too long (over \(Int(timeout))s).") }
            guard p.terminationStatus == 0 || wasCut else {
                let msg = String(decoding: e, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                throw ToolError(msg.isEmpty ? "\((path as NSString).lastPathComponent) failed." : msg)
            }
            return String(decoding: o, as: UTF8.self).trimmingCharacters(in: .newlines)
        }.value
    }
}

/// Names in text for redaction (design §21, "Redaction"): people, places and organisations NaturalLanguage's tagger
/// finds, and the known names (Contacts) that appear as whole words.
enum NameFinder {
    static func names(in texts: [String], known: [String]) -> [String] {
        var found = Set<String>()
        let tagger = NLTagger(tagSchemes: [.nameType])
        let kinds: Set<NLTag> = [.personalName, .placeName, .organizationName]
        for text in texts {
            tagger.string = text
            tagger.enumerateTags(in: text.startIndex..<text.endIndex, unit: .word, scheme: .nameType,
                                 options: [.omitWhitespace, .omitPunctuation, .joinNames]) { tag, range in
                if let tag, kinds.contains(tag) { found.insert(String(text[range])) }
                return true
            }
            let words = Set(text.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init))
            for name in known where !found.contains(name) {
                if name.contains(" ") ? text.contains(name) : words.contains(name) { found.insert(name) }
            }
        }
        return Array(found)
    }
}
