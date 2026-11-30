// Which way a Session reaches its server (design §4): straight there (LAN, then Tailscale) when this device
// has a token, giving up on each address quickly when the relay is there to fall back on; then the relay.
// A device paired through the relay has no token, so it only ever uses the relay (hosted assistants).
import Foundation

public enum Routing {
    /// How long a direct address gets when the relay can take over.
    public static let directTimeoutBeforeRelay: TimeInterval = 3
    /// How long a direct address gets when it's the only way.
    public static let directTimeout: TimeInterval = 10

    /// Errors that mean this device isn't let in: no other route will help.
    static func isRefusal(_ e: ConnectionError) -> Bool { e == .deviceRemoved || e == .unauthorized }

    /// The first route that connects. `direct` opens one address within the timeout; `relay` connects
    /// through the relay.
    /// A pass that has run out still connects through the relay within its grace, to renew itself there (D1). One
    /// past the grace isn't tried at the relay when there's a direct route (renewed over that route instead,
    /// relay.enroll, C2); without one the relay's `expired` for it means pair again.
    public static func connect<C>(endpoints: [Endpoint], relay: RelayCredentials?, now: Double = Date().timeIntervalSince1970,
                                  direct: @Sendable (Endpoint, TimeInterval) async throws -> C,
                                  relay viaRelay: @Sendable (RelayCredentials) async throws -> C) async throws -> C {
        let relay = relay.flatMap { !endpoints.isEmpty && $0.passPastGrace(now: now) ? nil : $0 }
        var lastError: ConnectionError = .unreachable("No addresses")
        let timeout = relay == nil ? directTimeout : directTimeoutBeforeRelay
        for endpoint in endpoints {
            do {
                return try await direct(endpoint, timeout)
            } catch let e as ConnectionError {
                if isRefusal(e) { throw e }
                lastError = e
            } catch {
                lastError = .unreachable(error.localizedDescription)
            }
        }
        guard let relay else { throw lastError }
        do {
            return try await viaRelay(relay)
        } catch RelayError.refused("expired") where relay.passPastGrace(now: now) {
            throw ConnectionError.unauthorized // past its grace: nothing renews it now (D1)
        } catch let e as RelayError {
            throw connectionError(e)
        }
    }

    /// The codes that mean this device's pairing won't work as it stands (localmuse-relay PROTOCOL.md
    /// "Errors"): a pass that doesn't check out, a device the assistant doesn't know, a wrong pairing secret; and
    /// a kind of device that's full (`too_many_devices`, D59: until one is removed elsewhere). Everything else (timeout, busy, too_many, rejected, no_hello, asleep, rate_limited, …) is a drop
    /// Session retries with its backoff: a slow wake must never unpair a phone.
    public static let terminalRelayCodes: Set<String> = ["bad_pass", "unknown_device", "bad_secret", "too_many_devices"]

    /// The wait before trying again after `noTurn` (the `attempt`th in a row, from 0): minutes, doubling up to
    /// an hour, each anywhere from half to all of its step (jitter), since a TURN limit lifts only with the next
    /// day or month. A network change tries again at once instead (Session.pathChanged).
    public static func noTurnDelay(attempt: Int, random: Double = Double.random(in: 0..<1)) -> TimeInterval {
        let step = min(120 * pow(2, Double(min(attempt, 10))), 3600)
        return step / 2 + step / 2 * random
    }

    /// The relay's no as the error the apps show: a terminal code means pair again, anything else is retried.
    static func connectionError(_ e: RelayError) -> ConnectionError {
        if case .tooManyDevices(let cap) = e { return .tooManyDevices(cap) }
        if case .refused(let code) = e, terminalRelayCodes.contains(code) { return .unauthorized }
        if e == .noTurn { return .noTurn }
        return .relayUnreachable(e.localizedDescription)
    }
}
