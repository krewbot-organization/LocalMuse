// The Codable types must decode the shared protocol fixtures (design §3), the same files the server's
// TypeBox schemas are tested against.
import XCTest
@testable import LocalMuseCore

final class FixtureTests: XCTestCase {
    static let dir = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("protocol/fixtures")

    func load(_ name: String) throws -> Data { try Data(contentsOf: Self.dir.appendingPathComponent(name)) }

    func testModels() throws {
        let chat = try JSONDecoder().decode(Chat.self, from: load("chat.json"))
        XCTAssertEqual(chat.title, "Trip to Lisbon")
        XCTAssertEqual(chat.modelWait, "queued")
        XCTAssertEqual(chat.kind, .side)
        XCTAssertEqual(chat.preview, "Booked the 9:40 flight; hotel next.")

        let message = try JSONDecoder().decode(Message.self, from: load("message.json"))
        XCTAssertEqual(message.parts.count, 31)
        guard case .card(let training) = message.parts[30], training.card == .training else { return XCTFail("expected a training card") }
        XCTAssertEqual(training.training?.provider, "opencode-free")
        XCTAssertEqual(training.training?.covers, ["texts"])
        guard case .text(let first) = message.parts.first else { return XCTFail() }
        XCTAssertEqual(first.startedAt, 1762534800100)
        guard case .card(let disk) = message.parts[29] else { return XCTFail("expected a Mac permission card") }
        XCTAssertEqual(disk.access?.kind, "full-disk-access")
        guard case .tool(let sent) = message.parts[28] else { return XCTFail("expected a tool part") }
        XCTAssertEqual(sent.changes, true)
        XCTAssertEqual(sent.line, "Sent an email: Friday")
        XCTAssertEqual(sent.endedAt, 1762534803500)
        guard case .card(let fresh) = message.parts[26], fresh.card == .startedFresh else { return XCTFail("expected a started_fresh divider") }
        // What a reply made (2026-12-07): a Space and a file, each its own card.
        guard case .card(let made) = message.parts[27], made.card == .made else { return XCTFail("expected a made card") }
        XCTAssertEqual(made.made, [
            MadeItem(kind: .space, title: "Reading tracker", space: "reading-tracker", created: true),
            MadeItem(kind: .file, title: "packing.pdf", libraryId: "ws:trip/packing.pdf", mime: "application/pdf", created: false),
        ])
        XCTAssertEqual(made.made?[1].libraryItem?.id, "ws:trip/packing.pdf")
        XCTAssertEqual(made.made?[1].libraryItem?.path, "trip/packing.pdf")
        // A friend's answer (2026-11-27): the whole note as text, and its pieces for the message from their assistant.
        guard case .text(let friendNote) = message.parts[24] else { return XCTFail("expected a friend's note") }
        XCTAssertEqual(friendNote.from, "friend")
        XCTAssertEqual(friendNote.friend, FriendNote(label: "Marco", asked: "Is Marco free Thursday?", answer: "He's free after 7.", outcome: .answer))
        guard case .tool(let tool) = message.parts[2] else { return XCTFail("expected a tool part") }
        XCTAssertEqual(tool.status, .awaitingApproval)
        XCTAssertEqual(tool.approvalId, 3)
        guard case .card(let ts) = message.parts[3], ts.card == .tailscaleSignin else { return XCTFail("expected a card") }
        guard case .card(let sk) = message.parts[4] else { return XCTFail("expected a skill card") }
        XCTAssertEqual(sk, CardPart(card: .skillCreated, skill: "trip-packing", undone: true))
        guard case .card(let vr) = message.parts[5] else { return XCTFail("expected a vault request") }
        XCTAssertEqual(vr.vault, VaultRequest(name: "openai-key", kind: .secret, site: "openai.com", reason: "To call the API for your script"))
        XCTAssertEqual(vr.done, false)
        guard case .card(let cr) = message.parts[6] else { return XCTFail("expected a connector request") }
        XCTAssertEqual(cr.connector?.url, "https://notes.example.com/mcp")
        guard case .card(let bc) = message.parts[7], case .card(let lc) = message.parts[8] else { return XCTFail("expected browser cards") }
        XCTAssertEqual(bc.browser?.reason, "Please solve the captcha")
        XCTAssertEqual(bc.browser?.signup, "shop.example.com")
        XCTAssertEqual(bc.browser?.botCheck, true)
        XCTAssertEqual(lc.login?.saved, "shop")
        guard case .card(let ma) = message.parts[9], case .card(let ci) = message.parts[10] else { return XCTFail("expected Mac cards") }
        XCTAssertEqual(ma.access?.kind, "messages")
        XCTAssertEqual(ci.cookies, CookieImportInfo(browser: .chrome, site: "linkedin.com", reason: "To read your inbox", imported: 12))
        guard case .card(let bp) = message.parts[11], bp.card == .browserProfile else { return XCTFail("expected a browser profile card") }
        XCTAssertEqual(bp.profile?.profiles.map(\.name), ["Work", "Personal"])
        XCTAssertEqual(bp.profile?.profiles.first?.email, "lee@example.com")
        XCTAssertEqual(bp.profile?.chosen, "Work")
        guard case .card(let ba) = message.parts[12], ba.card == .browserAccess else { return XCTFail("expected a Chrome access card") }
        XCTAssertEqual(ba.chrome, ChromeAccessInfo(problem: "debugging-off", outcome: "retry"))
        guard case .card(let su) = message.parts[13] else { return XCTFail("expected a setup card") }
        XCTAssertEqual(su.setup, SetupCardInfo(what: .google, reason: "So I can keep an eye on your mail and calendar"))
        XCTAssertEqual(su.setup?.connectionIds, ["gmail", "google_calendar"], "an older Google card is Gmail and Calendar")
        guard case .card(let st) = message.parts[14], st.card == .stuck else { return XCTFail("expected a stuck card") }
        XCTAssertEqual(st.stuck, StuckInfo(on: "Bash: npm install"))
        // A notice without an action (as older servers send it), and a new device's with Remove.
        guard case .card(let plain) = message.parts[15], case .card(let added) = message.parts[16] else { return XCTFail("expected notices") }
        XCTAssertEqual(plain.notice, NoticeInfo(text: "Wrong passcode on Lee's iPhone (1 in a row).", level: .warning))
        XCTAssertNil(plain.notice?.action)
        XCTAssertEqual(added.notice?.action, NoticeInfo.Action(kind: .removeDevice, deviceId: "0mh8x2k1d0abcdefghijkl"))
        XCTAssertEqual(added.notice?.level, .info)
        guard case .card(let drive) = message.parts[17] else { return XCTFail("expected a connection card") }
        XCTAssertEqual(drive.setup, SetupCardInfo(what: .connection, reason: "So I can read and create files in your Drive", connections: ["google_drive"]))
        XCTAssertEqual(drive.setup?.connectionIds, ["google_drive"])
        guard case .card(let pick) = message.parts[18], pick.card == .browserProfile else { return XCTFail("expected a profile pick card") }
        XCTAssertEqual(pick.profile?.pick, true)
        guard case .card(let viaComposio) = message.parts[19] else { return XCTFail("expected a Composio connector request") }
        XCTAssertEqual(viaComposio.connector?.action, .composio)
        guard case .card(let np) = message.parts[20] else { return XCTFail("expected a new-password card") }
        XCTAssertEqual(np.login, LoginCardInfo(browserId: "b1", site: "shop.example.com", saved: "shop", newPassword: true, current: true, rejected: "Use at least 12 characters"))
        XCTAssertEqual(pick.profile?.chosen, "Work, Personal")
        guard case .card(let br) = message.parts[21], br.card == .bugReport else { return XCTFail("expected a bug report card") }
        XCTAssertEqual(br.bugReport, BugReportInfo(problem: "chrome-connect-failed", summary: "Connecting to Chrome failed three times.", reference: "R-7F3K2A9C"))
        guard case .card(let free) = message.parts[22], free.card == .freeLimit else { return XCTFail("expected a free-limit card") }
        // Refused again after the time given had passed (2026-12-22): no time, "maybe not until tomorrow".
        XCTAssertEqual(free.limit?.overdue, true)
        XCTAssertNil(free.limit?.resetsAt)
        guard case .card(let limit) = message.parts[23], limit.card == .modelLimit else { return XCTFail("expected a model-limit card") }
        XCTAssertEqual(limit.limit, ModelLimitInfo(provider: "ChatGPT plan", kind: "usage", resetsAt: 1796011200000))
        guard case .card(let task) = message.parts[25], task.card == .scheduleChanged else { return XCTFail("expected a schedule card (#21)") }
        XCTAssertEqual(task.schedule?.prompt, "Summarize unread email and today's calendar.")
        XCTAssertEqual(task.schedule?.runs.count, 3)
        XCTAssertEqual(task.schedule?.change, .created)
        let mail = try JSONDecoder().decode(SetupCardInfo.self, from: Data(#"{"what":"connection","connections":["imap"],"provider":"icloud","reason":"r"}"#.utf8))
        XCTAssertEqual(mail, SetupCardInfo(what: .connection, reason: "r", connections: ["imap"], provider: "icloud"))
        let laterNotice = try JSONDecoder().decode(NoticeInfo.self, from: Data(#"{"text":"t","level":"info","action":{"kind":"later"}}"#.utf8))
        XCTAssertNil(laterNotice.action, "an action kind this app doesn't know is dropped")
        let future = try JSONDecoder().decode(Part.self, from: Data(#"{"type":"card","card":"from_the_future"}"#.utf8))
        guard case .unknown = future else { return XCTFail("an unknown card kind is skipped") }
        XCTAssertEqual(message.text, "I checked your calendar." + friendNote.text)

        let err = try JSONDecoder().decode(Message.self, from: load("message-error.json"))
        XCTAssertEqual(err.status, .error)
        XCTAssertNotNil(err.error)

        XCTAssertEqual(try JSONDecoder().decode(Approval.self, from: load("approval.json")).action, "git push origin main")
        let expired = try JSONDecoder().decode(Approval.self, from: load("approval-expired.json"))
        XCTAssertEqual(expired.status, .expired)
        XCTAssertEqual(expired.expiredReason, "the page was closed")
        XCTAssertEqual(expired.offersRetry, true, "its page closed: the card offers Try again")
        // A hosted assistant's guest device: its role and Apple email, for the owner's Devices list.
        var guest = try JSONDecoder().decode(Device.self, from: load("device.json"))
        XCTAssertEqual(guest.platform, .iphone)
        XCTAssertEqual(guest.role, "guest")
        XCTAssertEqual(guest.joinedVia, "invite")
        XCTAssertTrue(guest.isGuest)
        XCTAssertEqual(guest.emailText, "alex@example.com")
        guest.emailPrivate = true
        XCTAssertEqual(guest.emailText, "Private email (via Apple)")
        guest.role = "owner"
        XCTAssertFalse(guest.isGuest, "the role wins over an older server's `shared`")
        guest.role = nil
        XCTAssertTrue(guest.isGuest, "a server from before invites says `shared`")
        guest.shared = nil
        XCTAssertFalse(guest.isGuest, "self-hosted: every device is equal")
        let info = try JSONDecoder().decode(ServerInfo.self, from: load("server-info.json"))
        XCTAssertEqual(info.tailscale.state, .running)
        XCTAssertEqual(info.userName, "Alex")
        XCTAssertEqual(info.appearance, AppearanceInfo(theme: .system, avatarColor: "ocean"))
        XCTAssertEqual(info.model.status, .ok)
        XCTAssertEqual(info.model.model, "claude-opus-5-5")
        XCTAssertEqual(info.model.voiceModel, "claude-sonnet-5-5")
        XCTAssertEqual(info.checkIn.everyHours, 2)
        XCTAssertEqual(info.webSearch.service, "Anthropic web search")
        XCTAssertEqual(info.hosted, false)
        XCTAssertEqual(info.size, "plus", "the Machine's size")
        XCTAssertEqual(info.alpha?.map(\.id), ["friends"])
        XCTAssertEqual(info.alpha?.first?.enabled, false)
        XCTAssertEqual(info.macLocked, true, "the Mac's screen is locked")
        XCTAssertEqual(info.power, PowerInfo(keepAwake: false, keepDiskAwake: false))
        // The model on the Mac: the tested list, the pick for this Mac, the download.
        let local = try XCTUnwrap(info.localModel)
        XCTAssertTrue(local.available)
        XCTAssertEqual(local.model(nil)?.name, "Gemma 4 26B", "none chosen: the recommended one")
        XCTAssertNil(local.offeredPick, "Recommended takes a changed pick itself: nothing offered with Switch")
        XCTAssertEqual(local.currentMode, .recommended)
        XCTAssertEqual(local.runningLine, "Using Gemma 4 26B · 64K context")
        XCTAssertEqual(local.upgradeLine, "Updating to Muse Glimmer 30B · downloading 3.0 of 17.6 GB")
        // A server from before the modes: no mode (today's list), its changed pick offered with Switch.
        var before = try XCTUnwrap((try JSONSerialization.jsonObject(with: load("server-info.json")) as? [String: Any])?["localModel"] as? [String: Any])
        before.removeValue(forKey: "mode")
        before.removeValue(forKey: "upgrade")
        before["newRecommended"] = "gemma-4-26b-a4b"
        let older = try JSONDecoder().decode(LocalModelInfo.self, from: JSONSerialization.data(withJSONObject: before))
        XCTAssertNil(older.currentMode)
        XCTAssertEqual(older.offeredPick?.name, "Gemma 4 26B", "a changed pick, offered with Switch")
        // A mode from a newer server: not one this app knows, so the list as before.
        before["mode"] = "someday"
        XCTAssertNil(try JSONDecoder().decode(LocalModelInfo.self, from: JSONSerialization.data(withJSONObject: before)).currentMode)
        XCTAssertEqual(local.models.map(\.fits), [true, true, true, false])
        XCTAssertEqual(local.models.map(\.advised), [true, true, false, false])
        XCTAssertEqual(local.models[2].note, "Slower on this Mac")
        XCTAssertTrue(local.isPreparing)
        XCTAssertEqual(local.downloadLine, "Downloading Gemma 4 26B · 6.2 of 14.4 GB · about 12 min")
        // The Mac's permissions; a state from a newer server reads as unknown.
        let perms = try JSONDecoder().decode([String: MacPermissionsResult].self,
                                             from: JSONSerialization.data(withJSONObject: ["r": (JSONSerialization.jsonObject(with: load("results.json")) as! [String: Any])["mac.permissions"]!]))["r"]!
        XCTAssertEqual(perms.permissions.map(\.state), [.on, .notAsked, .unknown, .asks, .off])
        XCTAssertEqual(perms.permissions[1].canRequest, true)
        XCTAssertEqual(perms.permissions[4].canToggle, true)
        XCTAssertTrue(perms.permissions.allSatisfy { !$0.howTo.isEmpty })
        XCTAssertEqual(try JSONDecoder().decode(MacPermission.State.self, from: Data(#""someday""#.utf8)), .unknown)
        // A snapshot cached before `hosted` existed still decodes (missing = not hosted).
        var old = try JSONSerialization.jsonObject(with: load("server-info.json")) as! [String: Any]
        old.removeValue(forKey: "hosted")
        let oldInfo = try JSONDecoder().decode(ServerInfo.self, from: JSONSerialization.data(withJSONObject: old))
        XCTAssertNil(oldInfo.hosted)

        let hits = try JSONDecoder().decode([SearchHit].self, from: load("search-hits.json"))
        guard case .chat(let chatHit) = hits[0], case .library(let file) = hits[1], case .feed(let post) = hits[2], case .tracking(let item) = hits[3] else {
            return XCTFail("expected chat, library, feed and tracking hits")
        }
        XCTAssertEqual(post.sourceType, .gmail)
        XCTAssertEqual(chatHit.chatTitle, "Vendors")
        XCTAssertEqual(file.source, .workspace)
        XCTAssertTrue(item.urgent)

        // A recurring schedule's skip dates (school breaks, holidays) reach the app; the Schedules row shows them.
        let rawResults = try JSONSerialization.jsonObject(with: load("results.json")) as! [String: Any]
        let paused = try JSONDecoder().decode(ScheduleResult.self, from: JSONSerialization.data(withJSONObject: rawResults["schedules.setPaused"]!)).schedule
        XCTAssertEqual(paused.when, .cron("0 8 * * 1-5", skip: ["2026-12-24", "2026-12-28/2027-01-01"]))
        let reencoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(paused.when)) as! [String: Any]
        XCTAssertEqual(reencoded["skip"] as? [String], ["2026-12-24", "2026-12-28/2027-01-01"])

        let schedules = try JSONDecoder().decode([Schedule].self, from: load("schedules.json"))
        XCTAssertEqual(schedules.map(\.when), [.at("2026-11-08T09:30"), .cron("0 8 * * 1-5")])
        XCTAssertEqual(schedules[1].kind, .task)
        XCTAssertEqual(schedules[1].lastResult, "no change")
        XCTAssertEqual(schedules[1].agentChange, .changed)
        XCTAssertNil(schedules[0].agentChange)
        XCTAssertEqual(try JSONDecoder().decode(TrackingItem.self, from: load("tracking-item.json")).state, .open)
        XCTAssertEqual(try JSONDecoder().decode(Account.self, from: load("account.json")).status, .needsReconnect)
        let library = try JSONDecoder().decode([LocalMuseCore.LibraryItem].self, from: load("library-items.json"))
        XCTAssertEqual(library[1].kind, .image)
        let feed = try JSONDecoder().decode([FeedPost].self, from: load("feed-posts.json"))
        XCTAssertEqual(feed[0].sourceType, .gmail)
        XCTAssertTrue(feed[0].isUpdated)
        XCTAssertEqual(feed[1].status, .hidden)
        let web = try XCTUnwrap(feed.first { $0.sourceType == .web })
        XCTAssertEqual(web.searchQuery, "humanoid robot deployments this week")
    }

    /// The param structs encode exactly the shared params fixture (which the server validates against its
    /// schemas), so a renamed or mistyped field fails here rather than at runtime.
    func testParams() throws {
        let fixture = try JSONSerialization.jsonObject(with: load("params.json")) as! [String: Any]
        let M = "0mh8x2k1f0abcdefghijkl", C = "0mh8x2k1a0abcdefghijkl", S = "0mh8x2k1d0abcdefghijkl"
        let cases: [(String, any Encodable)] = [
            ("chats.markRead", MarkReadParams(chatId: C, through: "0mh8x2k1b0abcdefghijkl")),
            ("chats.create", TitleParams(title: "Trip")),
            ("migration.cloud.start", CloudMoveStartParams(maxDevices: MaxDevices(mac: 2, mobile: 2), oh: "Hq4b0cM7m1Zr2T0n7oB6m5fS9pXgYc3E1wK8dL4uJ2A",
                                                            storageQuotaBytes: 10_737_418_240)),
            ("migration.cloud.answer", AccountAnswer(status: 202, body: ["request": .string("6f1c2b9e-4d3a-4f5e-8a7b-1c2d3e4f5a6b"),
                                                                        "secret": .string("c2VjcmV0")])),
            ("chats.archive", ArchiveParams(chatId: C, archived: true)),
            ("chats.startFresh", EmptyParams()),
            ("messages.list", MessagesParams(chatId: C, before: M, limit: 50)),
            ("session.ongoingWork", WorkParams(address: nil)),
            ("messages.activity", ActivityParams(messageId: "m1", address: nil)),
            ("messages.send", SendParams(chatId: C, text: "Hi", attachmentIds: [], timeZone: "Europe/Rome")),
            ("approvals.decide", DecideParams(id: 4, decision: "approve", passcode: nil, fullAccess: nil, always: true)),
            ("approvals.withdraw", WithdrawParams(id: 4, answerId: "6f1c2b9e-4d3a-4f5e-8a7b-1c2d3e4f5a6b")),
            ("always.backToAsk", BackToAskParams(kind: "delete-files", scope: "~/Downloads")),
            ("schedules.runs", RunsParams(id: S, before: "0mh8x2k1x0abcdefghijkl", limit: 30)),
            ("schedules.setPaused", PausedParams(id: S, paused: true)),
            ("tracking.setDone", DoneParams(id: S, done: true)),
            ("tracking.answerNotice", AnswerNoticeParams(id: "0mh8x2k1d0abcdefghijkl", noticeId: "0mh8x2k1n0abcdefghijkl", mine: false)),
            ("tracking.answerTidy", AnswerTidyParams(kind: "weekly", close: ["0mh8x2k1d0abcdefghijkl"], keep: ["0mh8x2k1e0abcdefghijkl"])),
            ("tracking.snooze", SnoozeParams(id: S, until: 1_762_621_200_000)),
            ("skills.setEnabled", SkillToggle(name: "weekly-report", enabled: false)),
            ("vault.set", VaultSave(name: "shop", kind: .login, site: "shop.example.com", username: "lee", password: "hunter2-pass", messageId: M)),
            ("connectors.add", ConnectorAdd(url: "https://notes.example.com/mcp", name: "Notes", messageId: M)),
            ("connectors.setEnabled", ConnectorToggle(id: S, enabled: false)),
            ("connectors.setToolAllowed", ConnectorToolToggle(id: S, tool: "search", allowed: true)),
            ("connectors.setPermission", ConnectorPermissionParams(id: S, tool: "create_issue", permission: .deny)),
            ("apps.directory", ["query": "notes"]),
            ("apps.logo", ["key": "0f3c9a1b2c3d4e5f60718293a4b5c6d7"]),
            ("apps.connect", AppConnectParams(id: "airtable", values: ["generic_api_key": "pat_example"], messageId: "0mh8x2k1f0abcdefghijkl")),
            ("connectors.addAccount", AppConnectParams(id: "0mh8x2k1d0abcdefghijkl", values: nil, messageId: "0mh8x2k1f0abcdefghijkl")),
            ("apps.setComposioKey", ComposioKeyParams(key: "ak_example_composio")),
            ("connections.setPermission", ConnectionPermissionParams(id: "imap", permission: "send", value: .deny)),
            ("connections.setEnabled", ConnectorToggle(id: "apple_calendar", enabled: true)),
            ("connections.removeAccount", ConnectionAccountParams(id: "imap", accountId: "0mh8x2k1j0abcdefghijkl", passcode: "1234")),
            ("connections.disconnect", IdPass(id: "apple_reminders", passcode: nil)),
            ("accounts.connectMail", MailConnectParams(email: "me@icloud.com", password: "abcd-efgh-ijkl-mnop", preset: "icloud", servers: nil, username: nil)),
            ("ideas.list", EmptyParams()),
            ("ideas.start", IdeaStartParams(id: "catalog:inbox-plan", skipParts: [1])),
            ("ideas.feedback", IdeaFeedbackParams(id: "idea_0mw7idea01abcdefghijkl", feedback: .more)),
            ("ideas.dismiss", IdeaDismissParams(id: "idea_0mw7idea01abcdefghijkl", reason: .tooSpecific, text: "I only follow Inter")),
            ("spaces.saveState", SpaceStateParams(name: "reading-list", state: #"{"done":["b2"]}"#)),
            ("spaces.setPinned", SpacePinParams(name: "reading-list", pinned: true)),
            ("friends.useInvite", FriendInviteParams(link: "krewbot://friend?a=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&k=e30&t=x.y.z&s=secret&r=wss%3A%2F%2Frelay.example&n=Muse")),
            ("friends.rename", FriendRenameParams(friendId: "3f2a9c", name: "Marco R.")),
            ("settings.suggestAssistantName", SuggestNameParams(avoid: ["Juno", "Ada"])),
            ("friends.remove", FriendIdParams(friendId: "3f2a9c")),
            ("friends.invites", EmptyParams()),
            ("friends.cancelInvite", FriendInviteIdParams(id: "friend:7d1f0c2e-0000-4000-8000-000000000001")),
            ("friends.ask", FriendAskParams(friendId: "3f2a9c", message: "Is Marco free Thursday evening?")),
            ("friends.conversations", FriendIdParams(friendId: "3f2a9c")),
            ("friends.setSharing", FriendSharingParams(friendId: "3f2a9c", sharing: FriendSharing(
                mode: .onRequest, calendar: .freeBusy, spaces: ["trips"], note: "Happy to share plans", rules: "Nothing about work"))),
            ("friends.messages", FriendMessagesParams(friendId: "3f2a9c", conversationId: "c0ffee00c0ffee00", before: nil, limit: 50)),
            ("friends.list", EmptyParams()),
            ("friends.createInvite", FriendLabelParams(label: "Marco")),
            ("browser.input", BrowserInput(id: "b1", kind: .click, x: 640, y: 400)),
            ("browser.watch", WatchBrowser(id: "b1", video: .init(width: 1170), pausable: true)),
            ("browser.login", BrowserLogin(messageId: M, username: "lee", password: "hunter2-pass", saveAs: "shop-example-com")),
            ("browser.chooseProfile", ChooseBrowserProfile(messageId: M, profiles: ["Profile 2", "Default"])),
            ("browser.answerSiteLogin", AnswerSiteLogin(messageId: M, browser: .chrome, profile: "Profile 4", always: true)),
            ("browser.access", BrowserAccessParams(messageId: M, action: "retry")),
            ("browser.importCookies", ImportCookies(messageId: M, browser: .chrome, site: "linkedin.com", cookies: [
                Cookie(name: "li_at", value: "v", domain: ".linkedin.com", path: "/", expires: 1_800_000_000, httpOnly: true, secure: true, sameSite: .none),
            ])),
            ("cua.control", DesktopControl(action: "status")),
            ("mac.register", MacRegister(tools: ["mac_contacts_search", "mac_messages_search", "mac_message_send"], messageId: M)),
            ("mac.result", MacResultParams(callId: "k3j2h1g0f9e8", text: "Lee Park <lee@example.com>", isError: nil, image: nil)),
            ("mac.access", ["messageId": M, "action": "remind"]),
            ("mac.setLocked", ["locked": true]),
            ("settings.setModel", ModelParams(provider: "claude-subscription", token: "sk-ant-oat01-example-token", model: "claude-opus-5-5", fastModel: nil, voiceModel: "claude-sonnet-5-5", passcode: nil)),
            ("settings.signIn.start", SignInStartParams(provider: "chatgpt-subscription", here: false, passcode: nil)),
            ("settings.signIn.status", ["id": "k3J9xQ2mPz7a"]),
            ("settings.signIn.code", ["id": "k3J9xQ2mPz7a", "code": "Xy12AbCd#state34"]),
            ("settings.signIn.cancel", ["id": "k3J9xQ2mPz7a"]),
            ("settings.signIn.detect", EmptyParams()),
            ("settings.listModels", ["provider": "opencode-free"]),
            ("settings.modelHosting", ["provider": "openrouter", "model": "deepseek/deepseek-chat-v3.1"]),
            ("settings.setFullAccess", FullAccessParams(enabled: true, passcode: "2468")),
            ("settings.setPower", PowerParams(keepAwake: true, keepDiskAwake: nil)),
            ("localModel.delete", ["id": "qwen-3.5-9b"]),
            ("localModel.setKeepLoaded", ["on": false]),
            ("localModel.setContext", ["tokens": 49152]),
            ("localModel.setServer", ModelServerParams(url: "http://ollama:11434", key: "sk-local-example")),
            ("server.erase", EraseParams(confirm: "erase")),
            ("passcode.set", PasscodeSetParams(code: "2468", current: "1357")),
            ("settings.undo", ["messageId": M]),
            ("secrets.submit", SecretParams(messageId: M, value: "abcd-efgh-ijkl-mnop", confirmServers: true, passcode: nil)),
            ("settings.setSearchKey", SearchKeyParams(service: "tavily", key: "tvly-example")),
            ("settings.setProactive", EnabledParams(enabled: false)),
            ("messages.tapped", ["messageId": "m1"]),
            ("messages.takeUnaskedCounts", UnaskedCountsParams(since: 1_700_000_000_000)),
            ("settings.setCheckIn", CheckInParams(enabled: true, startHour: 7, endHour: 22, everyHours: 2)),
            ("tailscale.login", AuthKeyParams(authKey: "tskey-auth-example")),
            ("tailscale.setEnabled", EnabledParams(enabled: true)),
            ("relay.enroll", RelayEnrollParams(publicJwk: PublicJWK(x: "4ntVx-5Sn7s2PyuEuH4KCxWBhPXGOGkVnvHMrYDDuA8", y: "eYJX807jRxncjdE3CvZWlvW1Dd7CuhOdNPFk1Nb191s"),
                                               proof: Self.enrollProof)),
            ("cards.retry", ["messageId": M]),
            ("devices.setPushToken", PushTokenParams(token: String(repeating: "ab", count: 32), environment: .production, topic: "com.example.krewbot")),
        ]
        for (method, params) in cases {
            let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as! NSDictionary
            let expected = try XCTUnwrap(fixture[method] as? NSDictionary, method)
            XCTAssertEqual(encoded, expected, method)
        }
    }

    /// Every method's result fixture decodes with the type its API wrapper uses. A method missing here fails.
    func testWorkerQuestion() throws {
        let raw = try JSONSerialization.jsonObject(with: load("results.json")) as! [String: Any]
        let data = try JSONSerialization.data(withJSONObject: XCTUnwrap(raw["workers.list"]))
        let workers = try JSONDecoder().decode(WorkersResult.self, from: data).workers
        let question = try XCTUnwrap(workers.first?.question)
        XCTAssertEqual(question.id, "0mh8x2k1q0abcdefghijkl")
        XCTAssertEqual(question.kind, "card")
        XCTAssertEqual(question.expiresAt, 1762536600000)
        XCTAssertNil(workers.last?.question)
    }

    func testToDoSaysItIsGroupedAndWhatToAskAbout() throws {
        let raw = try JSONSerialization.jsonObject(with: load("results.json")) as! [String: Any]
        let list = try JSONDecoder().decode(TrackingListResult.self, from: JSONSerialization.data(withJSONObject: XCTUnwrap(raw["tracking.list"])))
        XCTAssertEqual(list.groups, true)
        XCTAssertEqual(list.tidy, TrackingTidy(kind: .weekly, itemIds: ["0mh8x2k1i0abcdefghijkl"]))
        // A server from before this.
        let old = try JSONDecoder().decode(TrackingListResult.self, from: Data(#"{"items":[]}"#.utf8))
        XCTAssertNil(old.groups)
        XCTAssertNil(old.tidy)
    }

    func testResults() throws {
        let raw = try JSONSerialization.jsonObject(with: load("results.json")) as! [String: Any]
        func decode<T: Decodable>(_: T.Type) -> (Data) throws -> Void { { _ = try JSONDecoder().decode(T.self, from: $0) } }
        let types: [String: (Data) throws -> Void] = [
            "server.info": decode(ServerInfo.self),
            "sync.since": decode(SyncResult.self),
            "chats.list": decode(ChatsResult.self),
            "chats.create": decode(ChatResult.self),
            "chats.rename": decode(ChatResult.self),
            "chats.archive": decode(ChatResult.self),
            "chats.delete": decode(OkResult.self),
            "chats.startFresh": decode(OkResult.self),
            "chats.markRead": decode(ChatResult.self),
            "workers.list": decode(WorkersResult.self),
            "workers.stop": decode(OkResult.self),
            "workers.watch": decode(OkResult.self),
            "cards.decline": decode(MessageResult.self),
            "cards.retry": decode(MessageResult.self),
            "bugReport.send": decode(MessageResult.self),
            "bugReport.preview": decode(BugReportPreviewResult.self),
            "settings.setBugReports": decode(InfoResult.self),
            "settings.setAlpha": decode(InfoResult.self),
            "messages.list": decode(MessagesResult.self),
            "messages.send": decode(MessageResult.self),
            "session.ongoingWork": decode(OngoingWork.self),
            "messages.activity": decode(ActivityResult.self),
            "turn.cancel": decode(CancelResult.self),
            "search.query": decode(HitsResult.self),
            "approvals.list": decode(ApprovalsResult.self),
            "approvals.decide": decode(ApprovalResult.self),
            "approvals.withdraw": decode(ApprovalResult.self),
            "approvals.retry": decode(ApprovalResult.self),
            "schedules.list": decode(SchedulesResult.self),
            "schedules.runs": decode(RunsResult.self),
            "schedules.setPaused": decode(ScheduleResult.self),
            "schedules.delete": decode(OkResult.self),
            "schedules.runNow": decode(OkResult.self),
            "schedules.markSeen": decode(ScheduleResult.self),
            "tracking.list": decode(TrackingListResult.self),
            "tracking.closed": decode(TrackingItemsResult.self),
            "tracking.answerNotice": decode(TrackingItemResult.self),
            "tracking.answerTidy": decode(TrackingItemsResult.self),
            "tracking.setDone": decode(TrackingItemResult.self),
            "tracking.snooze": decode(TrackingItemResult.self),
            "tracking.dismiss": decode(TrackingItemResult.self),
            "promises.list": decode(PromisesResult.self),
            "promises.setFinding": decode(PromisesResult.self),
            "training.answer": decode(MessageResult.self),
            "training.state": decode(TrainingState.self),
            "training.set": decode(TrainingState.self),
            "promises.setDone": decode(PromiseResult.self),
            "promises.remove": decode(PromiseResult.self),
            "feed.list": decode(FeedResult.self),
            "feed.markSeen": decode(FeedSeenResult.self),
            "feed.hide": decode(FeedPostResult.self),
            "feed.lessLikeThis": decode(FeedPostResult.self),
            "feed.track": decode(FeedTrackResult.self),
            "feed.interests": decode(FeedInterestsResult.self),
            "feed.addInterest": decode(FeedInterestsResult.self),
            "feed.removeInterest": decode(FeedInterestsResult.self),
            "ideas.list": decode(IdeasResult.self),
            "ideas.start": decode(IdeaStartResult.self),
            "ideas.feedback": decode(IdeaResult.self),
            "ideas.dismiss": decode(IdeaResult.self),
            "accounts.list": decode(AccountsResult.self),
            "accounts.remove": decode(OkResult.self),
            "accounts.connectMail": decode(AccountResult.self),
            "spaces.list": decode(SpacesResult.self),
            "spaces.get": decode(SpacePage.self),
            "spaces.saveState": decode(SpaceResult.self),
            "spaces.setPinned": decode(SpaceResult.self),
            "spaces.delete": decode(OkResult.self),
            "friends.list": decode(FriendsResult.self),
            "friends.createInvite": decode(FriendInvite.self),
            "friends.useInvite": decode(FriendResult.self),
            "friends.rename": decode(FriendResult.self),
            "friends.remove": decode(OkResult.self),
            "friends.invites": decode(FriendInvitesResult.self),
            "friends.cancelInvite": decode(OkResult.self),
            "friends.ask": decode(FriendConversationResult.self),
            "friends.conversations": decode(FriendConversationsResult.self),
            "friends.setSharing": decode(FriendResult.self),
            "friends.messages": decode(FriendMessagesResult.self),
            "library.list": decode(LibraryResult.self),
            "library.delete": decode(OkResult.self),
            "devices.list": decode(DevicesResult.self),
            "devices.opened": decode(OkResult.self),
            "devices.remove": decode(OkResult.self),
            "devices.setPushToken": decode(OkResult.self),
            // Set from the server's own command line (`krewbot push`), not the apps.
            "push.setKey": decode(OkResult.self),
            "settings.setMetricsToken": decode(OkResult.self),
            "push.test": decode(PushTestResult.self),
            "server.erase": decode(OkResult.self),
            "always.list": decode(AlwaysResult.self),
            "always.backToAsk": decode(AlwaysResult.self),
            "pairing.create": decode(PairingCode.self),
            "settings.setModel": decode(InfoResult.self),
            "settings.signIn.start": decode(SignInStarted.self),
            "settings.signIn.status": decode(SignInStateResult.self),
            "settings.signIn.code": decode(SignInStateResult.self),
            "settings.signIn.cancel": decode(OkResult.self),
            "settings.signIn.detect": decode(SignInsFound.self),
            "settings.listModels": decode(ModelsResult.self),
            "usage.get": decode(UsageInfo.self),
            "settings.modelHosting": decode(ModelHostingResult.self),
            "settings.setAssistantName": decode(InfoResult.self),
            "settings.suggestAssistantName": decode(SuggestedNameResult.self),
            "settings.setUserName": decode(InfoResult.self),
            "settings.setAppearance": decode(InfoResult.self),
            "settings.setVoice": decode(InfoResult.self),
            "settings.setBrowser": decode(InfoResult.self),
            "settings.setFullAccess": decode(InfoResult.self),
            "settings.setShareConversations": decode(InfoResult.self),
            "system.willSleep": decode(OkResult.self),
            "system.didWake": decode(OkResult.self),
            "mac.setLocked": decode(OkResult.self),
            "settings.setPower": decode(InfoResult.self),
            "localModel.delete": decode(InfoResult.self),
            "localModel.setKeepLoaded": decode(InfoResult.self),
            "localModel.setContext": decode(InfoResult.self),
            "localModel.setServer": decode(InfoResult.self),
            "passcode.set": decode(InfoResult.self),
            "passcode.clear": decode(InfoResult.self),
            "passcode.reset": decode(InfoResult.self),
            "passcode.verify": decode(OkResult.self),
            "settings.undo": decode(InfoResult.self),
            "secrets.submit": decode(MessageResult.self),
            "setup.finish": decode(InfoResult.self),
            "migration.status": decode(MigrationStatus.self),
            "migration.connectCredentials": decode(MovedCredentials.self),
            "migration.cloud.start": decode(CloudMoveStep.self),
            "migration.cloud.cancel": decode(CloudMoveStep.self),
            "migration.cloud.answer": decode(CloudMoveStep.self),
            "settings.setCheckIn": decode(InfoResult.self),
            "settings.setProactive": decode(InfoResult.self),
            "messages.tapped": decode(OkResult.self),
            "messages.takeUnaskedCounts": decode(UnaskedCounts.self),
            "settings.setSearchKey": decode(InfoResult.self),
            "skills.list": decode(SkillsResult.self),
            "skills.setEnabled": decode(SkillsResult.self),
            "skills.remove": decode(SkillsResult.self),
            "skills.undo": decode(MessageResult.self),
            "vault.list": decode(VaultResult.self),
            "connectors.list": decode(ConnectorsResult.self),
            "connections.list": decode(ConnectionsResult.self),
            "connections.setPermission": decode(ConnectionResult.self),
            "connections.setEnabled": decode(ConnectionResult.self),
            "connections.removeAccount": decode(ConnectionResult.self),
            "connections.disconnect": decode(ConnectionResult.self),
            "browsers.list": decode(BrowsersResult.self),
            "browser.watch": decode(WatchBrowserResult.self),
            "browser.unwatch": decode(OkResult.self),
            "browser.takeOver": decode(BrowserResult.self),
            "browser.handBack": decode(BrowserResult.self),
            "browser.input": decode(BrowserInputResult.self),
            "browser.close": decode(OkResult.self),
            "browser.login": decode(MessageResult.self),
            "browser.chooseProfile": decode(MessageResult.self),
            "browser.answerSiteLogin": decode(MessageResult.self),
            "browser.access": decode(MessageResult.self),
            "browser.importCookies": decode(ImportCookiesResult.self),
            "cua.control": decode(DesktopState.self),
            "mac.register": decode(OkResult.self),
            "mac.result": decode(OkResult.self),
            "mac.permissions": decode(MacPermissionsResult.self),
            "mac.access": decode(MessageResult.self),
            "connectors.add": decode(ConnectorSignIn.self),
            "connectors.signIn": decode(ConnectorSignIn.self),
            "connectors.addAccount": decode(AppConnectResult.self),
            "connectors.completeSignIn": decode(ConnectorResult.self),
            "connectors.setEnabled": decode(ConnectorResult.self),
            "connectors.setToolAllowed": decode(ConnectorResult.self),
            "connectors.setPermission": decode(ConnectorResult.self),
            "connectors.setMac": decode(ConnectorResult.self),
            "apps.directory": decode(DirectoryResult.self),
            "apps.logo": decode(LogoResult.self),
            "apps.connect": decode(AppConnectResult.self),
            "apps.setComposioKey": decode(InfoResult.self),
            "apps.setUpComposio": decode(AuthUrlResult.self),
            "apps.signOutComposio": decode(InfoResult.self),
            "connectors.remove": decode(OkResult.self),
            "vault.set": decode(VaultResult.self),
            "vault.remove": decode(VaultResult.self),
            "memory.get": decode(MemoryPageInfo.self),
            "memory.set": decode(MemoryPageInfo.self),
            "memory.undo": decode(MemoryPageInfo.self),
            "memory.list": decode(MemoryPageList.self),
            "files.list": decode(SystemFileList.self),
            "files.get": decode(SystemFileContent.self),
            "files.set": decode(SystemFileContent.self),
            "files.delete": decode(OkResult.self),
            "tailscale.status": decode(TailscaleState.self),
            "tailscale.login": decode(TailscaleState.self),
            "tailscale.setEnabled": decode(TailscaleState.self),
            "relay.usagePass": decode(UsagePassResult.self),
            "relay.status": decode(RelayStatus.self),
            "relay.registerDevice": decode(RelayStatus.self),
            "account.status": decode(AssistantAccount.self),
            "relay.enroll": decode(PairRelayRoute.self),
        ]
        XCTAssertEqual(Set(raw.keys), Set(types.keys), "every protocol method needs a Swift result type")
        for (method, value) in raw {
            let data = try JSONSerialization.data(withJSONObject: value)
            XCTAssertNoThrow(try types[method]?(data), method)
        }
    }

    /// settings.signIn.detect: Claude Code's email and plan, Codex, and the plans KrewBot holds; just `connected` from a
    /// hosted server.
    func testSignInsFound() throws {
        let raw = try JSONSerialization.jsonObject(with: load("results.json")) as! [String: Any]
        let found = try JSONDecoder().decode(SignInsFound.self, from: JSONSerialization.data(withJSONObject: raw["settings.signIn.detect"]!))
        XCTAssertEqual(found.claudeCode, .init(email: "me@icloud.com", plan: "Max"))
        XCTAssertEqual(found.codex, true)
        XCTAssertEqual(found.connected, ["chatgpt-subscription"])
        let hosted = try JSONDecoder().decode(SignInsFound.self, from: Data(#"{"connected":[]}"#.utf8))
        XCTAssertEqual(hosted, SignInsFound())
    }

    /// A guest's device sees which vault entries it can't replace or remove (security review 2026-12-06).
    func testVaultEntryReadOnly() throws {
        let raw = try JSONSerialization.jsonObject(with: load("results.json")) as! [String: Any]
        let data = try JSONSerialization.data(withJSONObject: raw["vault.list"]!)
        let entries = try JSONDecoder().decode(VaultResult.self, from: data).entries
        XCTAssertEqual(entries.map(\.readOnly), [true, nil])
    }

    /// After a move to the cloud, migration.connectCredentials may name the moved assistant to join with this Mac's
    /// Apple sign-in (lm-join), instead of a link.
    func testConnectCredentialsJoin() throws {
        let c = try JSONDecoder().decode(MovedCredentials.self, from: load("connect-credentials-join.json"))
        XCTAssertNil(c.link)
        let join = try XCTUnwrap(c.join)
        XCTAssertEqual(join.aid, "v1zp9D1ies54k6tyd_avJtgmlnlylolFwahlS5O2lt0")
        XCTAssertEqual(try join.key.keyId(), join.aid, "the aid is its key's ID")
        XCTAssertEqual(join.relayUrl, "wss://relay.example")
        XCTAssertEqual(join.oh, "Hq4b0cM7m1Zr2T0n7oB6m5fS9pXgYc3E1wK8dL4uJ2A")
    }

    /// account.status (a hosted assistant's) names the owner, its guests' accounts and how each device came in:
    /// signed in with Apple, or an invite redeemed signed in.
    func testAssistantAccount() throws {
        let raw = try JSONSerialization.jsonObject(with: load("results.json")) as! [String: Any]
        let a = try JSONDecoder().decode(AssistantAccount.self, from: JSONSerialization.data(withJSONObject: raw["account.status"]!))
        XCTAssertEqual(a.owner?.oh, "Hq4b0cM7m1Zr2T0n7oB6m5fS9pXgYc3E1wK8dL4uJ2A")
        XCTAssertEqual(a.guests.map(\.oh), ["Zq4b0cM7m1Zr2T0n7oB6m5fS9pXgYc3E1wK8dL4uJ2B"])
        XCTAssertEqual(a.devices.map(\.joinedVia), ["account", "invite"])
        XCTAssertEqual(a.owner?.hosted, true)
        XCTAssertEqual(a.publicJwk.x, "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU") // the assistant's key
    }

    /// Security audit 2026-12-03: a vault card's Always says what it covers (#18); a mail card shows where the
    /// password goes, and a change to an account's servers (#13).
    func testAlwaysLabelAndMailServers() throws {
        let raw = try JSONSerialization.jsonObject(with: load("results.json")) as! [String: Any]
        let approvals = try JSONDecoder().decode(ApprovalsResult.self, from: JSONSerialization.data(withJSONObject: raw["approvals.list"]!))
        XCTAssertEqual(approvals.approvals.last?.alwaysLabel, "Always use “gh” in commands that mention api.github.com")
        XCTAssertEqual(approvals.approvals.first { $0.kind == "purchase" }?.saysLine, "KrewBot says: Pays ₪120.00 for a desk lamp")
        let message = try JSONDecoder().decode(MessageResult.self, from: JSONSerialization.data(withJSONObject: raw["secrets.submit"]!)).message
        let secret = message.parts.compactMap { part -> SecretRequestInfo? in
            if case .card(let c) = part { return c.secret }
            return nil
        }.last
        XCTAssertEqual(secret?.servers?.summary, "IMAP imap.example.org:993, SMTP smtp.example.org:587")
        XCTAssertEqual(secret?.previousServers?.summary, "IMAP mail.example.org:993, SMTP mail.example.org:465, calendar https://dav.example.org")
    }

    /// relay.status carries the relay's device cap for "Add device".
    func testRelayStatusCap() throws {
        let raw = try JSONSerialization.jsonObject(with: load("results.json")) as! [String: Any]
        let status = try JSONDecoder().decode(RelayStatus.self, from: JSONSerialization.data(withJSONObject: raw["relay.status"]!))
        XCTAssertEqual(status.maxDevices, MaxDevices(mac: 1, mobile: 1))
    }

    func testHTTPBodies() throws {
        struct Fixture: Decodable {
            let pairRequest: PairRequest
            let pairResponse: PairResponse
            let uploadResponse: UploadResponse
            let health: Health
            let error: HttpError
        }
        let f = try JSONDecoder().decode(Fixture.self, from: load("http.json"))
        XCTAssertEqual(f.pairRequest.platform, .iphone)
        XCTAssertEqual(f.pairResponse.device.platform, .iphone)
        XCTAssertNotNil(f.pairRequest.deviceKey)
        // A device key comes with an lm-proof by that key, nonce pair:sha256hex(code).
        let pairProof = try Signed.verify(.proof, XCTUnwrap(f.pairRequest.proof), now: 1_794_470_400, key: XCTUnwrap(f.pairRequest.deviceKey))
        XCTAssertEqual(pairProof.claims["nonce"]?.stringValue, KeyProofNonce.pair(code: f.pairRequest.code))
        XCTAssertEqual(pairProof.claims["did"]?.stringValue, pairProof.keyId)
        XCTAssertEqual(f.pairResponse.relay?.url, "wss://relay.example.com")
        XCTAssertEqual(f.uploadResponse.attachment.kind, .image)
        XCTAssertTrue(f.health.ok)
        XCTAssertFalse(f.error.error.isEmpty)
    }

    func testPartsRoundTrip() throws {
        let message = try JSONDecoder().decode(Message.self, from: load("message.json"))
        let again = try JSONDecoder().decode(Message.self, from: JSONEncoder().encode(message))
        XCTAssertEqual(message, again)
    }

    func testEvents() throws {
        struct Frame: Decodable { let params: EventEnvelope }
        let frames = try JSONDecoder().decode([Frame].self, from: load("events.json"))
        XCTAssertEqual(frames.count, 45)
        let openings = frames.compactMap { frame -> Int64? in
            if case .browserUpserted(let b) = frame.params.event { return b.openedAt }
            return nil
        }
        XCTAssertEqual(openings, [1762534700000])
        guard case .promisesChanged = frames[44].params.event else { return XCTFail() }
        // A quiet live view paused: the apps offer to resume it.
        guard case .browserPaused("b1") = frames[43].params.event else { return XCTFail() }
        XCTAssertNil(frames[43].params.seq)
        // A new friend's alert: the tap opens what to share with them (2026-11-27).
        guard case .alert(let friendAlert) = frames[42].params.event else { return XCTFail() }
        XCTAssertEqual(friendAlert.friendId, "3f2a9c")
        // A move's progress, live only: the move screens follow it.
        guard case .migrationUpdated(let move) = frames[38].params.event else { return XCTFail() }
        XCTAssertNil(frames[38].params.seq)
        // A scheduled run's row carries its result.
        guard case .workerUpserted(let run) = frames[37].params.event else { return XCTFail() }
        XCTAssertEqual(run.scheduleId, "0mh8x2k1s0abcdefghijkl")
        XCTAssertEqual(run.result, "no change")
        XCTAssertEqual(move.phase, "moved")
        XCTAssertTrue(move.isCloud)
        XCTAssertEqual(move.localCopyUntil, Date(timeIntervalSince1970: 1_794_470_400 + 7 * 86_400))
        guard case .workerUpserted(let worker) = frames[35].params.event else { return XCTFail() }
        XCTAssertEqual(worker.state, .running)
        XCTAssertNil(worker.endedAt)
        XCTAssertEqual(worker.waitingFor, "browser")
        guard case .workerDeleted("0mh8x2k1w0abcdefghijkl") = frames[36].params.event else { return XCTFail() }
        guard case .connectionsChanged(let connections) = frames[33].params.event else { return XCTFail() }
        let always = frames.compactMap { f -> [AlwaysChoice]? in if case .alwaysChanged(let a) = f.params.event { a } else { nil } }
        XCTAssertEqual(always.first?.first?.label, "Delete folders in ~/Downloads")
        XCTAssertEqual(connections.first?.permissions.first?.value, .allow)
        for f in frames {
            if case .unknown(let type) = f.params.event { XCTFail("no Swift case for event \(type)") }
        }
        guard case .serverMoved(let addresses, "") = frames[29].params.event else { return XCTFail() }
        XCTAssertEqual(addresses, [])
        XCTAssertNil(frames[29].params.seq)
        // The goodbye's event, live only.
        guard case .serverDeleted = frames[30].params.event else { return XCTFail() }
        XCTAssertNil(frames[30].params.seq)
        guard case .spaceUpserted(let space, stateOnly: true) = frames[31].params.event else { return XCTFail() }
        XCTAssertEqual(space.name, "reading-list")
        XCTAssertTrue(space.pinned)
        guard case .spaceDeleted("old-page") = frames[32].params.event else { return XCTFail() }
        guard case .friendUpserted(let friend) = frames[39].params.event else { return XCTFail() }
        XCTAssertEqual(friend.status, .friends)
        XCTAssertEqual(friend.theirName, "Marco Rossi")
        XCTAssertEqual(friend.sharing, FriendSharing(mode: .onRequest, calendar: .freeBusy, spaces: ["trips"],
                                                     note: "Happy to share plans", label: "Marco"))
        guard case .friendMessage(let fm) = frames[40].params.event else { return XCTFail() }
        XCTAssertEqual(fm.direction, .out)
        XCTAssertEqual(fm.kind, .ask)
        XCTAssertTrue(fm.delivered)
        guard case .friendConversation(let conv) = frames[41].params.event else { return XCTFail() }
        XCTAssertEqual(conv.state, .done)
        XCTAssertEqual(conv.result, "Marco's free Thursday after 7.")
        guard case .chatUpserted(let chat) = frames[0].params.event else { return XCTFail() }
        XCTAssertTrue(chat.busy)
        XCTAssertEqual(frames[0].params.seq, 41)
        guard case .partDelta(_, _, 0, 0, "Hel") = frames[1].params.event else { return XCTFail() }
        XCTAssertNil(frames[1].params.seq)
        guard case .approvalReminder(_, .fourHours) = frames[4].params.event else { return XCTFail() }
        guard case .scheduleUpserted(let schedule) = frames[9].params.event else { return XCTFail() }
        XCTAssertEqual(schedule.when, .cron("0 8 * * 1-5"))
        guard case .connectorUpserted(let connector) = frames[15].params.event else { return XCTFail() }
        XCTAssertEqual(connector.tools.filter(\.allowed).map(\.name), ["list_issues"])
        guard case .connectorRemoved = frames[16].params.event else { return XCTFail() }
        guard case .libraryChanged = frames[17].params.event else { return XCTFail() }
        XCTAssertNil(frames[17].params.seq)
        guard case .vaultChanged = frames[18].params.event else { return XCTFail() }
        guard case .browserUpserted(let browser) = frames[19].params.event else { return XCTFail() }
        XCTAssertEqual(browser.title, "Cart")
        guard case .browserClosed("b2") = frames[20].params.event else { return XCTFail() }
        guard case .browserFrame("b1", _, 1280, 800) = frames[21].params.event else { return XCTFail() }
        guard case .macCall("k3j2h1g0f9e8", "mac_contacts_search", let args) = frames[22].params.event else { return XCTFail() }
        XCTAssertEqual(args["query"], .string("Lee"))
        guard case .alert(let alert) = frames[23].params.event else { return XCTFail() }
        XCTAssertEqual(alert.title, "Morning inbox summary")
        guard case .feedUpserted(let post) = frames[24].params.event else { return XCTFail() }
        XCTAssertEqual(post.sourceLabel, "Lee Dental")
        // Ideas (2026-12-06): a personal idea written, then gone.
        guard case .ideaUpserted(let idea) = frames[26].params.event else { return XCTFail() }
        XCTAssertEqual(idea.parts.map(\.kind), [.space, .schedule])
        guard case .ideaDeleted(idea.id) = frames[27].params.event else { return XCTFail() }
        guard case .feedSeen(let seenAt) = frames[28].params.event else { return XCTFail() }
        XCTAssertEqual(seenAt, 1794210000000)
    }

    /// relay.enroll's proof in params.json: the device key's lm-proof, nonce enroll:<deviceId>.
    static let enrollProof = "eyJhbGciOiJFUzI1NiIsInR5cCI6ImxtLXByb29mIiwiandrIjp7Imt0eSI6IkVDIiwiY3J2IjoiUC0yNTYiLCJ4IjoiNG50VngtNVNuN3MyUHl1RXVINEtDeFdCaFBYR09Ha1ZudkhNcllERHVBOCIsInkiOiJlWUpYODA3alJ4bmNqZEUzQ3ZaV2x2VzFEZDdDdWhPZE5QRmsxTmIxOTFzIn19.eyJkaWQiOiJVNXZ6VnNJM25IU285NWNNRjBpT2pudmltOU1XV19tSmRjTWx0WlZOWVlRIiwiYWlkIjoia1MzaHpUdHZkV0hxeF96TzVVcXJtYmZ3dExSUHJuaEtuVnBQQUZoN3Z5YyIsIm5vbmNlIjoiZW5yb2xsOjAxZGV2aWNlMDAwMDAwMDAwMDAwMDAiLCJpYXQiOjE3OTQ0NzA0MDB9.zVIPAAh6BI2SwwrB2f4jS4tzMXJSSvnLxmegCT5Y9X8wWoqSaiOarIkzecs9Q58bVh_qz1UawfnKOvm3e7XHfg"

    func testEnrollProofIsTheDeviceKeysForItsDeviceId() throws {
        let v = try Signed.verify(.proof, Self.enrollProof, now: 1_794_470_400)
        XCTAssertEqual(v.publicJWK, PublicJWK(x: "4ntVx-5Sn7s2PyuEuH4KCxWBhPXGOGkVnvHMrYDDuA8", y: "eYJX807jRxncjdE3CvZWlvW1Dd7CuhOdNPFk1Nb191s"))
        XCTAssertEqual(v.claims["did"]?.stringValue, v.keyId)
        XCTAssertEqual(v.claims["nonce"]?.stringValue, KeyProofNonce.enroll(deviceId: "01device00000000000000"))
    }

    struct PushTestResult: Decodable { let sent: Int; let errors: [String] }

    func testRpcFrames() throws {
        struct Fixture: Decodable { let result: IncomingFrame; let error: IncomingFrame }
        let f = try JSONDecoder().decode(Fixture.self, from: load("rpc.json"))
        XCTAssertEqual(f.result.id, 7)
        let message = try JSONDecoder().decode(MessageResult.self, from: f.result.result!.data).message
        XCTAssertEqual(message.text, "Hi")
        XCTAssertEqual(message.clientMsgId, "c-7f3a")
        XCTAssertEqual(f.error.error?.code, 1001)
    }

    /// The friend invite in the fixtures is told apart from a pairing link, and its name read for the question.
    func testFriendInviteLink() throws {
        let params = try JSONSerialization.jsonObject(with: load("params.json")) as! [String: Any]
        let link = try XCTUnwrap((params["friends.useInvite"] as? [String: Any])?["link"] as? String)
        XCTAssertEqual(FriendInviteLink(" \(link)\n")?.name, "Muse")
        XCTAssertEqual(FriendInviteLink(link)?.link, link)
        XCTAssertNil(FriendInviteLink("krewbot://pair?a=x&k=y"))
        XCTAssertNil(FriendInviteLink("krewbot://friend"))
        let ask = try XCTUnwrap(FriendAskLink("krewbot://friend-ask?f=3f2a9c&m=Free%20Thursday%3F"))
        XCTAssertEqual(ask.friendId, "3f2a9c")
        XCTAssertEqual(ask.message, "Free Thursday?")
        XCTAssertNil(FriendAskLink("krewbot://friend?a=x"))
        XCTAssertThrowsError(try PairingLink(link: link), "a friend invite never pairs a device")
    }

    func testPairingLink() throws {
        struct Both: Decodable { let link: String; let aid: String; let relayUrl: String; let ticket: String; let secret: String }
        struct Fixture: Decodable { let link: String; let payload: PairingPayload; let bothRoutes: Both }
        let f = try JSONDecoder().decode(Fixture.self, from: load("pairing.json"))
        XCTAssertEqual(try PairingPayload(link: f.link), f.payload)
        XCTAssertNil(f.payload.relay)
        // Both routes: the same payload, plus the relay half from the query.
        let both = try PairingPayload(link: f.bothRoutes.link)
        XCTAssertEqual(both.code, f.payload.code)
        XCTAssertEqual(both.relay?.aid, f.bothRoutes.aid)
        XCTAssertEqual(both.relay?.admission, .ticket(f.bothRoutes.ticket))
        XCTAssertEqual(both.relay?.secret, f.bothRoutes.secret)
        XCTAssertEqual(both.relay?.relayURL.absoluteString, f.bothRoutes.relayUrl)
        XCTAssertThrowsError(try PairingPayload(link: "https://example.com"))
    }
}
