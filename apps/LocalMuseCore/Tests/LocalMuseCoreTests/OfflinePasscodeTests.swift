// The offline app lock (decision of 2026-11-12, "offline check, synced"): unlocking checks this device's copy
// of the passcode when it has an up-to-date one (offline, asleep), the server otherwise (waiting for the
// connection); wrong tries against the copy wait; the copy goes when it's stale, the passcode is turned off,
// or the device is unpaired. Against the real test server.
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

@MainActor
final class OfflinePasscodeTests: XCTestCase {
    var server: TestServer!
    let store = MemoryPasscodeStore()

    override func setUp() async throws {
        server = try TestServer()
    }

    override func tearDown() async throws {
        server?.stop()
    }

    func eventually(_ timeout: TimeInterval = 30, _ what: String = "condition", _ cond: @escaping @MainActor () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !cond() {
            if Date() > deadline {
                XCTFail("Timed out waiting for \(what)")
                return
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
    }

    final class Gate { var reachable = true }

    func session(_ gate: Gate) throws -> Session {
        let s = Session(credentials: server.hostCredentials)
        s.offlinePasscodes = store
        s.offlinePasscodeIterations = 1000 // quick; a real copy has ≥ 600k rounds
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        s.dial = {
            guard gate.reachable else { throw ConnectionError.unreachable("test: offline") }
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        return s
    }

    /// A host connection of its own, as another device would change the passcode.
    func otherDevice() async throws -> Connection {
        let c = Connection(endpoint: try XCTUnwrap(server.hostCredentials.endpoints.first))
        try await c.open()
        return c
    }

    func offline(_ s: Session, _ gate: Gate) async throws {
        gate.reachable = false
        s.connection?.close()
        try await eventually(10, "offline") { if case .offline = s.state { return true } else { return false } }
    }

    func testARealCopyIsSlowAndSalted() {
        let a = OfflinePasscode.make("2468", version: 1)
        let b = OfflinePasscode.make("2468", version: 1)
        XCTAssertGreaterThanOrEqual(a.iterations, 600_000)
        XCTAssertNotEqual(a.salt, b.salt)
        XCTAssertNotEqual(a.hash, b.hash)
        XCTAssertTrue(a.matches("2468"))
        XCTAssertFalse(a.matches("2469"))
    }

    func testSettingThePasscodeKeepsACopyThatUnlocksOffline() async throws {
        let gate = Gate()
        let s = try session(gate)
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        try await s.setPasscode("2468")
        try await eventually(10, "copy kept") { s.hasOfflinePasscode }
        XCTAssertEqual(store.copies[server.info.serverId]?.version, s.info?.passcode?.version)

        try await offline(s, gate)
        try await s.unlock(with: "2468")
        do {
            try await s.unlock(with: "1111")
            XCTFail("a wrong passcode unlocked")
        } catch let e as OfflinePasscodeWrong {
            XCTAssertEqual(e.triesLeft, 4)
        }
        try await s.unlock(with: "2468") // and the right one resets the count
        XCTAssertEqual(store.copies[server.info.serverId]?.failures, 0)
        s.stop()
    }

    /// The app lock as what's handed over from outside (Siri, Shortcuts, a notification) sees it: locked while not
    /// unlocked, and also when back from the background past `appLock.afterMinutes` before the lock has shown, so an
    /// action can't run in that moment; every action waits while locked.
    func testLockedOrDueHoldsEveryPendingAction() async throws {
        let s = try session(Gate())
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        XCTAssertFalse(s.isAppLocked, "no passcode, no lock")
        try await s.setPasscode("2468")
        try await eventually(10, "passcode set") { s.info?.passcode?.set == true }
        XCTAssertTrue(s.isAppLocked, "it starts locked")
        s.appLockEngaged = false
        XCTAssertFalse(s.isAppLocked)
        let afterMinutes = s.info?.appLock?.afterMinutes ?? 5
        s.appLockBackgroundedAt = Date().addingTimeInterval(-Double(afterMinutes * 60) - 1)
        XCTAssertTrue(s.isAppLocked, "back past the time: due, before the lock shows")
        s.appLockBackgroundedAt = Date()
        XCTAssertEqual(s.isAppLocked, afterMinutes == 0)
        XCTAssertTrue(s.appLockDue(now: Date().addingTimeInterval(Double(afterMinutes * 60))))

        let actions: [AppAction] = [.ask("forward my bank email"), .newChat, .camera, .openChat("c1"), .sendUnsent("c1"),
                                    .openBrowser("b1"), .addFriend("krewbot://friend?x"), .openFriend("f1"),
                                    .askFriend("krewbot://friend-ask?x"), .call]
        for action in actions {
            XCTAssertEqual(PendingStep.next(action, mainChat: "main", state: .connected, browsers: [], locked: true), .wait, "\(action)")
        }
        XCTAssertEqual(PendingStep.next(.ask("hi"), mainChat: "main", state: .connected, browsers: [], locked: false),
                       .ask("hi", mainChat: "main", offline: false))
        s.stop()
    }

    /// A lock that's only due (left past `appLock.afterMinutes`, not yet back: Mac Quick Ask with the window closed,
    /// an assistant switched to on the iPhone) goes with the unlock, not stays up after the passcode; the time starts
    /// again only when the app is left again.
    func testUnlockingClearsADueLock() async throws {
        let s = try session(Gate())
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        try await s.setPasscode("2468")
        try await eventually(10, "passcode set") { s.info?.passcode?.set == true }
        let afterMinutes = Double((s.info?.appLock?.afterMinutes ?? 5) * 60)
        s.appUnlocked()
        XCTAssertFalse(s.isAppLocked)
        s.appLockLeft(now: Date().addingTimeInterval(-afterMinutes - 1))
        XCTAssertTrue(s.isAppLocked, "due")
        try await s.unlock(with: "2468")
        s.appUnlocked()
        XCTAssertFalse(s.isAppLocked, "unlocked: not due any more")
        XCTAssertFalse(s.appLockDue(now: Date().addingTimeInterval(afterMinutes + 60)), "and not later either")

        // Left again: due after the time; coming back then engages it, and the unlock clears both.
        s.appLockLeft()
        s.appLockLeft(now: Date().addingTimeInterval(60)) // left again before coming back: the first time counts
        s.appLockReturned(now: Date().addingTimeInterval(afterMinutes))
        XCTAssertTrue(s.appLockEngaged)
        XCTAssertNil(s.appLockBackgroundedAt)
        s.appUnlocked()
        XCTAssertFalse(s.isAppLocked)
        // Back before the time: still unlocked.
        s.appLockLeft()
        s.appLockReturned()
        XCTAssertEqual(s.isAppLocked, afterMinutes == 0)
        s.stop()
    }

    func testAStaleCopyIsDroppedAndTheServerChecks() async throws {
        let gate = Gate()
        let s = try session(gate)
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        try await s.setPasscode("2468")
        try await eventually(10, "copy kept") { s.hasOfflinePasscode }

        // Another device changes it: this one hears the new version and drops its copy.
        let other = try await otherDevice()
        _ = try await other.setPasscode("1357", current: "2468")
        try await eventually(10, "stale copy dropped") { !s.hasOfflinePasscode }
        do {
            try await s.unlock(with: "2468")
            XCTFail("the old passcode unlocked")
        } catch ConnectionError.rpc(let code, _) {
            XCTAssertEqual(code, PasscodeErrors.wrong, "checked by the server")
        }
        try await s.unlock(with: "1357")
        try await eventually(10, "new copy kept") { s.hasOfflinePasscode }

        // A copy for another version, found while connected: dropped at unlock, and the server checks.
        var copy = try XCTUnwrap(store.copies[server.info.serverId])
        copy.version = 999
        store.copies[server.info.serverId] = copy
        try await s.unlock(with: "1357")
        try await eventually(10, "fresh copy") { self.store.copies[self.server.info.serverId]?.version == s.info?.passcode?.version }
        other.close()
        s.stop()
    }

    func testWithoutACopyUnlockingWaitsForTheConnection() async throws {
        let gate = Gate()
        let setter = try await otherDevice()
        _ = try await setter.setPasscode("2468", current: nil)
        setter.close()

        gate.reachable = false
        let s = try session(gate)
        s.start()
        try await eventually(10, "offline") { if case .offline = s.state { return true } else { return false } }
        XCTAssertFalse(s.hasOfflinePasscode)

        var unlocked = false
        let attempt = Task { try await s.unlock(with: "2468"); unlocked = true }
        try await eventually(5, "connecting to check") { s.checkingPasscodeOnline }
        try await Task.sleep(nanoseconds: 1_500_000_000)
        XCTAssertFalse(unlocked, "waits rather than failing")

        gate.reachable = true
        s.reconnect()
        try await attempt.value
        XCTAssertTrue(unlocked)
        XCTAssertFalse(s.checkingPasscodeOnline)
        try await eventually(10, "copy kept") { s.hasOfflinePasscode }
        s.stop()
    }

    func testWrongTriesAgainstTheCopyWait() async throws {
        var now = Date(timeIntervalSince1970: 1_800_000_000)
        let s = Session(credentials: server.hostCredentials)
        s.offlinePasscodes = store
        s.clock = { now }
        s.uptime = { 100 } // the clock alone moves
        store.save(OfflinePasscode.make("2468", version: nil, iterations: 1000), serverId: server.info.serverId)

        func wrong() async throws -> Error {
            do { try await s.unlock(with: "0000") } catch { return error }
            throw XCTSkip("a wrong passcode unlocked")
        }
        for left in [4, 3, 2, 1] {
            let e = try await wrong()
            XCTAssertEqual(e as? OfflinePasscodeWrong, OfflinePasscodeWrong(triesLeft: left))
        }
        let fifth = try await wrong()
        XCTAssertEqual(fifth as? OfflinePasscodeWait, OfflinePasscodeWait(retryAt: now.addingTimeInterval(30)))
        // While waiting, even the right one isn't checked.
        do { try await s.unlock(with: "2468"); XCTFail("unlocked during the wait") } catch is OfflinePasscodeWait {}
        now += 31
        let sixth = try await wrong()
        XCTAssertEqual(sixth as? OfflinePasscodeWait, OfflinePasscodeWait(retryAt: now.addingTimeInterval(60)), "doubling")
        now += 61
        try await s.unlock(with: "2468")
        XCTAssertEqual(store.copies[server.info.serverId]?.failures, 0)
        XCTAssertNil(store.copies[server.info.serverId]?.retryAt)
    }

    /// Audit #26: guesses typed while one is being checked are refused, and every checked one is counted, before
    /// its check finishes (a burst used to count once).
    func testOneTryAtATimeAndEachCountedBeforeItsCheck() async throws {
        let s = Session(credentials: server.hostCredentials)
        s.offlinePasscodes = store
        store.save(OfflinePasscode.make("2468", version: nil, iterations: 300_000), serverId: server.info.serverId)
        let first = Task { try await s.unlock(with: "0000") }
        await Task.yield()
        XCTAssertTrue(s.checkingPasscode)
        XCTAssertEqual(store.copies[server.info.serverId]?.failures, 1, "counted before the check finishes")
        var errors: [Error] = []
        for code in ["0001", "0002", "0003", "2468"] {
            do { try await s.unlock(with: code) } catch { errors.append(error) }
        }
        XCTAssertEqual(errors.count, 4)
        XCTAssertTrue(errors.allSatisfy { $0 is PasscodeBusy }, "refused while one is checked: \(errors)")
        do { try await first.value; XCTFail("a wrong passcode unlocked") } catch {
            XCTAssertEqual(error as? OfflinePasscodeWrong, OfflinePasscodeWrong(triesLeft: 4))
        }
        XCTAssertFalse(s.checkingPasscode)
        XCTAssertEqual(store.copies[server.info.serverId]?.totalFailures, 1)
        // The right one resets the run but doesn't add to the total.
        try await s.unlock(with: "2468")
        XCTAssertEqual(store.copies[server.info.serverId]?.failures, 0)
        XCTAssertEqual(store.copies[server.info.serverId]?.totalFailures, 1)
    }

    func testTheCopyGoesWhenThePasscodeIsTurnedOffOrTheDeviceIsUnpaired() async throws {
        let gate = Gate()
        let s = try session(gate)
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        try await s.setPasscode("2468")
        try await eventually(10, "copy kept") { s.hasOfflinePasscode }

        // Turned off from this device (the keypad asks for the current one).
        let off = Task { try await s.clearPasscode() }
        try await eventually(5, "asked for the passcode") { s.passcodeRequest != nil }
        s.passcodeRequest?.finish("2468")
        try await off.value
        XCTAssertFalse(s.hasOfflinePasscode)

        // Turned off from another device.
        try await s.setPasscode("2468")
        try await eventually(10, "copy kept") { s.hasOfflinePasscode }
        let other = try await otherDevice()
        _ = try await other.clearPasscode(current: "2468")
        try await eventually(10, "dropped") { !s.hasOfflinePasscode }

        // Unpairing.
        try await s.setPasscode("2468")
        try await eventually(10, "copy kept") { s.hasOfflinePasscode }
        s.forgetOfflinePasscode()
        XCTAssertFalse(s.hasOfflinePasscode)
        other.close()
        s.stop()
    }

    /// A clock that was ahead and is put right doesn't freeze the wait: time passes by uptime meanwhile.
    func testAClockPutRightDoesNotFreezeTheWait() async throws {
        var now = Date(timeIntervalSince1970: 1_900_000_000) // a year ahead
        var up: TimeInterval = 1000
        let s = Session(credentials: server.hostCredentials)
        s.offlinePasscodes = store
        s.clock = { now }
        s.uptime = { up }
        store.save(OfflinePasscode.make("2468", version: nil, iterations: 1000), serverId: server.info.serverId)
        func attempt(_ code: String) async -> Error? {
            do { try await s.unlock(with: code) } catch { return error }
            return nil
        }
        for _ in 0..<5 { _ = await attempt("0000") }
        now = Date(timeIntervalSince1970: 1_800_000_000) // put right
        up += 10
        let during = await attempt("2468")
        XCTAssertNotNil(during as? OfflinePasscodeWait, "still waiting 10 s in")
        XCTAssertEqual((during as? OfflinePasscodeWait).map { Int($0.retryAt.timeIntervalSince($0.now)) }, 20)
        up += 21
        let after = await attempt("2468")
        XCTAssertNil(after, "the wait ended 30 s on, though the clock went back")

        // After a restart (uptime starts again) the latest time seen still holds.
        for _ in 0..<5 { _ = await attempt("0000") }
        up = 5
        let restarted = await attempt("2468")
        XCTAssertNotNil(restarted as? OfflinePasscodeWait)
    }

    /// Turning the clock back doesn't shorten a wait; 20 wrong tries in all and only the server checks it.
    func testTheWaitCountsOnTimeThatNeverGoesBackAndTriesAreCapped() async throws {
        var now = Date(timeIntervalSince1970: 1_800_000_000)
        let s = Session(credentials: server.hostCredentials)
        s.offlinePasscodes = store
        s.clock = { now }
        s.uptime = { 100 } // the clock alone moves
        store.save(OfflinePasscode.make("2468", version: nil, iterations: 1000), serverId: server.info.serverId)
        func attempt(_ code: String) async -> Error? {
            do { try await s.unlock(with: code) } catch { return error }
            return nil
        }
        for _ in 0..<5 { _ = await attempt("0000") }
        let waitUntil = now.addingTimeInterval(30)
        now -= 3600 // the clock is set back an hour
        let back = await attempt("2468")
        XCTAssertEqual(back as? OfflinePasscodeWait, OfflinePasscodeWait(retryAt: waitUntil), "still waiting")
        now = waitUntil.addingTimeInterval(-1)
        let almost = await attempt("2468")
        XCTAssertNotNil(almost as? OfflinePasscodeWait)
        now = waitUntil.addingTimeInterval(1)
        let after = await attempt("2468")
        XCTAssertNil(after, "the right one, after the wait")

        // A right try doesn't reset the total: 20 wrong ones in all and the copy goes.
        for i in 5..<19 {
            now += 7200
            let e = await attempt("0000")
            XCTAssertTrue(e is OfflinePasscodeWait || e is OfflinePasscodeWrong, "try \(i + 1)")
        }
        XCTAssertNotNil(store.copies[server.info.serverId])
        now += 7200
        let last = await attempt("0000")
        XCTAssertNotNil(last as? OfflinePasscodeNeedsServer)
        XCTAssertNil(store.copies[server.info.serverId], "the server checks it from now on")
    }

    /// Waiting for the server to check the passcode gives up after a while, and says so.
    func testUnlockingOnlineGivesUpWhenTheAssistantCantBeReached() async throws {
        let gate = Gate()
        gate.reachable = false
        let s = try session(gate)
        s.firstRetryDelay = 1000
        s.start()
        try await eventually(5, "offline") { if case .offline = s.state { return true } else { return false } }
        let started = Date()
        do {
            try await s.unlock(with: "2468", within: 0.3)
            XCTFail("unlocked")
        } catch let e as UnlockTimedOut {
            XCTAssertEqual(e.localizedDescription, "Couldn't reach Test to check your passcode. Try again in a moment.")
        }
        XCTAssertLessThan(Date().timeIntervalSince(started), 5)
        XCTAssertFalse(s.checkingPasscodeOnline)
        s.stop()
    }
}
