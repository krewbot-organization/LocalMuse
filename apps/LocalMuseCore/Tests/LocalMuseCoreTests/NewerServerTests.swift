// A newer server's replies: a value or an item this build doesn't know must not fail the whole reply, or the app
// couldn't reconnect until updated. And a control for a method the server lacks stays hidden.
import XCTest
@testable import LocalMuseCore

final class NewerServerTests: XCTestCase {
    private func fixture(_ name: String) throws -> [String: Any] {
        let url = FixtureTests.dir.appendingPathComponent(name)
        return try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
    }

    private func decode<T: Decodable>(_: T.Type, _ object: Any) throws -> T {
        try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: object))
    }

    func testUnknownEnumValuesDecodeAsUnknown() throws {
        var approval = try fixture("approval.json")
        approval["status"] = "superseded"
        XCTAssertEqual(try decode(Approval.self, approval).status, .unknown)

        var device = try fixture("device.json")
        device["platform"] = "watch"
        XCTAssertEqual(try decode(Device.self, device).platform, .unknown)

        let schedules = try JSONSerialization.jsonObject(with: Data(contentsOf: FixtureTests.dir.appendingPathComponent("schedules.json"))) as! [[String: Any]]
        var schedule = schedules[0]
        schedule["kind"] = "habit"
        XCTAssertEqual(try decode(Schedule.self, schedule).kind, .unknown)

        var account = try fixture("account.json")
        account["status"] = "paused"
        XCTAssertEqual(try decode(Account.self, account).status, .unknown)

        let tool: [String: Any] = ["toolCallId": "t1", "name": "x", "rawName": "x", "status": "queued", "summary": ""]
        XCTAssertEqual(try decode(ToolPart.self, tool).status, .unknown)

        // Known values are unchanged.
        XCTAssertEqual(try decode(Approval.self, try fixture("approval.json")).status, .pending)
    }

    func testAListSkipsItemsItCantDecode() throws {
        let good = try fixture("approval.json")
        var broken = good
        broken.removeValue(forKey: "chatId")
        let result = try decode(ApprovalsResult.self, ["approvals": [good, broken, good]])
        XCTAssertEqual(result.approvals.count, 2)

        // The sync result: an event this build can't read is skipped, the rest still apply.
        let chat = try fixture("chat.json")
        var badChat = chat
        badChat["createdAt"] = "yesterday"
        let sync = try decode(SyncResult.self, ["events": [
            ["type": "chat.upserted", "chat": badChat],
            ["type": "chat.upserted", "chat": chat, "seq": 2],
        ], "resync": false, "seq": 2])
        XCTAssertEqual(sync.events.count, 1)
        guard case .chatUpserted(let c) = sync.events[0].event else { return XCTFail("expected the good chat") }
        XCTAssertEqual(c.title, "Trip to Lisbon")
    }

    func testStartFreshOnlyWhereTheServerHasIt() throws {
        var info = try fixture("server-info.json")
        XCTAssertTrue(try decode(ServerInfo.self, info).startsFresh)
        // A 1.1.0 server: no `localModel`, and no chats.startFresh.
        info.removeValue(forKey: "localModel")
        XCTAssertFalse(try decode(ServerInfo.self, info).startsFresh)
    }
}
