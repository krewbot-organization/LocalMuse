// Workers (localmuse-development design/workers) on a hosted assistant, with the person's iPhone played by
// LocalMuseCore: its Machine runs the released image in test mode, its scripted model replying from the message's
// <krewbot-test-replies> (a worker's from its brief's own). What the phone sees: a worker running then done with its
// report in its chat and the chat's agent woken by it (D4, D5); one more than the slots saved as "waiting its turn"
// and started by itself, Stop on a waiting one removing it (D39), Stop on a running one reading Stopped (D41); a
// worker's approval naming the chat it came from (D40).
import XCTest
@testable import LocalMuseCore

class WorkersTests: XCTestCase {
    /// An API key: the OpenCode engine.
    class var provider: (ModelProvider, String) { (.anthropic, "sk-ant-api03-it-scripted") }
    var phone: Session!
    var chat = ""

    @MainActor
    override func setUp() async throws {
        let hosted = try await Suite.ask("hosted/new")
        let install = try Install(hardware("workers"))
        let creds = try await joinHosted(hosted, install, name: "Hosted iPhone", platform: .iphone).0
        phone = install.session(creds)
        phone.start()
        try await Suite.wait("connected", timeout: 90) { self.phone.state == .connected }
        chat = try XCTUnwrap(phone.mainChat).id
        // A new hosted assistant has no model: the person adds one in Settings → Model. Test mode sends every call
        // to the Machine's scripted model, so any token does; the provider picks the engine.
        try await phone.setModel(Self.provider.0, token: Self.provider.1)
    }

    @MainActor
    override func tearDown() async throws { phone?.stop() }

    /// A message the scripted model answers with `replies`, one per model call. "<" escaped so a brief's own
    /// replies, nested inside, don't end the outer ones.
    static func scripted(_ text: String, _ replies: [[String: Any]]) throws -> String {
        let json = String(decoding: try JSONSerialization.data(withJSONObject: replies), as: UTF8.self).replacingOccurrences(of: "<", with: "\\u003c")
        return "\(text) <krewbot-test-replies>\(json)</krewbot-test-replies>"
    }

    /// The engine's tool that starts a background worker: Claude Code's Agent, OpenCode's subagent.
    @MainActor
    func startWorker(_ title: String, _ brief: String) -> [String: Any] {
        phone.info?.model.provider == "claude-subscription"
            ? ["name": "Agent", "input": ["description": title, "prompt": brief, "subagent_type": "worker", "run_in_background": true]]
            : ["name": "subagent", "input": ["description": title, "prompt": brief, "agent": "worker"]]
    }

    @MainActor
    func worker(_ title: String) -> Worker? { phone.workers.first { $0.title == title && $0.chatId == chat } }

    /// Sends `text` and waits for the agent's reply containing `reply`; on a timeout, fails with the chat as it is.
    @MainActor
    func ask(_ text: String, reply: String) async throws {
        _ = try await phone.send(text, in: chat)
        do {
            try await Suite.wait("the reply \"\(reply)\"", timeout: 90) {
                try? await self.phone.loadMessages(self.chat)
                return self.phone.messages[self.chat]?.contains { $0.author == .agent && $0.text.contains(reply) } ?? false
            }
        } catch {
            let seen = (phone.messages[chat] ?? []).map { "\($0.author) \($0.status) \($0.error ?? "") \($0.text.prefix(300))" }
            throw NSError(domain: "WorkersTests", code: 1, userInfo: [NSLocalizedDescriptionKey: "\(error.localizedDescription); the chat: \(seen)"])
        }
    }

    /// A worker that takes about `seconds` to write its report.
    static func slow(_ what: String, seconds: Int) throws -> String {
        try scripted(what, [["text": (1...10).map(String.init).joined(separator: " ") + " counted.", "chunkDelayMs": seconds * 100]])
    }

