// The KrewBot account client (the cloud's protocol): the result box and the sign-in and status answers
// against the cloud's own vectors (protocol/fixtures/cloud/account-result.json), the nonces and signed objects against
// apple-join.json, and Sign in with Apple → status (renewing the token) → approval → voucher →
// sign-out against a stand-in service and a stand-in Apple sheet; then AccountJoin's joins.
import CryptoKit
import XCTest
@testable import LocalMuseCore

final class AccountTests: XCTestCase {
    override func tearDown() {
        Self.removeAccountItems()
        super.tearDown()
    }

    func testAccountTestsKeepTheirItemsOutOfTheAppsKeychain() {
        XCTAssertEqual(KrewBotAccount.keychainService, "KrewBot.account.tests")
    }

    func testTheAppAUITestLaunchesNeverReadsTheRealAccountItem() {
        XCTAssertEqual(KrewBotAccount.service(test: false, environment: [:]), "KrewBot.account")
        XCTAssertEqual(KrewBotAccount.service(test: false, environment: ["KREWBOT_UI_TEST_SERVER": "{}"]), "KrewBot.account.tests")
    }

    struct Vectors: Decodable {
        struct Result: Decodable {
            let privateJwk: [String: String]
            let requestId: String
            let box: String
            let plain: String
            let otherRequestId: String
        }

        struct Plain: Decodable { let plain: String }

        /// A status read in the token's last 30 days: the plain text inside its box, the renewed token.
        struct Status: Decodable {
            let plain: String
            let renewedToken: String
        }

        /// A voucher's answer: plain JSON, `{request, result: {voucher}}`; and its refusal's body past the
        /// account's vouchers this month.
        struct Voucher: Decodable {
            struct Answer: Decodable {
                let request: String
                let result: [String: String]
            }

            let did: String
            let answer: Answer
            let refusal: [String: JSONValue]
        }

        let result: Result
        let signIn: Plain
        let status: Status
        let voucher: Voucher
    }

    /// apple-join.json: the nonces, the account hash, an lm-join and approval chains.
    struct JoinVectors: Decodable {
        struct Key: Decodable { let did: String?; let aid: String?; let publicJwk: PublicJWK }
        struct Join: Decodable { let jws: String }
        struct Chain: Decodable {
            struct Case: Decodable { let name: String; let did: String; let chain: [String]; let valid: Bool }
            let root: String
            let devices: [Key]
            let cases: [Case]
        }

        let now: Double
        let sub: String
        let oh: String
        let device: Key
        let joinNonce: String
        let assistantNonce: String
        struct DeviceProof: Decodable { let purpose: String; let jws: String }
        let deviceProof: DeviceProof
        let assistant: Key
        let join: Join
        let chain: Chain
    }

