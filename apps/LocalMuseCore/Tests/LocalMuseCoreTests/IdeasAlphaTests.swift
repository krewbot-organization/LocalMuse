// Ideas is an alpha feature (docs/localmuse/ideas.md, 2026-12-06): while it's off for an assistant, nothing of it
// shows on the Mac, iPad or iPhone. Every surface (IdeasGate.Surface) is gone through with Ideas off, then on, on a
// real Session fed the server's own frames; a new surface added to the enum fails to compile here until it's checked.
// Then the models against the shared fixture, and the list's small logic (order, sections, parts left out).
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

@MainActor
final class IdeasAlphaTests: XCTestCase {
    private var creds: ServerCredentials {
        ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: ["wss://192.0.2.1:47111"], fingerprint: "f", deviceId: "d1")
    }

    private func frame(_ json: [String: Any]) throws -> EventEnvelope {
        try JSONDecoder().decode(EventEnvelope.self, from: JSONSerialization.data(withJSONObject: json))
    }

    /// server.info with Ideas on, off, or not listed at all (nil: a server from before Ideas).
    private func info(ideas: Bool?) throws -> [String: Any] {
        var i = try JSONSerialization.jsonObject(with: Data(contentsOf: FixtureTests.dir.appendingPathComponent("server-info.json"))) as! [String: Any]
        var alpha: [[String: Any]] = [["id": "friends", "title": "Friends", "description": "d", "enabled": true]]
        if let ideas { alpha.append(["id": "ideas", "title": "Ideas", "description": "d", "enabled": ideas]) }
        i["alpha"] = alpha
        return i
    }

    private func idea(_ id: String, kind: String = "personal", state: String = "new", section: String? = nil) -> [String: Any] {
        var x: [String: Any] = [
            "id": id, "kind": kind, "emoji": "💡", "title": "I can \(id)", "summary": "s", "howItWorks": "h",
            "parts": [["kind": "task", "title": "t", "detail": "d"]], "state": state,
        ]
        if kind == "personal" { x["createdAt"] = 1; x["updatedAt"] = 1 }
        if let section { x["section"] = section }
        return x
    }

    private func message(ideaId: String?) throws -> Message {
        var m: [String: Any] = ["id": "m1", "chatId": "c1", "author": "user", "status": "complete", "createdAt": 0,
                                "parts": [["type": "text", "text": "Let's do it: I can plan"]]]
        if let ideaId { m["ideaId"] = ideaId }
        return try JSONDecoder().decode(Message.self, from: JSONSerialization.data(withJSONObject: m))
    }

    /// A session that saw a personal idea, a catalog one and a dismissed one while Ideas was on, then is told on or off.
    private func session(ideas on: Bool) throws -> Session {
        let s = Session(credentials: creds)
        s.apply(try frame(["type": "server.updated", "info": try info(ideas: true)]))
        s.apply(try frame(["type": "idea.upserted", "seq": 1, "idea": idea("catalog:inbox-plan", kind: "catalog", section: "Mail and calendar")]))
        s.apply(try frame(["type": "idea.upserted", "seq": 2, "idea": idea("idea_plan")]))
        s.apply(try frame(["type": "idea.upserted", "seq": 3, "idea": idea("idea_old", state: "dismissed")]))
        s.apply(try frame(["type": "server.updated", "info": try info(ideas: on)]))
        return s
    }

    private func check(_ surface: IdeasGate.Surface, on: Bool) throws {
        let s = try session(ideas: on)
        let gate = s.ideasGate
        XCTAssertEqual(gate.on, on)
        switch surface {
        case .ideasRow:
            XCTAssertEqual(gate.showsIdeasRow, on, "the rail's icon, the iPad's sidebar row, the iPhone's drawer row")
        case .ideasPage:
            XCTAssertEqual(gate.showsIdeasPage, on, "off: a page left open says Ideas is off")
        case .ideasList:
            XCTAssertEqual(s.ideas.map(\.id), on ? ["idea_plan", "catalog:inbox-plan"] : [], "a dismissed idea is never listed")
        case .ideaQuote:
            XCTAssertEqual(s.idea(for: try message(ideaId: "idea_plan"))?.title, on ? "I can idea_plan" : nil)
            XCTAssertNil(s.idea(for: try message(ideaId: nil)))
            XCTAssertEqual(gate.showsQuote(try message(ideaId: "idea_plan")), on)
        }
    }

    func testWithIdeasOffNothingOfItShowsAnywhere() throws {
        for surface in IdeasGate.Surface.allCases { try check(surface, on: false) }
    }

    func testWithIdeasOnEverythingIsBack() throws {
        for surface in IdeasGate.Surface.allCases { try check(surface, on: true) }
    }

    func testOffSaysHowToTurnItOn() {
        XCTAssertEqual(IdeasGate.offMessage, "Ideas is an alpha feature: turn it on in Settings → Alpha features.")
    }

    /// Unlike Friends, a server that doesn't list Ideas is older than it: no page, no ideas.list call.
    func testAServerWithoutIdeasHasItOff() throws {
        XCTAssertFalse(IdeasGate(info: nil).on, "nothing flashes in before the info is known")
        let old = try JSONDecoder().decode(ServerInfo.self, from: JSONSerialization.data(withJSONObject: try info(ideas: nil)))
        XCTAssertFalse(IdeasGate(info: old).on)
        XCTAssertTrue(FriendsGate(info: old).on, "Friends listed and on there")
        let on = try JSONDecoder().decode(ServerInfo.self, from: JSONSerialization.data(withJSONObject: try info(ideas: true)))
        XCTAssertTrue(IdeasGate(info: on).on)
    }

    /// Events keep the list current: a new personal idea goes first, one dismissed (here or elsewhere) leaves the list,
    /// a deleted one is gone; a started one keeps its place, with its ✓.
    func testEventsKeepTheListCurrent() throws {
        let s = try session(ideas: true)
        s.apply(try frame(["type": "idea.upserted", "seq": 4, "idea": idea("idea_new")]))
        XCTAssertEqual(s.ideas.map(\.id), ["idea_new", "idea_plan", "catalog:inbox-plan"])
        s.apply(try frame(["type": "idea.upserted", "seq": 5, "idea": idea("catalog:inbox-plan", kind: "catalog", state: "started", section: "Mail and calendar")]))
        XCTAssertEqual(s.ideas.last?.state, .started)
        s.apply(try frame(["type": "idea.upserted", "seq": 6, "idea": idea("idea_plan", state: "dismissed")]))
        XCTAssertEqual(s.ideas.map(\.id), ["idea_new", "catalog:inbox-plan"])
        s.apply(try frame(["type": "idea.deleted", "seq": 7, "ideaId": "idea_new"]))
        XCTAssertEqual(s.ideas.map(\.id), ["catalog:inbox-plan"])
        // Retired or deleted, it's still quoted in the chat where it was started.
        XCTAssertEqual(s.idea(for: try message(ideaId: "idea_new"))?.title, "I can idea_new")
    }

    /// The shared fixture (protocol/fixtures/ideas.json): a personal idea, an untouched catalog one (no timestamps),
    /// the same started, and the personal one dismissed with a reason.
    func testModelsDecodeTheFixture() throws {
        let ideas = try JSONDecoder().decode([Idea].self, from: Data(contentsOf: FixtureTests.dir.appendingPathComponent("ideas.json")))
        XCTAssertEqual(ideas.count, 4)
        XCTAssertEqual(ideas[0].kind, .personal)
        XCTAssertNil(ideas[0].section)
        XCTAssertEqual(ideas[0].parts.map(\.kind), [.space, .schedule])
        XCTAssertNotNil(ideas[0].expiresAt)
        XCTAssertEqual(ideas[1].kind, .catalog)
        XCTAssertEqual(ideas[1].section, "Mail and calendar")
        XCTAssertNil(ideas[1].createdAt, "a catalog idea nobody acted on")
        XCTAssertEqual(ideas[2].state, .started)
        XCTAssertNotNil(ideas[2].chatId)
        XCTAssertNotNil(ideas[2].startedAt)
        XCTAssertEqual(ideas[3].state, .dismissed)
        XCTAssertFalse(ideas[3].isListed)
        XCTAssertEqual(ideas[3].feedback, .tooSpecific)
        XCTAssertEqual(ideas[3].feedbackText, "I only follow Inter")
    }

    func testAPartOfANewerKindReadsAsATask() throws {
        let part = try JSONDecoder().decode(IdeaPart.self, from: Data(#"{"kind":"hologram","title":"t","detail":"d"}"#.utf8))
        XCTAssertEqual(part.kind, .task)
        XCTAssertEqual(try JSONDecoder().decode(IdeaPart.self, from: Data(#"{"kind":"memory","title":"t","detail":"d"}"#.utf8)).kind, .memory)
    }

    func testParamsLeaveOutWhatIsntSaid() throws {
        func json(_ e: some Encodable) throws -> NSDictionary {
            try JSONSerialization.jsonObject(with: JSONEncoder().encode(e)) as! NSDictionary
        }
        XCTAssertEqual(try json(IdeaStartParams(id: "i", skipParts: nil)), ["id": "i"])
        XCTAssertEqual(try json(IdeaStartParams(id: "i", skipParts: [1])), ["id": "i", "skipParts": [1]])
        XCTAssertEqual(try json(IdeaFeedbackParams(id: "i", feedback: .more)), ["id": "i", "feedback": "more"])
        XCTAssertEqual(try json(IdeaDismissParams(id: "i", reason: nil, text: nil)), ["id": "i"])
        XCTAssertEqual(try json(IdeaDismissParams(id: "i", reason: .notRelevant, text: "meh")), ["id": "i", "reason": "not_relevant", "text": "meh"])
        XCTAssertEqual(Idea.Feedback.dismissReasons.map(\.label),
                       ["Not relevant", "Too repetitive", "Too specific", "I don't like it", "I just want to hide it"])
    }

    /// The page: personal ideas first with no heading, then the catalog in its sections, in the server's order.
    func testCatalogSectionsAndPartsLeftOut() throws {
        let s = try session(ideas: true)
        s.apply(try frame(["type": "idea.upserted", "seq": 4, "idea": idea("catalog:space", kind: "catalog", section: "Spaces")]))
        s.apply(try frame(["type": "idea.upserted", "seq": 5, "idea": idea("catalog:triage", kind: "catalog", section: "Mail and calendar")]))
        let sections = IdeaSections.catalog(s.ideas)
        XCTAssertEqual(sections.map(\.title), ["Mail and calendar", "Spaces"])
        XCTAssertEqual(sections[0].ideas.map(\.id), ["catalog:inbox-plan", "catalog:triage"])
        XCTAssertEqual(IdeaPreview.skipped(parts: 4, included: [0, 2]), [1, 3])
        XCTAssertEqual(IdeaPreview.skipped(parts: 2, included: [0, 1]), [])
    }

    func testAMessageCarriesItsIdea() throws {
        XCTAssertEqual(try message(ideaId: "idea_plan").ideaId, "idea_plan")
        XCTAssertNil(try message(ideaId: nil).ideaId)
    }
}
