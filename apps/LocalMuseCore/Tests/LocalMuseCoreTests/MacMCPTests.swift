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
        XCTAssertEqual(died, .error("Notes stopped before answering."))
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
        XCTAssertNil(mcp.load(assistant: "a1", id: "c1"))
        XCTAssertEqual(mcp.load(assistant: "a1", id: "c2"), s)
        XCTAssertEqual(mcp.load(assistant: "a2", id: "c3"), s)
    }
}
#endif
