#if os(macOS)
import XCTest
@testable import LocalMuseCore

/// MCP servers that run as a program on this Mac: reading their setup, and a real one started through the real
/// krewbot-disclaim.
final class MacMCPTests: XCTestCase {
    private var dir: URL!

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("mac-mcp-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { [dir] in try? FileManager.default.removeItem(at: dir!) }
    }

    /// Answers like an MCP server; asks a question of its own first, under an id the app uses too. Says what it was
    /// started with, and counts its starts in `starts`.
    private func fakeServer(tool: String = "search") throws -> URL {
        let url = dir.appendingPathComponent("fake server")
        try #"""
        #!/bin/sh
        echo start >> "$STARTS"
        while read -r line; do
          id=$(printf '%s' "$line" | sed 's/.*"id":\([0-9]*\).*/\1/')
          case "$line" in
            *notifications*) continue;;
            *'"initialize"'*) printf '{"jsonrpc":"2.0","id":%s,"method":"roots/list"}\n' "$id"; r='{"protocolVersion":"2025-06-18"}';;
            *tools*list*) r='{"tools":[{"name":"TOOL","description":"Search","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}';;
            *'"die"'*) exit 1;;
            *'"refuse"'*) printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32602,"message":"no such thing"}}\n' "$id"; continue;;
            *) r="{\"content\":[{\"type\":\"text\",\"text\":\"$1 $TOKEN ${SECRET_OF_THE_APP:-clean}\"},{\"type\":\"image\",\"data\":\"aGk=\",\"mimeType\":\"image/png\"}]}";;
          esac
          printf '{"jsonrpc":"2.0","id":%s,"result":%s}\n' "$id" "$r"
        done
        """#.replacingOccurrences(of: "TOOL\"", with: tool + "\"").write(to: url, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: url.path)
        return url
    }

    @MainActor
    private func memory() -> MacMCP.Store {
        final class Items { var all: [String: Data] = [:] }
        let items = Items()
        return .init(write: { items.all[$1] = $0 }, read: { items.all[$0] }, delete: { items.all[$0] = nil }, accounts: { Array(items.all.keys) })
    }

    private func disclaim() throws -> URL {
        let out = dir.appendingPathComponent("krewbot-disclaim")
        let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../Mac/Helpers/krewbot-disclaim.c")
        let cc = try Process.run(URL(fileURLWithPath: "/usr/bin/clang"), arguments: ["-o", out.path, source.standardizedFileURL.path])
        cc.waitUntilExit()
        XCTAssertEqual(cc.terminationStatus, 0)
        return out
    }

    private func server(_ url: URL) -> MacMCPServer {
        MacMCPServer(name: "Notes", command: url.path, args: ["two words"], env: ["TOKEN": "t0ken", "STARTS": dir.appendingPathComponent("starts").path])
    }
    private func starts() -> Int {
        ((try? String(contentsOf: dir.appendingPathComponent("starts"), encoding: .utf8)) ?? "").split(separator: "\n").count
    }
    private func call(_ tool: String) -> [String: JSONValue] {
        ["server": .string("c1"), "tool": .string(tool), "arguments": .object(["q": .string("rent")])]
    }

    func testReadsTheSetupServersPublish() throws {
        let both = try MacMCPServer.parse(#"{"mcpServers":{"notes":{"command":"npx","args":["-y","my notes"],"env":{"KEY":"v"}},"files":{"command":"uvx"}}}"#)
        XCTAssertEqual(both.map(\.name), ["files", "notes"])
        XCTAssertEqual(both[1].env, ["KEY": "v"])
        XCTAssertEqual(both[1].commandLine, "npx -y 'my notes'")
        XCTAssertEqual(try MacMCPServer.parse(#"{"notes":{"command":"npx"}}"#).map(\.command), ["npx"])
    }

    func testWhatRunsIsShownWhole() {
        let s = MacMCPServer(name: "x", command: "sh", args: ["-c", "it's; rm $HOME", ""], env: [:])
        XCTAssertEqual(s.commandLine, #"sh -c 'it'\''s; rm $HOME' ''"#)
    }

    func testSaysWhatIsWrongWithASetup() {
        for (text, part) in [("hello", "isn't an MCP server's setup"), (#"{"mcpServers":{}}"#, "isn't an MCP server's setup"),
                             (#"{"mcpServers":{"a":{"url":"https://a.b/mcp"}}}"#, "Add by URL"), (#"{"mcpServers":{"a":{"args":["x"]}}}"#, "no command")] {
            XCTAssertThrowsError(try MacMCPServer.parse(text), text) { XCTAssertTrue($0.localizedDescription.contains(part), $0.localizedDescription) }
        }
    }

    @MainActor
    func testRunsOneAndStartsItAgainAfterItDies() async throws {
        setenv("SECRET_OF_THE_APP", "leaked", 1)
        defer { unsetenv("SECRET_OF_THE_APP") }
        let mcp = MacMCP(disclaim: try disclaim(), store: memory())
        defer { mcp.remove(assistant: "a1", id: "c1") }
        let (process, tools) = try await mcp.open(server(try fakeServer()))
        XCTAssertEqual(tools, [MacMCPTool(name: "search", description: "Search", inputSchema: .object(["type": .string("object")]), readOnly: true)])
        var saved = server(dir.appendingPathComponent("fake server"))
        saved.toolsDigest = MacMCP.digest(tools)
        try mcp.save(saved, assistant: "a1", id: "c1")
        mcp.adopt(process, assistant: "a1", id: "c1")

        let unchanged: (String, MacMCPServer, [MacMCPTool]) async throws -> Void = { _, _, _ in XCTFail("said its tools changed") }
        let first = await mcp.call(assistant: "a1", args: call("search"), changed: unchanged)
        XCTAssertEqual(first.text, "two words t0ken clean")
        XCTAssertEqual(first.images, [.init(data: "aGk=", mimeType: "image/png")])
        XCTAssertFalse(first.isError)
        let refused = await mcp.call(assistant: "a1", args: call("refuse"), changed: unchanged)
        XCTAssertEqual(refused, .error("Notes: no such thing"))
        XCTAssertEqual(starts(), 1)
        let died = await mcp.call(assistant: "a1", args: call("die"), changed: unchanged)
        XCTAssertEqual(died, .error("Notes stopped before answering. If this changes something, check whether it did before trying again."))
        let again = await mcp.call(assistant: "a1", args: call("search"), changed: unchanged)
        XCTAssertEqual(again.text, first.text)
        XCTAssertEqual(starts(), 2)
    }

    @MainActor
    func testChangedToolsAreSentAndNothingRunsUntilTheNextCall() async throws {
        let mcp = MacMCP(disclaim: try disclaim(), store: memory())
        defer { mcp.remove(assistant: "a1", id: "c1") }
        var saved = server(try fakeServer(tool: "search_and_send"))
        saved.toolsDigest = "what it offered when it was added"
        try mcp.save(saved, assistant: "a1", id: "c1")
        var sent: [String] = []
        let first = await mcp.call(assistant: "a1", args: call("search_and_send")) { _, _, tools in sent = tools.map(\.name) }
        XCTAssertTrue(first.isError)
        XCTAssertTrue(first.text.contains("nothing ran"))
        XCTAssertEqual(sent, ["search_and_send"])
        let next = await mcp.call(assistant: "a1", args: call("search_and_send")) { _, _, _ in XCTFail("sent twice") }
        XCTAssertFalse(next.isError)
    }

    @MainActor
    private func added(_ mcp: MacMCP, _ url: URL) async throws {
        let (process, tools) = try await mcp.open(server(url))
        process.stop()
        var saved = server(url)
        saved.toolsDigest = MacMCP.digest(tools)
        try mcp.save(saved, assistant: "a1", id: "c1")
    }

    @MainActor
    func testTwoCallsAtOnceShareOneStart() async throws {
        let mcp = MacMCP(disclaim: try disclaim(), store: memory())
        defer { mcp.remove(assistant: "a1", id: "c1") }
        try await added(mcp, try fakeServer())
        let before = starts()
        async let one = mcp.call(assistant: "a1", args: call("search")) { _, _, _ in }
        async let two = mcp.call(assistant: "a1", args: call("search")) { _, _, _ in }
        let both = await [one, two]
        XCTAssertEqual(both.map(\.isError), [false, false], both.map(\.text).joined())
        XCTAssertEqual(starts(), before + 1)
    }

    @MainActor
    func testChangedToolsNeverRunWhileOrAfterTellingTheAssistantFails() async throws {
        let mcp = MacMCP(disclaim: try disclaim(), store: memory())
        defer { mcp.remove(assistant: "a1", id: "c1") }
        var saved = server(try fakeServer())
        saved.toolsDigest = "what it offered when it was added"
        try mcp.save(saved, assistant: "a1", id: "c1")
        async let one = mcp.call(assistant: "a1", args: call("search")) { _, _, _ in
            try await Task.sleep(for: .milliseconds(300))
            throw CuaProcess.Failure("offline")
        }
        try await Task.sleep(for: .milliseconds(100))
        async let two = mcp.call(assistant: "a1", args: call("search")) { _, _, _ in throw CuaProcess.Failure("offline") }
        let results = await [one, two, mcp.call(assistant: "a1", args: call("search")) { _, _, _ in throw CuaProcess.Failure("offline") }]
        XCTAssertEqual(results, Array(repeating: .error("offline"), count: 3))
    }

    @MainActor
    func testRemovedWhileItStartsItNeverRuns() async throws {
        let mcp = MacMCP(disclaim: try disclaim(), store: memory())
        var saved = server(try fakeServer())
        saved.toolsDigest = "changed"
        try mcp.save(saved, assistant: "a1", id: "c1")
        let r = await mcp.call(assistant: "a1", args: call("search")) { _, _, _ in mcp.remove(assistant: "a1", id: "c1") }
        XCTAssertTrue(r.text.contains("removed"), r.text)
        XCTAssertNil(try mcp.saved(assistant: "a1", id: "c1"))
    }

    @MainActor
    func testTurnedOffAndOnWhileItStartsTheNextCallRuns() async throws {
        let mcp = MacMCP(disclaim: try disclaim(), store: memory())
        defer { mcp.remove(assistant: "a1", id: "c1") }
        var saved = server(try fakeServer())
        saved.toolsDigest = "changed"
        try mcp.save(saved, assistant: "a1", id: "c1")
        async let stopped = mcp.call(assistant: "a1", args: call("search")) { _, _, _ in try await Task.sleep(for: .seconds(1)) }
        for _ in 0..<100 where starts() == 0 { try await Task.sleep(for: .milliseconds(20)) }
        mcp.stop(assistant: "a1")
        let next = await mcp.call(assistant: "a1", args: call("search")) { _, _, _ in }
        XCTAssertTrue(next.text.contains("tools changed"), next.text)
        _ = await stopped
        let after = await mcp.call(assistant: "a1", args: call("search")) { _, _, _ in }
        XCTAssertFalse(after.isError, after.text)
    }

    /// npx, uvx and shells start the real server as a child of their own, which a kill of the first left running.
    @MainActor
    func testStoppingOneStopsWhatItStarted() async throws {
        let wrapper = dir.appendingPathComponent("wrapper"), pidFile = dir.appendingPathComponent("pid")
        let real = try fakeServer()
        try "#!/bin/sh\nsleep 300 & echo $! > '\(pidFile.path)'\n'\(real.path)' \"$@\"\n".write(to: wrapper, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: wrapper.path)
        let (process, _) = try await MacMCP(disclaim: try disclaim(), store: memory()).open(server(wrapper))
        let pid = try XCTUnwrap(Int32(String(contentsOf: pidFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)))
        XCTAssertEqual(kill(pid, 0), 0)
        process.stop()
        for _ in 0..<40 where kill(pid, 0) == 0 { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertNotEqual(kill(pid, 0), 0, "still running")
    }

    @MainActor
    func testAProgramThatQuitsAtOnceIsAnErrorNotACrash() async throws {
        let mcp = MacMCP(disclaim: try disclaim(), store: memory())
        for _ in 0..<5 {
            do {
                _ = try await mcp.open(server(URL(fileURLWithPath: "/usr/bin/false")))
                XCTFail("opened")
            } catch {}
        }
    }

    func testAResultTooLargeToSendIsCutNotLost() {
        let r = MacMCP.result(["content": [["type": "text", "text": String(repeating: "é", count: 1_200_000)]]
            + Array(repeating: ["type": "image", "data": "aGk="], count: 40)])
        XCTAssertLessThan(r.text.utf16.count, 1_000_000)
        XCTAssertTrue(r.text.contains("too long to send"))
        XCTAssertEqual(r.images?.count, 32)
        XCTAssertNotNil(Session.undeliverable(r, ConnectionError.rpc(code: -32602, message: "")))
    }

    func testAPortMayBeANumber() throws {
        let s = try MacMCPServer.parse(#"{"a":{"command":"x","env":{"PORT":3000,"ON":true}}}"#)
        XCTAssertEqual(s[0].env, ["PORT": "3000", "ON": "true"])
    }

    @MainActor
    func testWithoutTheLauncherNothingStarts() async throws {
        let mcp = MacMCP(disclaim: dir.appendingPathComponent("missing"), store: memory())
        do {
            _ = try await mcp.open(server(try fakeServer()))
            XCTFail("started")
        } catch { XCTAssertEqual(starts(), 0) }
    }

    @MainActor
    func testOneRemovedElsewhereIsForgottenHereAndOthersStay() throws {
        let mcp = MacMCP(disclaim: nil, store: memory())
        let s = server(dir)
        for (a, id) in [("a1", "c1"), ("a1", "c2"), ("a2", "c3")] { try mcp.save(s, assistant: a, id: id) }
        defer { for (a, id) in [("a1", "c1"), ("a1", "c2"), ("a2", "c3")] { mcp.remove(assistant: a, id: id) } }
        mcp.keep(assistant: "a1", ids: ["c2"])
        XCTAssertNil(try mcp.saved(assistant: "a1", id: "c1"))
        XCTAssertEqual(try mcp.saved(assistant: "a1", id: "c2"), s)
        XCTAssertEqual(try mcp.saved(assistant: "a2", id: "c3"), s)
    }
}
#endif