    func vectors() throws -> Vectors {
        try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: FixtureTests.dir.appendingPathComponent("cloud/account-result.json")))
    }

    func joinVectors() throws -> JoinVectors {
        try JSONDecoder().decode(JoinVectors.self, from: Data(contentsOf: FixtureTests.dir.appendingPathComponent("cloud/apple-join.json")))
    }

    func testOpensTheCloudsBox() throws {
        let v = try vectors().result
        let key = try P256.KeyAgreement.PrivateKey(rawRepresentation: XCTUnwrap(Data(base64URL: v.privateJwk["d"]!)))
        let raw = key.publicKey.rawRepresentation
        XCTAssertEqual(raw.prefix(32).base64URL, v.privateJwk["x"])
        let plain = try OneTimeKey(key).open(v.box, requestId: v.requestId)
        XCTAssertEqual(String(decoding: plain, as: UTF8.self), v.plain)
        // Bound to its request: another row's id doesn't open it.
        XCTAssertThrowsError(try OneTimeKey(key).open(v.box, requestId: v.otherRequestId))
        XCTAssertThrowsError(try OneTimeKey().open(v.box, requestId: v.requestId))
    }

    /// JOIN_NONCE (SHA-256 of the label and the key's SPKI DER) and `oh`, as the cloud computes them.
    func testNoncesAndAccountHashMatchTheCloud() throws {
        let j = try joinVectors()
        XCTAssertEqual(try AccountKeys.joinNonce(j.device.publicJwk), j.joinNonce)
        XCTAssertEqual(try AccountKeys.assistantNonce(j.device.publicJwk, aid: XCTUnwrap(j.assistant.aid)), j.assistantNonce)
        XCTAssertEqual(AccountKeys.accountHash(sub: j.sub), j.oh)
        // The cloud's lm-devproof is the kind this app signs, by the device key.
        let proof = try Signed.verify(.devproof, j.deviceProof.jws, now: j.now, key: j.device.publicJwk)
        XCTAssertEqual(proof.claims["purpose"]?.stringValue, j.deviceProof.purpose)
    }

    /// The cloud's lm-join and lm-approve links verify here; the app's own lm-join carries what the assistant checks.
    #if os(macOS)
    /// The Mac signs in on Apple's web page; the answer comes back through the accounts service.
    func testTheMacsWebSignIn() throws {
        let url = AppleWebSignIn.authorizeURL(nonce: "N", state: "S", returnURL: URL(string: "https://accounts.test/v1/apple/return")!)
        let q = Dictionary(uniqueKeysWithValues: (URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        XCTAssertEqual(url.host, "appleid.apple.com")
        XCTAssertEqual(q, ["client_id": "com.krewbot.web.signin", "redirect_uri": "https://accounts.test/v1/apple/return", "response_type": "code id_token",
                           "response_mode": "form_post", "scope": "email", "nonce": "N", "state": "S"])
        let payload = Data(#"{"sub":"001234.abc.1234"}"#.utf8).base64URL
        let token = "h.\(payload).s"
        let c = try AppleWebSignIn.credential(from: URL(string: "krewbot://apple-signin?state=S&id_token=\(token)&code=c1")!, state: "S")
        XCTAssertEqual(c, AppleCredential(identityToken: token, authorizationCode: "c1", user: "001234.abc.1234"))
        // Another session's state, or another link: refused; Apple's cancel is quiet.
        XCTAssertThrowsError(try AppleWebSignIn.credential(from: URL(string: "krewbot://apple-signin?state=X&id_token=\(token)&code=c1")!, state: "S"))
        XCTAssertThrowsError(try AppleWebSignIn.credential(from: URL(string: "krewbot://pair?state=S&id_token=\(token)&code=c1")!, state: "S"))
        XCTAssertThrowsError(try AppleWebSignIn.credential(from: URL(string: "krewbot://apple-signin?state=S&error=user_cancelled_authorize")!, state: "S")) {
            XCTAssertEqual($0 as? AccountError, .cancelled)
        }
    }
    #endif

    func testJoinAndApprovalObjects() throws {
        let j = try joinVectors()
        let join = try Signed.verify(.join, j.join.jws, now: j.now, id: j.device.did)
        XCTAssertEqual(join.claims["aid"]?.stringValue, j.assistant.aid)
        XCTAssertEqual(join.claims["oh"]?.stringValue, j.oh)
        XCTAssertThrowsError(try Signed.verify(.approve, j.join.jws, now: j.now), "the kind is in the header")
        for c in j.chain.cases where c.valid {
            for link in c.chain {
                let v = try Signed.verify(.approve, link, now: j.now)
                XCTAssertEqual(v.claims["oh"]?.stringValue, j.oh, c.name)
                XCTAssertNotNil(v.claims["by"]?.stringValue, c.name)
            }
            if let last = c.chain.last { XCTAssertEqual(try Signed.verify(.approve, last, now: j.now).claims["did"]?.stringValue, c.did, c.name) }
        }
        let me = try DeviceIdentity.ephemeral()
        let mine = try Signed.verify(.join, RelayClient(identity: me).lmJoin(aid: j.assistant.aid!, oh: j.oh), now: Date().timeIntervalSince1970,
                                     id: me.did, maxAge: 120)
        XCTAssertEqual(Set(mine.claims.keys), ["aid", "did", "oh", "iat", "jti"])
        XCTAssertEqual(mine.claims["did"]?.stringValue, me.did)
        // With the account token's ID, which the gateway checks before a wake.
        let withTok = try Signed.verify(.join, RelayClient(identity: me).lmJoin(aid: j.assistant.aid!, oh: j.oh, tok: "t1"),
                                        now: Date().timeIntervalSince1970, id: me.did, maxAge: 120)
        XCTAssertEqual(withTok.claims["tok"]?.stringValue, "t1")
    }

    func testSignInAndStatusDecode() throws {
        let v = try vectors()
        let s = try JSONDecoder().decode(AccountStatus.self, from: Data(v.status.plain.utf8))
        XCTAssertEqual(s.maxDevices, MaxDevices(mac: 2, mobile: 2))
        XCTAssertEqual(s.hosted.first?.uptimeHours, 12.5)
        XCTAssertEqual(s.emailText, "Private email (via Apple)")
        XCTAssertEqual(s.code, "7Q4M-2XRT")
        XCTAssertEqual(s.assistants.first?.displayName, "Ada")
        XCTAssertEqual(s.approvals.first?.name, "iPad Pro")
        XCTAssertEqual(joinedNames(["Ada"]), "Ada")
        XCTAssertEqual(joinedNames(["Ada", "Bo"]), "Ada and Bo")
        XCTAssertEqual(joinedNames(["Ada", "Bo", "Cy"]), "Ada, Bo and Cy")
    }

    /// What the admin does to a secret result, in CryptoKit: for the stand-in service.
    static func seal(_ plain: String, to jwk: JSONValue, requestId: String) throws -> String {
        guard case .object(let o) = jwk, let x = o["x"]?.stringValue, let y = o["y"]?.stringValue,
              let xd = Data(base64URL: x), let yd = Data(base64URL: y) else { throw AccountError.refused("bad_key") }
        let their = try P256.KeyAgreement.PublicKey(rawRepresentation: xd + yd)
        let mine = P256.KeyAgreement.PrivateKey()
        let k = try mine.sharedSecretFromKeyAgreement(with: their)
            .hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data(), sharedInfo: Data("krewbot-result:\(requestId)".utf8), outputByteCount: 32)
        let box = try AES.GCM.seal(Data(plain.utf8), using: k, authenticating: Data(requestId.utf8))
        return [mine.publicKey.x963Representation, Data(box.nonce), box.ciphertext + box.tag].map(\.base64URL).joined(separator: ".")
    }

    /// A stand-in accounts service: Sign in with Apple, status, approvals, the log's entries, vouchers.
    final class Cloud: @unchecked Sendable {
        var paths: [String] = []
        var bodies: [String: [String: JSONValue]] = [:]
        /// The device that is the account's root (the first to sign in).
        var root = ""
        var approved = true
        var autoJoin = false
        /// The account's details hidden, as from a device waiting for approval.
        var hidden = false
        var assistants: [(aid: String, name: String, lastUsedAt: Double)] = []
        var approvals: [(id: String, did: String, name: String)] = []
        var signedOut = false
        var renew: String?
        var approverChain: [String] = []
        var approval = ""
        /// The hosted assistant a paid Checkout placed (nil: not yet).
        var placed: String?
        /// The answer about room; nil: a cloud that doesn't know the question.
        var room: String?
        /// An approved device says no to every ask.
        var denies = false
        /// The assistants whose subscription ended (paused).
        var ended: Set<String> = []
        /// What approvals/answer is refused with (nil: taken).
        var answerRefusal: String?
        /// What approvals/ask is refused with (nil: taken); whether it answers an approved device at once with its chain.
        var askRefusal: String?
        var askAnswers = false

        func status() -> String {
            let a = assistants.map { #"{"aid":"\#($0.aid)","name":"\#($0.name)","publicJwk":{"kty":"EC","crv":"P-256","x":"x","y":"y"},"relayUrl":"wss://relay.example","place":"hosted","lastUsedAt":\#($0.lastUsedAt)"#
                + (ended.contains($0.aid) ? #","subscription":{"state":"ended","autoRenew":false}"# : "") + "}" }
            let p = approvals.map { #"{"id":"\#($0.id)","did":"\#($0.did)","name":"\#($0.name)","platform":"ipad","createdAt":1794470400}"# }
            if hidden {
                return #"{"code":"","email":null,"emailPrivate":false,"autoJoin":\#(autoJoin),"plan":"free","status":"active","features":{"moveToCloud":false},"maxDevices":{"mac":1,"mobile":1},"hosted":[],"devices":[{"did":"","name":"iPhone","platform":"iphone","approvedAt":0},{"did":"","name":"iPhone","platform":"iphone","approvedAt":0},{"did":"","name":"Mac","platform":"mac","approvedAt":0}],"assistants":[],"approvals":[]}"#
            }
            return #"{"code":"7Q4M-2XRT","email":"ann@example.com","emailPrivate":false,"autoJoin":\#(autoJoin),"plan":"free","status":"active","features":{"moveToCloud":true,"cloudVouchers":false},"maxDevices":{"mac":1,"mobile":1},"hosted":[],"devices":[{"did":"\#(root)","name":"Mac","platform":"mac","approvedAt":1794470400,"lastUsedAt":1794470400}],"assistants":[\#(a.joined(separator: ","))],"approvals":[\#(p.joined(separator: ","))]"# + (renew.map { #","token":"\#($0)""# } ?? "") + "}"
        }

        func post(_ url: URL, _ body: [String: JSONValue]) throws -> RelayReply {
            let name = url.path.replacingOccurrences(of: "/v1/account/", with: "")
            paths.append(name)
            bodies[name] = body
            let id = UUID().uuidString.lowercased()
            func ok(_ result: JSONValue) throws -> RelayReply {
                RelayReply(200, try JSONEncoder().encode(["request": JSONValue.string(id), "result": result]))
            }
            func refuse(_ code: String) -> RelayReply { RelayReply(400, Data(#"{"error":"\#(code)"}"#.utf8)) }
            if signedOut, name != "apple" { return refuse("signed_out") }
            switch name {
            case "apple":
                guard body["identityToken"]?.stringValue?.hasPrefix("apple-") == true, case .object(let d)? = body["device"],
                      case .object(let jwk)? = d["jwk"], let x = jwk["x"]?.stringValue, let y = jwk["y"]?.stringValue else { return refuse("bad_token") }
                let did = try PublicJWK(x: x, y: y).keyId()
                if root.isEmpty { root = did }
                signedOut = false
                let plain = hidden ? #"{"token":"tok","code":"","email":null,"emailPrivate":false,"device":{"first":false,"approved":false},"autoJoin":\#(autoJoin),"root":"\#(root)"}"#
                    : #"{"token":"tok","code":"7Q4M-2XRT","email":"ann@example.com","emailPrivate":false,"device":{"first":\#(root == did),"approved":\#(root == did || approved)},"autoJoin":\#(autoJoin),"root":"\#(root)"}"#
                return try ok(.string(AccountTests.seal(plain, to: body["key"]!, requestId: id)))
            case "status": return try ok(.string(AccountTests.seal(status(), to: body["key"]!, requestId: id)))
            case "approvals/ask":
                if let askRefusal { return refuse(askRefusal) }
                if askAnswers { return try ok(.object(["id": .string("ask-1"), "approval": .string(approval), "chain": .array(approverChain.map(JSONValue.string))])) }
                return try ok(.object(["id": .string("ask-1")]))
            case "approvals/wait":
                if denies { return try ok(.object(["denied": .bool(true)])) }
                return try ok(.object(["approval": .string(approval), "chain": .array(approverChain.map(JSONValue.string))]))
            case "approvals/answer" where answerRefusal != nil: return refuse(answerRefusal!)
            case "approvals/answer", "devices/remove", "assistants/forget", "assistants/name", "settings", "sign-out", "cloud/apply-tier":
                return try ok(.object([:]))
            case "voucher": return try ok(.object(["voucher": .string("v-\(body["did"]?.stringValue ?? "")")]))
            case "move": return RelayReply(202, Data(#"{"request":"r2","secret":"s2"}"#.utf8))
            case "cloud/checkout", "cloud/portal":
                let url = name == "cloud/portal" ? "https://billing.stripe.com/p/session/test_1" : "https://checkout.stripe.com/c/pay/cs_test_a1"
                return try ok(.string(AccountTests.seal(#"{"url":"\#(url)"}"#, to: body["key"]!, requestId: id)))
            case "cloud/checkout/done": return try ok(.object(placed.map { ["aid": .string($0)] } ?? [:]))
            case "cloud/room":
                guard let room else { return RelayReply(404, Data(#"{"error":"not_found"}"#.utf8)) }
                return try ok(JSONDecoder().decode(JSONValue.self, from: Data(room.utf8)))
            default: return RelayReply(404, Data())
            }
        }
    }

    @MainActor
    static func account(_ cloud: Cloud, identity: DeviceIdentity, keychain: String = "krewbot-account-test-\(UUID().uuidString)",
                        base: URL = URL(string: "http://127.0.0.1:1")!, allowsCloud: @escaping @Sendable (URL) -> Bool = { _ in true }) -> KrewBotAccount {
        KrewBotAccount(service: AccountService(base: base, post: { url, body in try cloud.post(url, body) }), keychainAccount: keychain,
                       allowsCloud: allowsCloud,
                       apple: { nonce in AppleCredential(identityToken: "apple-\(nonce)", authorizationCode: "code", user: "001234.apple") },
                       identity: { identity })
    }

    @MainActor
    func testTheRootSignsInRenewsSignsAnApprovalAndSignsOut() async throws {
        let cloud = Cloud()
        cloud.assistants = [("kS3hzTtvdWHqx_zO5UqrmbfwtLRPrnhKnVpPAFh7vyc", "Ada", 1)]
        let me = try DeviceIdentity.ephemeral()
        let account = Self.account(cloud, identity: me)
        var left: Set<String>?
        account.onLeft = { left = $0 }
        try await account.signIn()
        XCTAssertTrue(account.signedIn)
        XCTAssertTrue(account.approved, "the first device is the root")
        XCTAssertEqual(account.chain, [])
        XCTAssertEqual(account.accountHash, AccountKeys.accountHash(sub: "001234.apple"))
        let signInToken = try "apple-\(AccountKeys.joinNonce(me.signer.publicJWK))"
        XCTAssertEqual(cloud.bodies["apple"]?["identityToken"]?.stringValue, signInToken)
        // With the device key's proof over that token.
        let proof = try Signed.verify(.devproof, XCTUnwrap(cloud.bodies["apple"]?["deviceProof"]?.stringValue), now: Date().timeIntervalSince1970,
                                      id: me.did, maxAge: 600)
        XCTAssertEqual(proof.claims["purpose"]?.stringValue, "sign-in")
        XCTAssertEqual(proof.claims["token"]?.stringValue, Data(SHA256.hash(data: Data(signInToken.utf8))).base64URL)
        XCTAssertEqual(account.emailText, "ann@example.com")
        XCTAssertEqual(account.accountCode, "7Q4M-2XRT")
        XCTAssertEqual(account.status?.assistants.map(\.aid), ["kS3hzTtvdWHqx_zO5UqrmbfwtLRPrnhKnVpPAFh7vyc"])
        // The sign-in's token is the account's only: an assistant gets one made for it.
        XCTAssertNil(account.freshJoinToken(aid: "kS3hzTtvdWHqx_zO5UqrmbfwtLRPrnhKnVpPAFh7vyc"))
        let forAda = try await account.joinToken(aid: "kS3hzTtvdWHqx_zO5UqrmbfwtLRPrnhKnVpPAFh7vyc")
        XCTAssertEqual(forAda, try "apple-\(AccountKeys.assistantNonce(me.signer.publicJWK, aid: "kS3hzTtvdWHqx_zO5UqrmbfwtLRPrnhKnVpPAFh7vyc"))")
        XCTAssertEqual(account.freshJoinToken(aid: "kS3hzTtvdWHqx_zO5UqrmbfwtLRPrnhKnVpPAFh7vyc"), forAda)
        XCTAssertNil(account.freshJoinToken(aid: "kS3hzTtvdWHqx_zO5UqrmbfwtLRPrnhKnVpPAFh7vyc", now: Date().addingTimeInterval(600)),
                     "an assistant takes it 10 minutes after its iat")
        XCTAssertNil(account.tokenId, "not an lm-account token here")

        cloud.renew = "tok2"
        try await account.refresh()
        try await account.removeDevice(did: "other")
        XCTAssertEqual(cloud.bodies["devices/remove"]?["token"]?.stringValue, "tok2", "the renewed token replaces the kept one")
        let entry = try Signed.verify(.acctlog, XCTUnwrap(cloud.bodies["devices/remove"]?["entry"]?.stringValue), now: Date().timeIntervalSince1970, id: me.did)
        XCTAssertEqual(entry.claims["op"]?.stringValue, "remove")
        XCTAssertEqual(entry.claims["did"]?.stringValue, "other")
        XCTAssertEqual(entry.claims["oh"]?.stringValue, account.accountHash)

        // The account shows the cloud's copy of the assistant's own name ("Your assistant" until it has sent one);
        // the app never names it on the account (its own naming is gone: renaming goes to the assistant itself).
        let aid = "kS3hzTtvdWHqx_zO5UqrmbfwtLRPrnhKnVpPAFh7vyc"
        XCTAssertEqual(account.assistantName(aid), account.status?.assistants.first?.name ?? "Your assistant")
        XCTAssertNil(cloud.bodies["assistants/name"])

        // Allow on the card: an lm-approve by this device, with its chain.
        let waiting = AccountStatus.Approval(id: "ask-9", did: "iPadDid", name: "iPad Pro", platform: "ipad", createdAt: nil)
        try await account.answer(waiting, allow: true)
        let approve = try Signed.verify(.approve, XCTUnwrap(cloud.bodies["approvals/answer"]?["approval"]?.stringValue),
                                        now: Date().timeIntervalSince1970, id: me.did)
        XCTAssertEqual(approve.claims["did"]?.stringValue, "iPadDid")
        XCTAssertEqual(approve.claims["by"]?.stringValue, me.did)
        XCTAssertEqual(approve.claims["name"]?.stringValue, "iPad Pro")
        XCTAssertEqual(cloud.bodies["approvals/answer"]?["chain"], .array([]))
        try await account.answer(waiting, allow: false)
        XCTAssertEqual(cloud.bodies["approvals/answer"]?["deny"], .bool(true))

        let voucher = try await account.voucher(did: me.did)
        XCTAssertEqual(voucher, "v-\(me.did)")
        try await account.signOut()
        XCTAssertFalse(account.signedIn)
        XCTAssertNil(account.status)
        XCTAssertEqual(left, ["kS3hzTtvdWHqx_zO5UqrmbfwtLRPrnhKnVpPAFh7vyc"], "the app forgets what it reached through the account")
        let out = try Signed.verify(.acctlog, XCTUnwrap(cloud.bodies["sign-out"]?["entry"]?.stringValue), now: Date().timeIntervalSince1970, id: me.did)
        XCTAssertEqual(out.claims["did"]?.stringValue, me.did)
    }

    /// A second device isn't approved: it asks, an approved one answers, and it keeps the approver's chain and the
    /// link naming it. Removed elsewhere, its next status read signs it out and says so.
    @MainActor
    func testASecondDeviceWaitsForApprovalThenKeepsItsChain() async throws {
        let cloud = Cloud()
        cloud.root = "rootDid"
        cloud.approved = false
        cloud.approverChain = ["link-a"]
        cloud.approval = "link-b"
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        try await account.signIn()
        XCTAssertTrue(account.signedIn)
        XCTAssertFalse(account.approved)
        try await account.askForApproval()
        XCTAssertEqual(cloud.bodies["approvals/ask"]?["device"]?["did"]?.stringValue, account.did)
        XCTAssertTrue(account.approved)
        XCTAssertEqual(account.chain, ["link-a", "link-b"])
        cloud.signedOut = true
        try await account.refresh()
        XCTAssertFalse(account.signedIn)
        XCTAssertTrue(account.signedOutElsewhere)
    }

    /// Approved: the status read while it waited was a waiting device's (no assistants, no code), so it's read again
    /// at once, not only at the next refresh.
    @MainActor
    func testApprovedTheStatusIsReadAgain() async throws {
        let cloud = Cloud()
        cloud.root = "rootDid"
        cloud.approved = false
        cloud.hidden = true
        cloud.assistants = [("kS3hzTtvdWHqx_zO5UqrmbfwtLRPrnhKnVpPAFh7vyc", "Ada", 1)]
        cloud.approverChain = ["link-a"]
        cloud.approval = "link-b"
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        try await account.signIn()
        try await account.refresh()
        XCTAssertEqual(account.status?.assistants.count, 0)
        cloud.hidden = false
        try await account.askForApproval()
        XCTAssertTrue(account.approved)
        XCTAssertEqual(account.status?.assistants.map(\.name), ["Ada"])
        XCTAssertEqual(account.accountCode, "7Q4M-2XRT")
    }

    /// With automatic join on, a second device asks by itself after signing in and keeps the chain it's answered
    /// (the cloud approves it at once). Seen 2026-12-07: a Mac signed in after the iPhone stayed unapproved and couldn't buy.
    @MainActor
    func testWithAutomaticJoinASecondDeviceIsApprovedBySigningIn() async throws {
        let cloud = Cloud()
        cloud.root = "rootDid"
        cloud.approved = false
        cloud.autoJoin = true
        cloud.approval = "admin-link"
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        try await account.signIn()
        for _ in 0..<100 where !account.approved { try await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertEqual(cloud.bodies["approvals/ask"]?["device"]?["did"]?.stringValue, account.did)
        XCTAssertTrue(account.approved)
        XCTAssertEqual(account.chain, ["admin-link"])
    }

    /// Waiting for approval, the cloud hides the account's details: no code or email to show, what was kept stays,
    /// and the waiting line names each kind of device once.
    @MainActor
    func testADeviceWaitingForApprovalShowsNoAccountDetails() async throws {
        let pending = try JSONSerialization.jsonObject(with: Data(contentsOf: FixtureTests.dir.appendingPathComponent("cloud/account-result.json"))) as! [String: Any]
        let st = try JSONDecoder().decode(AccountStatus.self, from: Data(((pending["pendingStatus"] as! [String: Any])["plain"] as! String).utf8))
        XCTAssertEqual(st.code, "")
        XCTAssertNil(KrewBotAccount.standIn(status: st).accountCode)

        let cloud = Cloud()
        cloud.root = "rootDid"
        cloud.approved = false
        cloud.hidden = true
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        try await account.signIn()
        XCTAssertNil(account.accountCode)
        XCTAssertNil(account.emailText)
        XCTAssertEqual(account.otherDeviceNames, ["iPhone", "Mac"])
        cloud.hidden = false
        try await account.refresh()
        XCTAssertEqual(account.accountCode, "7Q4M-2XRT")
        cloud.hidden = true
        try await account.refresh()
        XCTAssertEqual(account.accountCode, "7Q4M-2XRT")
        XCTAssertEqual(account.emailText, "ann@example.com")
    }

    /// Security review: the token goes to the paired server only for the accounts service it came from, and a
    /// published app follows a server's cloud.url only to the publisher's services.
    @MainActor
    func testTheTokenGoesOnlyToItsIssuerAndPublishedAppsFollowOnlyThePublishersServices() async throws {
        let issuer = URL(string: "https://krewbot-staging-accounts.fly.dev")!
        let published: @Sendable (URL) -> Bool = { PublishedBuild.origin(of: $0).map(PublishedBuild.accountsOrigins.contains) == true }
        let keychain = "krewbot-account-test-\(UUID().uuidString)"
        let me = try DeviceIdentity.ephemeral()
        let account = Self.account(Cloud(), identity: me, keychain: keychain, base: KrewBotAccount.defaultURL, allowsCloud: published)
        // Signed out, a published app ignores a server's accounts service that isn't the publisher's.
        account.use(cloud: URL(string: "https://accounts.attacker.example")!)
        XCTAssertEqual(account.service.base, KrewBotAccount.defaultURL)
        account.use(cloud: issuer)
        XCTAssertEqual(account.service.base, issuer, "staging's is the publisher's")
        XCTAssertThrowsError(try account.token(forServerCloud: nil)) { XCTAssertEqual(($0 as? AccountError)?.code, "signed_out") }
        try await account.signIn()
        XCTAssertTrue(account.signedIn)
        // The token goes to a server whose cloud.url is the issuer (any spelling of its origin), never another.
        XCTAssertEqual(try account.token(forServerCloud: "https://krewbot-staging-accounts.fly.dev"), "tok")
        XCTAssertEqual(try account.token(forServerCloud: "https://KREWBOT-staging-accounts.fly.dev/"), "tok")
        for other in ["https://accounts.attacker.example", "https://krewbot-accounts.fly.dev", "http://krewbot-staging-accounts.fly.dev",
                      "https://krewbot-staging-accounts.fly.dev:444", "https://krewbot-staging-accounts.fly.dev.evil.example"] {
            XCTAssertThrowsError(try account.token(forServerCloud: other), other) { XCTAssertEqual(($0 as? AccountError)?.code, "other_cloud") }
        }
        // A server naming no cloud uses the default: not this token's issuer.
        XCTAssertThrowsError(try account.token(forServerCloud: nil)) { XCTAssertEqual(($0 as? AccountError)?.code, "other_cloud") }
        // The move goes with the token, once; the server asks about a waiting one later.
        let moved = try await account.sendMove("mv", key: .object(["kty": .string("EC")]), serverCloud: issuer.absoluteString)
        XCTAssertEqual(moved.status, 202)
        await XCTAssertThrowsErrorAsync(try await account.sendMove("mv", key: .null, serverCloud: "https://accounts.other.example"))
        // An email sign-in kept by an older version is retired: signed out, nothing carried over.
        try RelayKeychain.write(JSONEncoder().encode(["email": "ann@example.com", "token": "tok", "cloud": issuer.absoluteString]),
                                account: keychain, service: KrewBotAccount.keychainService)
        let reopened = Self.account(Cloud(), identity: me, keychain: keychain, base: KrewBotAccount.defaultURL, allowsCloud: published)
        XCTAssertFalse(reopened.signedIn)
        XCTAssertNil(try RelayKeychain.read(account: keychain, service: KrewBotAccount.keychainService))
    }

    func testOnlyThePublishersAccountsServicesArePinned() {
        let pinned = { PublishedBuild.origin(of: URL(string: $0)!).map(PublishedBuild.accountsOrigins.contains) == true }
        XCTAssertTrue(pinned("https://krewbot-accounts.fly.dev"))
        XCTAssertTrue(pinned("https://krewbot-staging-accounts.fly.dev/v1/account/apple"))
        XCTAssertFalse(pinned("https://krewbot-accounts.fly.dev.evil.example"))
        XCTAssertFalse(pinned("http://krewbot-accounts.fly.dev"))
        XCTAssertFalse(pinned("https://user@evil.example"))
        XCTAssertTrue(PublishedBuild.allowsAccounts(URL(string: "https://anything.example")!), "a test runner isn't an app")
    }

    func testDeviceLimitTextSaysHowManyAndWhen() throws {
        let resetsAt = Date(timeIntervalSince1970: 1_796_083_200) // 2026-12-01T00:00:00Z, as the vector's refusal
        let us = Locale(identifier: "en_US")
        XCTAssertEqual(AccountError.deviceLimitText(limit: 3, resetsAt: resetsAt, locale: us),
                       "This account has confirmed 3 devices this month. You can add another on Dec 1 or use another account.")
        // Midnight UTC is still Nov 30 in New York, but the month resets on the 1st.
        try inTimeZone("America/New_York") {
            XCTAssertEqual(AccountError.deviceLimitText(limit: 1, resetsAt: resetsAt, locale: us),
                           "This account has confirmed 1 device this month. You can add another on Dec 1 or use another account.")
        }
        XCTAssertEqual(AccountError.deviceLimit(limit: 3, resetsAt: resetsAt).errorDescription,
                       AccountError.deviceLimitText(limit: 3, resetsAt: resetsAt))
    }
}

// MARK: - AccountJoin

extension AccountTests {
    static func creds(aid: String) -> ServerCredentials {
        ServerCredentials(serverId: "s-\(aid)", name: aid, token: "", addresses: [], fingerprint: "", deviceId: "d",
                          relay: RelayCredentials(relayURL: URL(string: "wss://relay.example")!, aid: aid,
                                                  assistantKey: PublicJWK(x: "x", y: "y"), pass: "p", deviceId: "d"))
    }

    @MainActor
    func testSigningOutDuringAppleSheetDiscardsLateCredentials() async throws {
        for joining in [true, false] {
            let cloud = Cloud(), me = try DeviceIdentity.ephemeral()
            @MainActor final class Hook { var action: (() async throws -> Void)? }
            let hook = Hook()
            let service = AccountService(base: URL(string: "http://127.0.0.1:1")!, post: { try cloud.post($0, $1) })
            let account = KrewBotAccount(service: service, keychainAccount: "test-\(UUID())", allowsCloud: { _ in true },
                apple: { nonce in
                    try await hook.action?()
                    return AppleCredential(identityToken: "apple-" + nonce, authorizationCode: "code", user: "001234.apple")
                }, identity: { me })
            try await account.signIn()
            hook.action = { [weak account] in try await account?.signOut() }
            do {
                if joining { _ = try await account.joinToken(aid: "H") } else { try await account.signIn() }
                XCTFail("Stale Apple response accepted")
            } catch AccountError.cancelled {}
            XCTAssertFalse(account.signedIn)
            XCTAssertNil(account.freshJoinToken(aid: "H"))
        }
    }

    @MainActor
    func testRefreshCannotSignInAgainAfterSignOut() async throws {
        let cloud = Cloud()
        let me = try DeviceIdentity.ephemeral()
        @MainActor final class Hook {
            var action: (() async throws -> Void)?
        }
        let hook = Hook()
        let service = AccountService(base: URL(string: "http://127.0.0.1:1")!, post: { url, body in
            let reply = try cloud.post(url, body)
            if url.lastPathComponent == "status" { try await hook.action?() }
            return reply
        })
        let account = KrewBotAccount(service: service, keychainAccount: "test-\(UUID())", allowsCloud: { _ in true },
            apple: { nonce in AppleCredential(identityToken: "apple-" + nonce, authorizationCode: "code", user: "001234.apple") },
            identity: { me })
        try await account.signIn()
        hook.action = { [weak account] in try await account?.signOut() }
        try await account.refresh()
        XCTAssertFalse(account.signedIn)
        XCTAssertNil(account.status)
        if account.signedIn { try await account.signOut() }
    }

    @MainActor
    func testAccountJoinCannotRestoreAccessAfterSignOut() async throws {
        for late in [false, true] {
            let cloud = Cloud()
            let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
            try await account.signIn()
            cloud.assistants = [("H", "Ada", 1)]
            try await account.refresh()
            let join = AccountJoin(account: account)
            var joined: [ServerCredentials] = []
            join.have = { joined }
            join.onJoined = { joined.append($0) }
            account.onLeft = { _ in join.reset() }
            join.join = { a, _, _ in
                if late { try await account.signOut() }
                return Self.creds(aid: a.aid)
            }
            await join.joinAll()
            if late {
                XCTAssertTrue(joined.isEmpty)
                XCTAssertTrue(join.states.isEmpty)
            } else {
                XCTAssertEqual(joined.count, 1)
                XCTAssertEqual(joined.first?.joinedAccount, account.accountHash)
                try await account.signOut()
            }
        }
    }

    /// One already here (paired by code) counts as joined: matched by the assistant's key, its aid.
    @MainActor
    func testMissingMatchesByAidAndJoinsOnlyHostedOnes() throws {
        let plain = try vectors().status.plain
        var s = try JSONDecoder().decode(AccountStatus.self, from: Data(plain.utf8))
        var other = try XCTUnwrap(s.assistants.first)
        other.aid = "B"
        s.assistants.append(other)
        // An older cloud's Mac entry is never joined.
        var mac = other
        mac.aid = "M"
        mac.place = "mac"
        s.assistants.append(mac)
        let have = [Self.creds(aid: "kS3hzTtvdWHqx_zO5UqrmbfwtLRPrnhKnVpPAFh7vyc")]
        XCTAssertEqual(AccountJoin.missing(s.assistants, have: have).map(\.aid), ["B"])
        XCTAssertEqual(AccountJoin.missing(s.assistants, have: []).count, 2)
        XCTAssertEqual(s.hostedAssistants.map(\.aid), ["kS3hzTtvdWHqx_zO5UqrmbfwtLRPrnhKnVpPAFh7vyc", "B"])
    }

    // Each hosted assistant's subscription, from the cloud's own vector; Delete account waits while one
    // renews; cancelled but paid for, the days left are said to be lost; ended, nothing waits.
    func testTheSubscriptionDecidesWhetherDeleteWaits() throws {
        var s = try JSONDecoder().decode(AccountStatus.self, from: Data(try vectors().status.plain.utf8))
        let sub = try XCTUnwrap(s.assistants.first?.subscription)
        XCTAssertEqual(sub, AccountStatus.Subscription(state: "active", autoRenew: true, endsAt: 1_797_062_400))
        XCTAssertTrue(s.hasHostedAssistant, "Get a private server hides")
        XCTAssertTrue(s.deleteWaitsForCancel)
        XCTAssertFalse(s.paidDaysLeft)
        s.assistants[0].subscription?.autoRenew = false
        XCTAssertFalse(s.deleteWaitsForCancel)
        XCTAssertTrue(s.paidDaysLeft)
        s.assistants[0].subscription = AccountStatus.Subscription(state: "ended", autoRenew: false)
        XCTAssertFalse(s.deleteWaitsForCancel)
        XCTAssertFalse(s.paidDaysLeft)
        XCTAssertTrue(s.assistants[0].subscription?.ended == true)
        // An admin-made one has none: nothing waits.
        s.assistants[0].subscription = nil
        XCTAssertFalse(s.deleteWaitsForCancel)
        s.assistants = []
        XCTAssertFalse(s.hasHostedAssistant)
    }

    // A code pairing carries this device's Apple sign-in only while it's fresh (no sheet for a code that may not
    // need it); a hosted assistant's `sign_in_needed` is said in words, and a paused one too.
    @MainActor
    func testAnInviteCarriesOnlyAFreshSignIn() async throws {
        let account = Self.account(Cloud(), identity: try DeviceIdentity.ephemeral())
        XCTAssertNil(Pairing.inviteGrant(account, aid: "A"), "signed out: nothing")
        try await account.signIn()
        XCTAssertNil(Pairing.inviteGrant(account, aid: "A"), "Never the sign-in's own token")
        let token = try await account.joinToken(aid: "A")
        let grant = try XCTUnwrap(Pairing.inviteGrant(account, aid: "A"))
        XCTAssertEqual(grant.apple, token)
        XCTAssertNil(Pairing.inviteGrant(account, aid: "B"), "made for A only")
        XCTAssertNil(Pairing.inviteGrant(account, aid: nil))
        XCTAssertEqual(grant.chain, [])
        XCTAssertTrue(RelayError.refused("sign_in_needed").localizedDescription.contains("Sign in with Apple"))
        XCTAssertEqual(RelayError.from(["code": .string("asleep"), "reason": .string("subscription_ended")]), .refused("subscription_ended"))
        XCTAssertTrue(RelayError.refused("subscription_ended").localizedDescription.contains("paused"))
    }

    // A hosted assistant whose machine keeps dying as it boots: its wakes are refused until it's looked at. Said in
    // words, in the chat's banner too, and retried (not pair again, not a stop).
    func testAnAssistantThatIsntStartingIsSaidInWordsAndRetried() {
        let e = RelayError.from(["code": .string("asleep"), "reason": .string("not_starting")])
        XCTAssertEqual(e, .refused("not_starting"))
        XCTAssertEqual(e.localizedDescription, "Your assistant isn't starting. We've been told and are looking into it.")
        let shown = Routing.connectionError(e)
        XCTAssertEqual(shown, .relayUnreachable("Your assistant isn't starting. We've been told and are looking into it."))
        XCTAssertFalse(shown.needsPairing)
        XCTAssertFalse(shown.stopsRetrying)
        XCTAssertFalse(Routing.terminalRelayCodes.contains("not_starting"))
        // Pairing again can't help it: the banner doesn't offer it.
        XCTAssertTrue(shown.isNotStarting)
        XCTAssertFalse(ConnectionError.relayUnreachable(RelayError.refused("asleep").localizedDescription).isNotStarting)
        XCTAssertFalse(ConnectionError.unauthorized.isNotStarting)
    }

    // The cloud's new refusals, in words (`update_app` never reaches this app: it's for older builds).
    func testTheRedesignsRefusalsAreSaidInWords() {
        XCTAssertTrue(AccountError.refused("subscription_active").localizedDescription.contains("Manage subscription"))
        XCTAssertEqual(AccountError.refused("one_per_account").localizedDescription, "At the moment you can only have one hosted server.")
    }

    @MainActor
    func testWhatAJoinsRefusalLeavesTheRowIn() {
        // A banned account's hosted assistant: the relay's ban, not "Waking…".
        XCTAssertEqual(AccountJoin.state(after: RelayError.refused("assistant_banned")), .refused("This assistant can't be reached through KrewBot."))
        XCTAssertEqual(AccountJoin.state(after: RelayError.refused("approval_needed")), .approval)
        for c in ["not_fresh", "bad_token", "removed_key"] { XCTAssertEqual(AccountJoin.state(after: RelayError.refused(c)), .needsApple, c) }
        for c in ["account_off", "wrong_account"] { XCTAssertEqual(AccountJoin.state(after: RelayError.refused(c)), .gone, c) }
        XCTAssertEqual(AccountJoin.state(after: AccountError.cancelled), .needsApple)
        // Past the relay's limit with the account's vouchers used: the row says until when.
        let used = AccountError.deviceLimit(limit: 3, resetsAt: Date(timeIntervalSince1970: 1_800_000_000))
        XCTAssertEqual(AccountJoin.state(after: used), .full(used.localizedDescription))
        XCTAssertEqual(AccountJoin.state(after: URLError(.timedOut)), .waking, "asleep or offline: it joins when it's next up")
        XCTAssertEqual(AccountJoin.state(after: RelayError.refused("subscription_ended")), .paused)
        // Not starting: said, not "Waking…", and joined again on the next try (not removed).
        XCTAssertEqual(AccountJoin.state(after: RelayError.refused("not_starting")),
                       .refused("Your assistant isn't starting. We've been told and are looking into it."))
        // Refused for a reason of the relay's or the assistant's own: its words, not "Waking…".
        for c in ["unsupported_version", "device_banned", "attest_unsupported", "relay_not_allowed", "self_built", "bad_proof", "assistant_banned"] {
            XCTAssertEqual(AccountJoin.state(after: RelayError.refused(c)), .refused(RelayError.refused(c).localizedDescription), c)
        }
        // The account's assistants are hosted: never "Waiting for your Mac".
        XCTAssertEqual(AccountJoin.text(.waking, name: "Ada"), "Waking your assistant…")
        XCTAssertEqual(AccountJoin.text(.needsApple, name: "Ada"), "Add your assistant Ada")
        XCTAssertEqual(AccountJoin.text(.approval, name: "Ada"), "Waiting for approval on your other devices")
        XCTAssertNil(AccountJoin.text(.gone, name: "Ada"))
    }

    /// Signed in, not approved: each assistant not here waits for its own token (the sign-in's is the account's
    /// only), one sheet each; one that needs approval is joined again once approved, with the same token; approved, the
    /// rest join on its key and chain; an asleep one waits; the most recently used comes to the front.
    @MainActor
    func testJoinsEveryAssistantOnTheAccountThenOpensTheMostRecent() async throws {
        let cloud = Cloud()
        cloud.root = "rootDid"
        cloud.approved = false
        cloud.approverChain = []
        cloud.approval = "link"
        cloud.assistants = [("A", "Ada", 5), ("B", "Bo", 9), ("C", "Cy", 1), ("D", "Di", 2)]
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        let join = AccountJoin(account: account)
        var here = [Self.creds(aid: "D")] // paired by code already
        join.have = { here }
        join.onJoined = { here.append($0) }
        var opened: String?
        join.onOpen = { opened = $0 }
        // The joins run at once (a task group): their calls are recorded under a lock.
        final class Seen: @unchecked Sendable {
            private let lock = NSLock()
            private var all: [(String, String, [String])] = []
            var calls: [(String, String, [String])] { lock.withLock { all } }
            func add(_ call: (String, String, [String])) { lock.withLock { all.append(call) } }
        }
        let seen = Seen()
        join.join = { a, oh, proof in
            seen.add((a.aid, proof.apple ?? "", proof.chain))
            switch a.aid {
            case "B" where proof.chain.isEmpty: throw RelayError.refused("approval_needed")
            case "C": throw URLError(.timedOut)
            default: return Self.creds(aid: a.aid)
            }
        }
        await join.joinAll() // signed out: nothing
        XCTAssertTrue(seen.calls.isEmpty)
        try await account.signIn()
        await join.joinAll()
        XCTAssertTrue(seen.calls.isEmpty, "no token made for any of them yet")
        XCTAssertEqual(join.rows.map(\.state), [.needsApple, .needsApple, .needsApple])
        try await join.add("B")
        XCTAssertEqual(seen.calls.map(\.0), ["B", "B"])
        XCTAssertEqual(Set(seen.calls.map(\.1)), [try "apple-\(AccountKeys.assistantNonce(XCTUnwrap(account.publicKey), aid: "B"))"],
                       "its own token, the same again once approved")
        XCTAssertEqual(seen.calls.last?.2, ["link"], "joined again with the chain once approved")
        await join.joinAll()
        XCTAssertEqual(Set(seen.calls.map(\.0)), ["A", "B", "C"], "D is here already")
        XCTAssertEqual(seen.calls.last { $0.0 == "A" }?.1, "", "approved now: on its key and chain")
        XCTAssertEqual(Set(here.compactMap(\.relay?.aid)), ["A", "B", "D"])
        XCTAssertEqual(join.rows.map(\.assistant.aid), ["C"])
        XCTAssertEqual(join.rows.first?.state, .waking)
        XCTAssertEqual(opened, "B", "the one used most recently on the account")
        XCTAssertFalse(join.connecting)
        join.reset()
        XCTAssertTrue(join.rows.isEmpty)
    }

    /// The first run's rows (owner, 2026-12-07): one not starting, or waking, is joined again every 30 s while the screen
    /// shows, never with Apple's sheet; the loop ends once no row is stuck.
    @MainActor
    func testStuckRowsAreJoinedAgainUntilNoneIsStuckWithNoSheet() async throws {
        let cloud = Cloud()
        cloud.assistants = [("A", "Ada", 1)]
        let sheets = Sheets()
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral(), sheets: sheets)
        try await account.signIn() // the root: approved
        XCTAssertEqual(sheets.shown, 1)
        let join = AccountJoin(account: account)
        var here: [ServerCredentials] = []
        join.have = { here }
        join.onJoined = { here.append($0) }
        let answers: [Error?] = [RelayError.refused("not_starting"), RelayError.refused("asleep"), RelayError.refused("not_starting"), nil]
        var joins = 0
        join.join = { a, _, _ in
            let i = await MainActor.run { joins += 1; return joins - 1 }
            if let e = answers[min(i, answers.count - 1)] { throw e }
            return Self.creds(aid: a.aid)
        }
        await join.joinAll()
        XCTAssertEqual(join.rows.first?.state, AccountJoin.state(after: RelayError.refused("not_starting")))
        XCTAssertTrue(join.stuck)
        await join.rejoinWhileStuck(every: .milliseconds(20)) // returns once none is stuck
        XCTAssertEqual(joins, 4, "not starting, waking, not starting, joined")
        XCTAssertFalse(join.stuck)
        XCTAssertEqual(here.compactMap(\.relay?.aid), ["A"])
        XCTAssertEqual(sheets.shown, 1, "never Apple's sheet")

        // Nothing stuck: no join. Stuck, the screen gone (its task cancelled): the loop ends.
        await join.rejoinWhileStuck(every: .milliseconds(20))
        XCTAssertEqual(joins, 4)
        here = []
        cloud.assistants = [("B", "Bo", 2)]
        try await account.refresh()
        join.join = { _, _, _ in await MainActor.run { joins += 1 }; throw RelayError.refused("not_starting") }
        await join.joinAll()
        XCTAssertTrue(join.stuck)
        let loop = Task { await join.rejoinWhileStuck(every: .milliseconds(20)) }
        // Until it joined again at least twice (a slow runner takes longer than 20 ms a round).
        let deadline = ContinuousClock.now + .seconds(5)
        while joins <= 6, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        loop.cancel()
        await loop.value
        let after = joins
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(joins, after, "no join once the screen is gone")
        XCTAssertGreaterThan(after, 6, "joined again while it showed")
    }

    /// A second device, not approved: its Apple token for an assistant lasts 9 minutes. A row still not starting after
    /// that can't be joined without asking: it says "Add your assistant" (one tap, one Face ID), and the loop ends.
    @MainActor
    func testAnUnapprovedDevicesStuckRowAsksForAppleOnceItsTokenIsOldAndTheLoopEnds() async throws {
        let cloud = Cloud()
        cloud.assistants = [("A", "Ada", 1)]
        cloud.root = "rootDid"
        cloud.approved = false
        let sheets = Sheets()
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral(), sheets: sheets)
        try await account.signIn()
        XCTAssertFalse(account.approved)
        let join = AccountJoin(account: account)
        join.have = { [] }
        let joins = Proofs()
        join.join = { _, _, proof in joins.add(proof); throw RelayError.refused("not_starting") }
        try await join.add("A") // a tap: a token, then not starting
        XCTAssertEqual(join.rows.first?.state, AccountJoin.state(after: RelayError.refused("not_starting")))
        XCTAssertTrue(join.stuck)
        let shown = sheets.shown
        if let t = account.freshJoinToken(aid: "A") { account.dropJoinToken(t) } // 9 minutes on
        let loop = Task { await join.rejoinWhileStuck(every: .milliseconds(20)) }
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(join.rows.first?.state, .needsApple, "Add your assistant")
        XCTAssertFalse(join.stuck)
        loop.cancel()
        await loop.value
        XCTAssertEqual(sheets.shown, shown, "no sheet by itself")
        XCTAssertEqual(joins.all.count, 1, "nothing sent without a token")
    }

    /// A row's tap while the loop is about to join (Apple's sheet up): the loop's join doesn't run meanwhile, so the
    /// tap's own join, with its new token, does (it was dropped: the loop's join was under way).
    @MainActor
    func testATapWhileTheLoopJoinsIsntDropped() async throws {
        let cloud = Cloud()
        cloud.assistants = [("A", "Ada", 1)]
        final class Gate: @unchecked Sendable {
            private let lock = NSLock()
            private var shut = false
            private var n = 0
            var closed: Bool {
                get { lock.withLock { shut } }
                set { lock.withLock { shut = newValue } }
            }
            var sheets: Int { lock.withLock { n } }
            func next() -> Int { lock.withLock { n += 1; return n } }
        }
        let gate = Gate()
        let account = KrewBotAccount(service: AccountService(base: URL(string: "http://127.0.0.1:1")!, post: { url, body in try cloud.post(url, body) }),
                                     keychainAccount: "krewbot-account-test-\(UUID().uuidString)", allowsCloud: { _ in true },
                                     apple: { nonce in
                                         while gate.closed { try await Task.sleep(for: .milliseconds(10)) }
                                         return AppleCredential(identityToken: "apple-\(nonce)-\(gate.next())", authorizationCode: "code", user: "001234.apple")
                                     },
                                     identity: { try DeviceIdentity.ephemeral() })
        try await account.signIn() // the root: approved, joins on its key alone
        let join = AccountJoin(account: account)
        var here: [ServerCredentials] = []
        join.have = { here }
        join.onJoined = { here.append($0) }
        // Not starting, but for a join with the tap's new token (the second sheet's).
        join.join = { a, _, proof in
            try await Task.sleep(for: .milliseconds(200))
            guard proof.apple?.hasSuffix("-2") == true else { throw RelayError.refused("not_starting") }
            return Self.creds(aid: a.aid)
        }
        if let t = account.freshJoinToken(aid: "A") { account.dropJoinToken(t) }
        await join.joinAll()
        XCTAssertTrue(join.stuck)
        gate.closed = true
        let tap = Task { try await join.add("A") } // its sheet is up
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(join.adding)
        let loop = Task { await join.joinAll() } // the loop's join, meanwhile
        try await Task.sleep(for: .milliseconds(50))
        gate.closed = false // Face ID done
        try await tap.value
        await loop.value
        XCTAssertEqual(here.compactMap(\.relay?.aid), ["A"], "the tap joined it")
        XCTAssertEqual(gate.sheets, 2)
    }

    /// Only a row waiting on the assistant (not starting, or asleep: being woken) or on the network keeps the loop
    /// going. One the relay rate-limits, a busy assistant, past the monthly limit or the account's vouchers: not
    /// joined again every 30 s for ever.
    @MainActor
    func testOnlyNotStartingAsleepOrNetworkRowsAreStuck() async throws {
        let cloud = Cloud()
        cloud.assistants = [("A", "Ada", 1)]
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        try await account.signIn() // the root: approved
        let join = AccountJoin(account: account)
        join.have = { [] }
        let errors: [(Error, Bool)] = [
            (RelayError.refused("rate_limited"), false), (RelayError.refused("busy"), false), (RelayError.refused("too_many"), false),
            (RelayError.monthlyLimit(resetsAt: Date()), false), (AccountError.deviceLimit(limit: 3, resetsAt: Date()), false),
            (RelayError.refused("asleep"), true), (RelayError.refused("not_starting"), true), (RelayError.timedOut, true),
            (RelayError.closed("dropped"), true), (RelayError.noTurn, true), (AccountError.unreachable, true), (URLError(.timedOut), true),
            (RelayError.refused("timeout"), true), (RelayError.refused("resting"), true),
        ]
        for (error, stuck) in errors {
            join.join = { _, _, _ in throw error }
            await join.joinAll()
            XCTAssertEqual(join.stuck, stuck, "\(error)")
        }
        // A rate-limited row: the loop ends at once.
        join.join = { _, _, _ in throw RelayError.refused("rate_limited") }
        await join.joinAll()
        await join.rejoinWhileStuck(every: .milliseconds(20))
        XCTAssertEqual(join.rows.first?.state, .waking)
    }

    /// Not starting for an hour, knocked every 30 s: a relay timeout or a dropped connection on one of the knocks
    /// doesn't end the loop (the row would say "Waking your assistant…" for good); the next knocks still come.
    @MainActor
    func testANetworkBlipDoesntEndTheLoop() async throws {
        let cloud = Cloud()
        cloud.assistants = [("A", "Ada", 1)]
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        try await account.signIn() // the root: approved
        let join = AccountJoin(account: account)
        join.have = { [] }
        let knocks = Proofs()
        join.join = { _, _, proof in
            knocks.add(proof)
            switch knocks.all.count {
            case 1: throw RelayError.refused("not_starting")
            case 2: throw RelayError.timedOut
            case 3: throw URLError(.networkConnectionLost)
            default: throw RelayError.refused("rate_limited") // ends it
            }
        }
        await join.joinAll()
        XCTAssertEqual(join.rows.first?.state, AccountJoin.notStarting)
        let loop = Task { await join.rejoinWhileStuck(every: .milliseconds(20)) }
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(knocks.all.count, 4, "joined again after the timeout and after the dropped connection")
        loop.cancel()
        await loop.value
    }

    /// The relay's `timeout` and `resting` replies to a join read "Waking your assistant…": a stuck row that gets
    /// one is joined again, not left saying it until the person taps.
    @MainActor
    func testARelayTimeoutOrRestingDoesntEndTheLoop() async throws {
        for code in ["timeout", "resting"] {
            let cloud = Cloud()
            cloud.assistants = [("A", "Ada", 1)]
            let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
            try await account.signIn() // the root: approved
            let join = AccountJoin(account: account)
            join.have = { [] }
            let knocks = Proofs()
            join.join = { _, _, proof in
                knocks.add(proof)
                switch knocks.all.count {
                case 1: throw RelayError.refused("not_starting")
                case 2, 3: throw RelayError.refused(code)
                default: throw RelayError.refused("rate_limited") // ends it
                }
            }
            await join.joinAll()
            XCTAssertEqual(join.rows.first?.state, AccountJoin.notStarting)
            let loop = Task { await join.rejoinWhileStuck(every: .milliseconds(20)) }
            try await Task.sleep(for: .milliseconds(500))
            XCTAssertEqual(knocks.all.count, 4, "joined again after the relay's \(code)")
            XCTAssertEqual(join.rows.first?.state, .waking, code)
            loop.cancel()
            await loop.value
        }
    }

    /// The loop's joins knock once: no 90 s of knocks every 2 s while the relay says asleep (a first join's do).
    @MainActor
    func testTheLoopsJoinsKnockOnce() async throws {
        let cloud = Cloud()
        cloud.assistants = [("A", "Ada", 1)]
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        try await account.signIn()
        let join = AccountJoin(account: account)
        join.have = { [] }
        let once = Proofs()
        join.join = { _, _, proof in
            if AccountJoin.knockOnce.get() { once.add(proof) }
            throw RelayError.refused(once.all.count < 2 ? "asleep" : "rate_limited")
        }
        await join.joinAll()
        XCTAssertTrue(once.all.isEmpty, "a first join waits for the wake")
        await join.rejoinWhileStuck(every: .milliseconds(20))
        XCTAssertEqual(once.all.count, 2, "the loop's knock once")
    }

    /// Added after the sign-in went stale: "Sign in again to add it", then one sheet joins it.
    @MainActor
    func testAStaleSignInLeavesAnAddRowThatOneSheetJoins() async throws {
        let cloud = Cloud()
        cloud.assistants = [("A", "Ada", 1)]
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        try await account.signIn()
        let join = AccountJoin(account: account)
        var here: [ServerCredentials] = []
        join.have = { here }
        join.onJoined = { here.append($0) }
        join.join = { a, _, _ in Self.creds(aid: a.aid) }
        join.ownAid = "A"
        await join.joinAll()
        XCTAssertTrue(here.isEmpty, "this Mac's own assistant is never joined")
        join.ownAid = nil
        cloud.assistants.append(("B", "Bo", 2))
        try await account.refresh()
        await join.joinAll() // approved (the root): on its key alone
        XCTAssertEqual(here.compactMap(\.relay?.aid).sorted(), ["A", "B"])
    }

    /// (Simulator run against staging, 2026-12-02): signed in during one launch, the server bought in a later one
    /// (or more than 10 minutes on): the approved device joins it on its key and chain alone, no row, no sheet. Not
    /// approved, it waits as "Sign in again to add it"; a removed key (refused removed_key) is back to one sheet.
    @MainActor
    func testALaterLaunchJoinsANewServerWithNoSheetWhenApproved() async throws {
        let cloud = Cloud()
        let sheets = Sheets()
        let me = try DeviceIdentity.ephemeral()
        let keychain = "krewbot-account-test-\(UUID().uuidString)"
        func account() -> KrewBotAccount {
            KrewBotAccount(service: AccountService(base: URL(string: "http://127.0.0.1:1")!, post: { url, body in try cloud.post(url, body) }),
                           keychainAccount: keychain, allowsCloud: { _ in true },
                           apple: { nonce in AppleCredential(identityToken: "apple-\(nonce)-\(sheets.next())", authorizationCode: "code", user: "001234.apple") },
                           identity: { me })
        }
        try await account().signIn() // the first launch: the root
        XCTAssertEqual(sheets.shown, 1)
        let later = account() // the next launch: no token kept
        XCTAssertTrue(later.approved)
        XCTAssertNil(later.freshJoinToken(aid: "H"))
        cloud.assistants = [("H", "Ada", 1)] // bought now
        try await later.refresh()
        let join = AccountJoin(account: later)
        var here: [ServerCredentials] = []
        join.have = { here }
        join.onJoined = { here.append($0) }
        let seen = Proofs()
        join.join = { a, _, proof in
            seen.add(proof)
            if seen.removed, proof.apple == nil { throw RelayError.refused("removed_key") }
            return Self.creds(aid: a.aid)
        }
        await join.joinAll()
        XCTAssertEqual(here.compactMap(\.relay?.aid), ["H"])
        XCTAssertEqual(seen.all, [AccountProof(apple: nil, chain: [])], "on its key and chain alone")
        XCTAssertTrue(join.rows.isEmpty)
        XCTAssertEqual(sheets.shown, 1, "no sheet")
        // Its key removed meanwhile: refused, the row asks for one sheet, which joins it.
        here = []
        seen.removed = true
        await join.joinAll()
        XCTAssertEqual(join.rows.first?.state, .needsApple)
        try await join.add("H")
        XCTAssertEqual(sheets.shown, 2)
        XCTAssertNotNil(seen.all.last?.apple)
        XCTAssertEqual(here.compactMap(\.relay?.aid), ["H"])
    }

    /// Audit 13: on a hosted assistant, Remove of another owner device that came in through this device's account
    /// files the account's signed removal (out of every assistant), and the confirmation says so; a guest's, one that
    /// came in another way, this device itself, or a self-hosted assistant's: this assistant only, as before.
    @MainActor
    func testRemovingAnOwnerDeviceOnAHostedAssistantRemovesItFromTheAccount() async throws {
        let account = Self.account(Cloud(), identity: try DeviceIdentity.ephemeral())
        try await account.signIn() // the root: approved
        let oh = try XCTUnwrap(account.accountHash)
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "AccountTests.\(UUID().uuidString)"))
        var creds = Self.creds(aid: "H")
        let selfHosted = Session(credentials: creds, draftStore: defaults)
        creds.relay?.gatewayURL = URL(string: "https://gateway.example")
        let hosted = Session(credentials: creds, draftStore: defaults)
        func device(_ id: String, via: String? = "account", role: String? = "owner", on: String? = oh, did: String? = "did") -> Device {
            Device(id: id, name: "iPad", platform: .iphone, isHost: false, pairedAt: 0, lastSeenAt: nil, connected: false, relay: true,
                   account: on, joinedVia: via, did: did, role: role)
        }
        XCTAssertTrue(hosted.removesFromAccount(device("x"), account: account))
        XCTAssertTrue(hosted.removeTitle(device("x"), account: account).contains("from your KrewBot account"))
        XCTAssertFalse(selfHosted.removesFromAccount(device("x"), account: account))
        XCTAssertFalse(hosted.removesFromAccount(device("x", role: "guest"), account: account), "guests: this assistant only")
        XCTAssertFalse(hosted.removesFromAccount(device("x", via: "invite"), account: account))
        XCTAssertFalse(hosted.removesFromAccount(device("x", on: "another"), account: account))
        XCTAssertFalse(hosted.removesFromAccount(device("x", did: nil), account: account))
        XCTAssertFalse(hosted.removesFromAccount(device("d"), account: account), "this device signs out instead")
        XCTAssertEqual(hosted.removeTitle(device("x", role: "guest"), account: account), "Remove iPad?")
    }

    /// A device that isn't approved still needs a fresh sign-in: with none, its rows wait and nothing is sent.
    @MainActor
    func testALaterLaunchWithoutApprovalWaitsForASignIn() async throws {
        let cloud = Cloud()
        cloud.root = "rootDid"
        cloud.approved = false
        let keychain = "krewbot-account-test-\(UUID().uuidString)"
        let me = try DeviceIdentity.ephemeral()
        try await Self.account(cloud, identity: me, keychain: keychain).signIn()
        let later = Self.account(cloud, identity: me, keychain: keychain)
        XCTAssertFalse(later.approved)
        cloud.assistants = [("H", "Ada", 1)]
        try await later.refresh()
        let join = AccountJoin(account: later)
        join.have = { [] }
        let seen = Proofs()
        join.join = { a, _, proof in
            seen.add(proof)
            return Self.creds(aid: a.aid)
        }
        await join.joinAll()
        XCTAssertTrue(seen.all.isEmpty)
        XCTAssertEqual(join.rows.first?.state, .needsApple)
    }
}

extension AccountTests {
    /// The proofs the joins were sent with (they run in a task group), and whether the stand-in refuses a removed key.
    final class Proofs: @unchecked Sendable {
        private let lock = NSLock()
        private var proofs: [AccountProof] = []
        private var isRemoved = false
        var all: [AccountProof] { lock.withLock { proofs } }
        var removed: Bool {
            get { lock.withLock { isRemoved } }
            set { lock.withLock { isRemoved = newValue } }
        }
        func add(_ p: AccountProof) { lock.withLock { proofs.append(p) } }
    }

    /// Apple's sheet giving a new token each time it's shown (the stand-in's is always the same).
    final class Sheets: @unchecked Sendable {
        private let lock = NSLock()
        private var n = 0
        var shown: Int { lock.withLock { n } }
        func next() -> Int { lock.withLock { n += 1; return n } }
    }

    @MainActor
    static func account(_ cloud: Cloud, identity: DeviceIdentity, sheets: Sheets) -> KrewBotAccount {
        KrewBotAccount(service: AccountService(base: URL(string: "http://127.0.0.1:1")!, post: { url, body in try cloud.post(url, body) }),
                       keychainAccount: "krewbot-account-test-\(UUID().uuidString)", allowsCloud: { _ in true },
                       apple: { nonce in AppleCredential(identityToken: "apple-\(nonce)-\(sheets.next())", authorizationCode: "code", user: "001234.apple") },
                       identity: { identity })
    }

    /// 2026-12-02: an assistant refused the sign-in's token (bad_token) and the app offered it again on every retry and
    /// tap until it aged out. Refused, it's dropped: retries wait, and a tap asks Apple for a new one, once.
    @MainActor
    func testARefusedTokenIsntOfferedAgainAndATapGetsANewOne() async throws {
        let cloud = Cloud()
        cloud.assistants = [("A", "Ada", 1)]
        // Not approved (an approved device would retry on its key alone).
        cloud.root = "rootDid"
        cloud.approved = false
        let sheets = Sheets()
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral(), sheets: sheets)
        try await account.signIn()
        let first = try await account.joinToken(aid: "A") // a tap on its row
        let join = AccountJoin(account: account)
        var here: [ServerCredentials] = []
        join.have = { here }
        join.onJoined = { here.append($0) }
        final class Offered: @unchecked Sendable {
            private let lock = NSLock()
            private var all: [String] = []
            var tokens: [String] { lock.withLock { all } }
            func add(_ t: String) { lock.withLock { all.append(t) } }
        }
        let seen = Offered()
        join.join = { a, _, proof in
            seen.add(proof.apple ?? "")
            if proof.apple == first { throw RelayError.refused("bad_token") }
            return Self.creds(aid: a.aid)
        }
        await join.joinAll()
        XCTAssertEqual(join.rows.first?.state, .needsApple)
        XCTAssertNil(account.freshJoinToken(aid: "A"), "the refused token isn't kept")
        await join.joinAll() // a retry (the first run's loop, a status read): nothing to offer, nothing sent
        XCTAssertEqual(seen.tokens, [first])
        try await join.add("A")
        XCTAssertEqual(sheets.shown, 3, "one new sheet for the tap")
        XCTAssertEqual(seen.tokens.count, 2)
        XCTAssertNotEqual(seen.tokens.last, first)
        XCTAssertEqual(here.compactMap(\.relay?.aid), ["A"])
    }

    /// 2026-12-02: taps on a row while its join ran started more. A tap while a join is under way does nothing (the rows
    /// don't take taps then: `busy`).
    @MainActor
    func testATapWhileAJoinRunsStartsNothing() async throws {
        let cloud = Cloud()
        cloud.assistants = [("A", "Ada", 1)]
        let sheets = Sheets()
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral(), sheets: sheets)
        try await account.signIn()
        let join = AccountJoin(account: account)
        join.have = { [] }
        final class Gate: @unchecked Sendable {
            private let lock = NSLock()
            private var waiting: CheckedContinuation<Void, Never>?
            private var calls = 0
            var count: Int { lock.withLock { calls } }
            func hold() async { await withCheckedContinuation { c in lock.withLock { calls += 1; waiting = c } } }
            func open() { lock.withLock { waiting?.resume(); waiting = nil } }
        }
        let gate = Gate()
        join.join = { a, _, _ in
            await gate.hold()
            return Self.creds(aid: a.aid)
        }
        let running = Task { await join.joinAll() }
        for _ in 0..<200 where gate.count == 0 { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(join.busy)
        try await join.add("A")
        XCTAssertEqual(sheets.shown, 1, "no sheet, no second join while one runs")
        gate.open()
        await running.value
        XCTAssertEqual(gate.count, 1)
        XCTAssertFalse(join.busy)
    }

    /// 2026-12-02: two subscriptions listed at once (TestFlight): the one Apple's renewal status follows is the one
    /// shown, so a cancelled one reads "Ends …", not "Active until …".
    /// 2026-12-07: with automatic join on, a device the owner denied (one the account removed before waits for an
    /// Allow) was asked for again at every status read, a new card for the owner each time. A deny holds for the
    /// sign-in; the person can ask again (the waiting screen's Ask again).
    @MainActor
    func testADeniedDeviceIsntAskedForAgainByItself() async throws {
        let cloud = Cloud()
        cloud.root = "rootDid"
        cloud.approved = false
        cloud.autoJoin = true
        cloud.denies = true
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        let asks = { cloud.paths.filter { $0 == "approvals/ask" }.count }
        try await account.signIn()
        for _ in 0..<200 where asks() == 0 || account.waitingForApproval { try await Task.sleep(nanoseconds: 5_000_000) }
        XCTAssertEqual(asks(), 1)
        for _ in 0..<3 {
            try await account.refresh()
            for _ in 0..<20 where !account.waitingForApproval { try await Task.sleep(nanoseconds: 2_000_000) }
            for _ in 0..<200 where account.waitingForApproval { try await Task.sleep(nanoseconds: 5_000_000) }
        }
        XCTAssertEqual(asks(), 1, "no new card at each status read")
        XCTAssertFalse(account.approved)
        XCTAssertEqual(account.askRefusal, .refused("denied"))
        await account.askAgain()
        for _ in 0..<200 where asks() < 2 || account.waitingForApproval { try await Task.sleep(nanoseconds: 5_000_000) }
        XCTAssertEqual(asks(), 2, "the person asked again")
        cloud.denies = false
        cloud.approval = "admin-link"
        await account.askAgain()
        for _ in 0..<200 where !account.approved { try await Task.sleep(nanoseconds: 5_000_000) }
        XCTAssertEqual(account.chain, ["admin-link"])
        XCTAssertNil(account.askRefusal)
    }

    /// A denied ask isn't left as "Waiting for approval": the row is a tap that asks again (and nothing asks by itself),
    /// with why under it. The approver's card goes when another device answered it or its hour is over, saying so.
    @MainActor
    func testADeniedAskLeavesARowThatAsksAgainAndAStaleCardGoes() async throws {
        let cloud = Cloud()
        cloud.root = "rootDid"
        cloud.approved = false
        cloud.denies = true
        cloud.assistants = [("A", "Ada", 1)]
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        let join = AccountJoin(account: account)
        var here: [ServerCredentials] = []
        join.have = { here }
        join.onJoined = { here.append($0) }
        join.join = { a, _, proof in
            if proof.chain.isEmpty { throw RelayError.refused("approval_needed") }
            return Self.creds(aid: a.aid)
        }
        let asks = { cloud.paths.filter { $0 == "approvals/ask" }.count }
        try await account.signIn()
        try await join.add("A")
        XCTAssertEqual(join.rows.map(\.state), [.needsApple], "not left waiting")
        XCTAssertEqual(account.askRefusal?.localizedDescription, "Your other device didn't allow this one. You can ask again in an hour.")
        await join.joinAll()
        XCTAssertEqual(asks(), 1, "nothing asks again by itself")
        XCTAssertEqual(join.rows.map(\.state), [.needsApple])
        cloud.denies = false
        cloud.approval = "link"
        try await join.add("A")
        XCTAssertEqual(asks(), 2)
        XCTAssertEqual(here.compactMap(\.relay?.aid), ["A"])

        // The approver: answered on another device: its card goes, and says so.
        let other = Cloud()
        other.approvals = [("ask-1", "iPadDid", "iPad Pro")]
        let approver = Self.account(other, identity: try DeviceIdentity.ephemeral())
        try await approver.signIn()
        let card = try XCTUnwrap(approver.status?.approvals.first)
        other.answerRefusal = "answered"
        do {
            try await approver.answer(card, allow: true)
            XCTFail("refused")
        } catch {
            XCTAssertEqual(error.localizedDescription, "One of your devices already answered that request.")
        }
        XCTAssertEqual(approver.status?.approvals, [])
    }

    /// Ask again on the waiting screen: approved, the account's assistants are joined at once (not left as "Add your
    /// assistant" rows).
    @MainActor
    func testAskAgainJoinsOnceApproved() async throws {
        let cloud = Cloud()
        cloud.root = "rootDid"
        cloud.approved = false
        cloud.denies = true
        cloud.assistants = [("A", "Ada", 1)]
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        let join = AccountJoin(account: account)
        var here: [ServerCredentials] = []
        join.have = { here }
        join.onJoined = { here.append($0) }
        join.join = { a, _, proof in
            if proof.chain.isEmpty { throw RelayError.refused("approval_needed") }
            return Self.creds(aid: a.aid)
        }
        try await account.signIn()
        try await join.add("A")
        XCTAssertEqual(join.rows.map(\.state), [.needsApple])
        cloud.denies = false
        cloud.approval = "link"
        await join.askAgain()
        XCTAssertTrue(account.approved)
        XCTAssertEqual(here.compactMap(\.relay?.aid), ["A"])
        XCTAssertTrue(join.rows.isEmpty)
    }

    /// Only an answer to the ask is a refusal to show: the cloud's limit, its 5xx or no connection are retried as
    /// before (the join rows stay). `approved` isn't one either (the purchase goes on to the cloud). An approved
    /// device's ask answered at once with its chain is taken without waiting.
    @MainActor
    func testOnlyAnAnswerToTheAskIsARefusal() async throws {
        let cloud = Cloud()
        cloud.root = "rootDid"
        cloud.approved = false
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        try await account.signIn()
        for code in ["rate_limited", "internal", "try_later", "approved"] {
            cloud.askRefusal = code
            await XCTAssertThrowsErrorAsync(try await account.askForApproval())
            XCTAssertNil(account.askRefusal, code)
        }
        cloud.askRefusal = nil
        cloud.askAnswers = true
        cloud.approverChain = ["root-link"]
        cloud.approval = "mine"
        try await account.askForApproval()
        XCTAssertEqual(account.chain, ["root-link", "mine"])
        XCTAssertFalse(cloud.paths.contains("approvals/wait"))
    }

    /// An ask answered after this device signed out is dropped: no refusal shown, no approval kept. A new sign-in
    /// starts with no refusal from the last.
    @MainActor
    func testAnAskAnsweredAfterSigningOutIsDropped() async throws {
        final class Gate: @unchecked Sendable {
            var waiting: CheckedContinuation<Void, Never>?
            var reached = false
        }
        let cloud = Cloud()
        cloud.root = "rootDid"
        cloud.approved = false
        cloud.denies = true
        let gate = Gate()
        let me = try DeviceIdentity.ephemeral()
        let account = KrewBotAccount(service: AccountService(base: URL(string: "http://127.0.0.1:1")!, post: { url, body in
            if url.path.hasSuffix("approvals/wait"), !gate.reached {
                await withCheckedContinuation { c in
                    gate.waiting = c
                    gate.reached = true
                }
            }
            return try cloud.post(url, body)
        }), keychainAccount: "krewbot-account-test-\(UUID().uuidString)", allowsCloud: { _ in true },
            apple: { nonce in AppleCredential(identityToken: "apple-\(nonce)", authorizationCode: "code", user: "001234.apple") },
            identity: { me })
        try await account.signIn()
        let ask = Task { try? await account.askForApproval() }
        for _ in 0..<200 where !gate.reached { try await Task.sleep(nanoseconds: 5_000_000) }
        try await account.signOut()
        gate.waiting?.resume()
        await ask.value
        XCTAssertNil(account.askRefusal, "not for a sign-in that ended")
        XCTAssertFalse(account.signedIn, "nothing saved again")

        try await account.signIn()
        await XCTAssertThrowsErrorAsync(try await account.askForApproval())
        XCTAssertEqual(account.askRefusal, .refused("denied"))
        try await account.signIn()
        XCTAssertNil(account.askRefusal, "a new sign-in starts afresh")
    }

    /// A second tap on Check again while the first one's ask is under way does nothing: it would drop that ask and raise
    /// a second card on the other devices.
    @MainActor
    func testADoubleTapOnCheckAgainAsksOnce() async throws {
        final class Gate: @unchecked Sendable {
            var waiting: CheckedContinuation<Void, Never>?
            var asks = 0
        }
        let cloud = Cloud()
        cloud.root = "rootDid"
        cloud.approved = false
        cloud.approval = "link"
        let gate = Gate()
        let me = try DeviceIdentity.ephemeral()
        let account = KrewBotAccount(service: AccountService(base: URL(string: "http://127.0.0.1:1")!, post: { url, body in
            if url.path.hasSuffix("approvals/ask") {
                gate.asks += 1
                if gate.asks == 1 { await withCheckedContinuation { gate.waiting = $0 } }
            }
            return try cloud.post(url, body)
        }), keychainAccount: "krewbot-account-test-\(UUID().uuidString)", allowsCloud: { _ in true },
            apple: { nonce in AppleCredential(identityToken: "apple-\(nonce)", authorizationCode: "code", user: "001234.apple") },
            identity: { me })
        try await account.signIn()
        let first = Task { await account.askAgain() }
        for _ in 0..<200 where gate.waiting == nil { try await Task.sleep(nanoseconds: 5_000_000) }
        await account.askAgain() // the second tap
        gate.waiting?.resume()
        await first.value
        XCTAssertEqual(gate.asks, 1)
        XCTAssertTrue(account.approved)
    }

    /// The same on the waiting screen's button (the join after it would otherwise ask again).
    @MainActor
    func testADoubleTapOnTheWaitingScreensButtonAsksOnce() async throws {
        final class Gate: @unchecked Sendable {
            var waiting: CheckedContinuation<Void, Never>?
            var asks = 0
        }
        let cloud = Cloud()
        cloud.root = "rootDid"
        cloud.approved = false
        cloud.denies = true
        cloud.assistants = [("A", "Ada", 1)]
        let gate = Gate()
        let me = try DeviceIdentity.ephemeral()
        let account = KrewBotAccount(service: AccountService(base: URL(string: "http://127.0.0.1:1")!, post: { url, body in
            if url.path.hasSuffix("approvals/ask") {
                gate.asks += 1
                if gate.asks == 2 { await withCheckedContinuation { gate.waiting = $0 } }
            }
            return try cloud.post(url, body)
        }), keychainAccount: "krewbot-account-test-\(UUID().uuidString)", allowsCloud: { _ in true },
            apple: { nonce in AppleCredential(identityToken: "apple-\(nonce)", authorizationCode: "code", user: "001234.apple") },
            identity: { me })
        let join = AccountJoin(account: account)
        join.have = { [] }
        join.join = { _, _, _ in throw RelayError.refused("approval_needed") }
        try await account.signIn()
        try await join.add("A") // asked once, denied: its row waits for a tap
        XCTAssertEqual(gate.asks, 1)
        let first = Task { await join.askAgain() }
        for _ in 0..<200 where gate.waiting == nil { try await Task.sleep(nanoseconds: 5_000_000) }
        await join.askAgain() // the second tap: denied answers would come back at once and its join would ask again
        XCTAssertEqual(gate.asks, 2, "the first tap's ask only")
        gate.waiting?.resume()
        await first.value
    }

    /// "Ask again in an hour" only where the cloud holds the deny that long (auto-join on).
    @MainActor
    func testADenySaysAnHourOnlyWithAutoJoin() async throws {
        let cloud = Cloud()
        cloud.root = "rootDid"
        cloud.approved = false
        cloud.denies = true
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        try await account.signIn()
        await XCTAssertThrowsErrorAsync(try await account.askForApproval())
        XCTAssertEqual(account.askRefusalText, "Your other device didn't allow this one.", "auto-join off")
        cloud.autoJoin = true
        try await account.refresh()
        XCTAssertEqual(account.askRefusalText, "Your other device didn't allow this one. You can ask again in an hour.")
    }

    /// Set it up after a try that left the new server gone (not on the relay yet): it's joined now, not skipped.
    @MainActor
    func testSetUpJoinsAServerAnEarlierTryLeftGone() async throws {
        let cloud = Cloud()
        cloud.assistants = [("A", "Ada", 1)]
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        let join = AccountJoin(account: account)
        var here: [ServerCredentials] = []
        join.have = { here }
        join.onJoined = { here.append($0) }
        var onRelay = false
        join.join = { a, _, _ in
            guard onRelay else { throw RelayError.refused("account_off") }
            return Self.creds(aid: a.aid)
        }
        try await account.signIn() // the root: joins on its key
        await join.joinAll()
        XCTAssertEqual(join.states["A"], .gone)
        onRelay = true
        await join.joinAll()
        XCTAssertTrue(here.isEmpty, "a gone one isn't tried again by itself")
        try await join.setUp("A")
        XCTAssertEqual(here.compactMap(\.relay?.aid), ["A"])
    }

    /// The approvals' refusals are said as what happened, not "Try again later".
    func testApprovalRefusalsAreSaidInWords() {
        let later = AccountError.refused("something_new").localizedDescription
        for c in ["denied", "expired", "answered", "bad_approval", "approved"] {
            XCTAssertNotEqual(AccountError.refused(c).localizedDescription, later, c)
        }
    }

    /// A paused hosted assistant (its subscription ended) on a new iPhone: "paused", with Resubscribe, not "Waking…"
    /// forever, even when the relay only says asleep.
    @MainActor
    func testAPausedAssistantIsPausedNotWaking() async throws {
        let cloud = Cloud()
        cloud.assistants = [("A", "Ada", 1)]
        cloud.ended = ["A"]
        let account = Self.account(cloud, identity: try DeviceIdentity.ephemeral())
        let join = AccountJoin(account: account)
        join.have = { [] }
        join.join = { _, _, _ in throw RelayError.refused("asleep") }
        try await account.signIn() // the root: joins on its key
        await join.joinAll()
        XCTAssertEqual(join.rows.map(\.state), [.paused])
        XCTAssertEqual(AccountJoin.text(.paused, name: "Ada"),
                       "Your subscription ended, so Ada is paused. Its data is kept: resubscribe to bring it back.")
        // Running: asleep is waking, as before.
        cloud.ended = []
        try await account.refresh()
        await join.joinAll()
        XCTAssertEqual(join.rows.map(\.state), [.waking])
    }

    func testTheSubscriptionShownIsTheOneAppleFollows() {
        let day = { (d: Double) in Date(timeIntervalSince1970: d * 86400) }
        let listed: [(id: UInt64, ends: Date)] = [(854604, day(10)), (993320, day(11))]
        let pick = { (renewals: [UInt64: Bool]) in
            CloudSubscription.current(listed, originalID: \.id, expires: \.ends, renewals: renewals).map { ($0.entitlement.id, $0.renews) }
        }
        XCTAssertEqual(pick([854604: false])?.0, 854604)
        XCTAssertEqual(pick([854604: false])?.1, false)
        XCTAssertEqual(pick([:])?.0, 993320, "no status: the latest ending")
        XCTAssertNil(pick([:])?.1 ?? nil)
        XCTAssertNil(CloudSubscription.current([(id: UInt64, ends: Date)](), originalID: \.id, expires: \.ends, renewals: [:]))
    }
}

func XCTAssertThrowsErrorAsync(_ expr: @autoclosure () async throws -> some Any, file: StaticString = #filePath, line: UInt = #line) async {
    do {
        _ = try await expr()
        XCTFail("no error thrown", file: file, line: line)
    } catch {}
}

extension XCTestCase {
    /// Removes what account tests kept in the Keychain: everything under the tests' own service.
    static func removeAccountItems() {
        // Never the app's own service (a build where it isn't the tests' would sweep the person's items).
        guard KrewBotAccount.keychainService.hasSuffix(".tests") else { return }
        SecItemDelete([kSecClass as String: kSecClassGenericPassword,
                       kSecAttrService as String: KrewBotAccount.keychainService] as CFDictionary)
    }
}
