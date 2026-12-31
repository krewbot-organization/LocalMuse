// The first days: on from the Composio sign-in to the app's own, and Settings' line when notifications are off.
import XCTest
#if os(iOS)
import UserNotifications
#endif
@testable import LocalMuseCore
@testable import LocalMuseUI

final class FirstDaysTests: XCTestCase {
    private func card(_ connector: String, done: Bool = false) throws -> Message {
        let json = """
        {"id":"m1","chatId":"c1","author":"system","status":"complete","createdAt":1,"updatedAt":1,
         "parts":[{"type":"card","card":"connector_request","connector":\(connector)\(done ? ",\"done\":true" : "")}]}
        """
        return try JSONDecoder().decode(Message.self, from: Data(json.utf8))
    }

    func testAfterTheComposioSignInTheCardsAppIsTakenOnceTheServerFoundIt() throws {
        XCTAssertEqual(Session.lookup(try card(#"{"name":"Gmail","url":"","action":"composio"}"#)), .waiting)
        let found = Session.lookup(try card(#"{"name":"Gmail","url":"composio:gmail"}"#))
        guard case .found(let request) = found else { return XCTFail("\(found)") }
        XCTAssertEqual(request.url, "composio:gmail")
        // Not offered, answered already, or gone: no second sign-in opens.
        XCTAssertEqual(Session.lookup(try card(#"{"name":"Frob","url":"","action":"unavailable"}"#)), .none)
        XCTAssertEqual(Session.lookup(try card(#"{"name":"Gmail","url":"composio:gmail"}"#, done: true)), .none)
        XCTAssertEqual(Session.lookup(nil), .none)
    }

    #if os(iOS)
    @MainActor func testSettingsSaysOffForTurnedOffAndForNeverAsked() {
        XCTAssertEqual(NotificationsOffRow.off(.denied), .turnedOff)
        XCTAssertEqual(NotificationsOffRow.off(.notDetermined), .neverAsked)
        XCTAssertNil(NotificationsOffRow.off(.authorized))
        XCTAssertNil(NotificationsOffRow.off(.provisional))
    }
    #endif
}
