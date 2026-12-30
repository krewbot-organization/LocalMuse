import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

@MainActor
final class IdeasTests: XCTestCase {
    private var creds: ServerCredentials {
        ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: ["wss://192.0.2.1:47111"], fingerprint: "f", deviceId: "d1")
    }

    private func frame(_ json: [String: Any]) throws -> EventEnvelope {
        try JSONDecoder().decode(EventEnvelope.self, from: JSONSerialization.data(withJSONObject: json))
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

    private func session() throws -> Session {
        let s = Session(credentials: creds)
        s.apply(try frame(["type": "idea.upserted", "seq": 1, "idea": idea("catalog:inbox-plan", kind: "catalog", section: "Mail and calendar")]))
        s.apply(try frame(["type": "idea.upserted", "seq": 2, "idea": idea("idea_plan")]))
        s.apply(try frame(["type": "idea.upserted", "seq": 3, "idea": idea("idea_old", state: "dismissed")]))
        return s
    }

    func testOlderServerCannotRestoreIdeasSwitch() throws {
        let data = try Data(contentsOf: FixtureTests.dir.appendingPathComponent("server-info.json"))
        var info = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        info["alpha"] = ["friends", "ideas"].map { ["id": $0, "title": $0, "description": "d", "enabled": false] }
        let s = try session()
        s.apply(try frame(["type": "server.updated", "info": info]))
        XCTAssertEqual(AlphaFeatures.configurable(in: s.info).map(\.id), ["friends"])
        XCTAssertFalse(s.ideas.isEmpty)
    }

    func testIdeasWithoutAlphaSettings() throws {
        let s = try session()
        XCTAssertEqual(s.ideas.map(\.id), ["idea_plan", "catalog:inbox-plan"])
        XCTAssertEqual(s.idea(for: try message(ideaId: "idea_plan"))?.title, "I can idea_plan")
        XCTAssertNil(s.idea(for: try message(ideaId: nil)))
    }

    /// Events keep the list current: a new personal idea goes first, one dismissed (here or elsewhere) leaves the list,
    /// a deleted one is gone; a started one keeps its place, with its ✓.
    func testEventsKeepTheListCurrent() throws {
        let s = try session()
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

    /// The first chat's ideas: the three lowest that are new; a started one gives way, an older server has none.
    func testStarterIdeas() throws {
        let s = Session(credentials: creds)
        s.apply(try frame(["type": "idea.upserted", "seq": 1, "idea": idea("catalog:plain", kind: "catalog")]))
        XCTAssertTrue(s.starterIdeas.isEmpty)
        for (n, slug) in ["d", "c", "b", "a"].enumerated() {
            var x = idea("catalog:\(slug)", kind: "catalog")
            x["starter"] = 3 - n
            s.apply(try frame(["type": "idea.upserted", "seq": n + 2, "idea": x]))
        }
        XCTAssertEqual(s.starterIdeas.map(\.id), ["catalog:a", "catalog:b", "catalog:c"])
        var started = idea("catalog:a", kind: "catalog", state: "started")
        started["starter"] = 0
        s.apply(try frame(["type": "idea.upserted", "seq": 6, "idea": started]))
        XCTAssertEqual(s.starterIdeas.map(\.id), ["catalog:b", "catalog:c", "catalog:d"])
    }

    /// They wait for the whole greeting and go with the person's first message, typed or sent by an idea.
    func testStartersShowUntilTheFirstMessage() throws {
        func m(_ author: String, _ status: String = "complete") throws -> Message {
            try JSONDecoder().decode(Message.self, from: JSONSerialization.data(withJSONObject: [
                "id": UUID().uuidString, "chatId": "c1", "author": author, "status": status, "createdAt": 0,
                "parts": [["type": "text", "text": "Hi"]],
            ] as [String: Any]))
        }
        let done = try m("system"), greeting = try m("agent")
        XCTAssertTrue(ChatView.offersStarters([], busy: false, sending: false))
        XCTAssertFalse(ChatView.offersStarters([done], busy: false, sending: false))
        XCTAssertFalse(ChatView.offersStarters([done, try m("agent", "streaming")], busy: true, sending: false))
        XCTAssertTrue(ChatView.offersStarters([done, greeting], busy: false, sending: false))
        XCTAssertFalse(ChatView.offersStarters([done, greeting], busy: false, sending: true))
        XCTAssertFalse(ChatView.offersStarters([done, greeting, try m("user")], busy: false, sending: false))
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
        let s = try session()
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