    @MainActor
    func testAWorkerRunsOnThePhoneAndItsReportWakesTheChat() async throws {
        let brief = try Self.scripted("Find the three cheapest flights to Lisbon in May.", [["text": "Found 3 flights: 89, 104 and 120 euros.", "chunkDelayMs": 300]])
        try await ask(try Self.scripted("find me flights", [
            ["tools": [startWorker("Compare flights", brief)]], ["text": "I've started a worker on the flights."], ["text": "The worker is back."],
        ]), reply: "started a worker")
        try await Suite.wait("the worker on the phone", timeout: 60) { self.worker("Compare flights") != nil }
        try await Suite.wait("the worker done", timeout: 90) { self.worker("Compare flights")?.state == .done }
        let w = try XCTUnwrap(worker("Compare flights"))
        try await phone.loadMessages(w.id)
        XCTAssertTrue(phone.messages[w.id]?.first?.text.contains("cheapest flights to Lisbon") ?? false, "its chat starts with the brief")
        XCTAssertTrue(phone.messages[w.id]?.last?.text.contains("Found 3 flights") ?? false, "and ends with its report")
        XCTAssertFalse(phone.chats.contains { $0.id == w.id }, "not among the chats")
        try await Suite.wait("the chat's agent woken by the report", timeout: 90) {
            try? await self.phone.loadMessages(self.chat)
            return self.phone.messages[self.chat]?.contains { $0.author == .agent && $0.text.contains("The worker is back.") } ?? false
        }
    }

    /// D39, D41: one more than the chats' slots (workers.max − 1) waits its turn; Stop removes a waiting one and makes a
    /// running one Stopped; the other waiting one starts by itself when a slot frees and runs to done.
    @MainActor
    func testOneMoreThanTheSlotsWaitsItsTurnAndStopActsOnEach() async throws {
        let titles = (1...6).map { "Count \($0)" }
        try await ask(try Self.scripted("count six times", [
            ["tools": try titles.map { startWorker($0, try Self.slow("Count to ten.", seconds: 15)) }], ["text": "Started them."],
        ]), reply: "Started them.")
        try await Suite.wait("all six on the phone", timeout: 90) { titles.allSatisfy { self.worker($0) != nil } }
        let waiting = titles.filter { worker($0)?.state == .waiting }
        let running = titles.filter { worker($0)?.state == .running }
        XCTAssertGreaterThanOrEqual(waiting.count, 2, "past the slots they wait: \(phone.workers.map { "\($0.title) \($0.state)" })")
        XCTAssertFalse(running.isEmpty)
        XCTAssertEqual(phone.workers.prefix(waiting.count + running.count).filter(\.unended).count, waiting.count + running.count, "unended first")

        let gone = try XCTUnwrap(waiting.last), next = try XCTUnwrap(waiting.first), stopped = try XCTUnwrap(running.first)
        try await phone.stopWorker(try XCTUnwrap(worker(gone)).id)
        try await Suite.wait("Stop removes the waiting one") { self.worker(gone) == nil }
        try await phone.stopWorker(try XCTUnwrap(worker(stopped)).id)
        try await Suite.wait("the running one Stopped", timeout: 60) { self.worker(stopped)?.state == .stopped }
        try await Suite.wait("a waiting one starts by itself", timeout: 60) { self.worker(next)?.state == .running }
        try await Suite.wait("and runs to done", timeout: 120) { self.worker(next)?.state == .done }
    }

    /// D40: a worker's approval says the chat it came from, so the phone shows it there and names the worker.
    @MainActor
    func testAWorkersApprovalNamesTheChatItCameFrom() async throws {
        let shell = phone.info?.model.provider == "claude-subscription" ? "Bash" : "shell"
        let brief = try Self.scripted("Check the server.", [
            ["tools": [["name": shell, "input": ["command": "ssh server uptime", "description": "Check the server"]]]], ["text": "Checked."],
        ])
        try await ask(try Self.scripted("check the server in the background", [
            ["tools": [startWorker("Server check", brief)]], ["text": "Started."],
        ]), reply: "Started.")
        try await Suite.wait("the worker", timeout: 60) { self.worker("Server check") != nil }
        let w = try XCTUnwrap(worker("Server check"))
        try await Suite.wait("its approval", timeout: 90) { self.phone.approvals.contains { $0.chatId == w.id && $0.status == .pending } }
        let a = try XCTUnwrap(phone.approvals.first { $0.chatId == w.id })
        XCTAssertEqual(a.parentChatId, chat, "names the chat it came from")
        XCTAssertEqual(phone.workerName(a), "Server check")
        try await phone.decide(a.id, approve: false)
        try await Suite.wait("the worker ends", timeout: 90) { !(self.worker("Server check")?.unended ?? true) }
    }
}

/// The same flows on the Claude Code engine (a Claude subscription's token).
final class WorkersOnClaudeCodeTests: WorkersTests {
    override class var provider: (ModelProvider, String) { (.claudeSubscription, "sk-ant-oat01-it-scripted") }
}
