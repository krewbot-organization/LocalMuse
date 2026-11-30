import Foundation
#if os(iOS)
import UIKit
#endif

/// Device names people can tell apart (UX-18). iOS gives apps only "iPhone" or "iPad" as the device's name, so an
/// iPhone or iPad pairs under its model's marketing name ("iPhone 15 Pro", "iPad Air 11-inch (M2)"), from its
/// hardware identifier; a Mac under the name the person gave it. Wherever devices are listed, two that still share
/// a name are numbered in pairing order: "iPhone 15 Pro", "iPhone 15 Pro (2)".
public enum DeviceNames {
    /// The marketing name for a hardware identifier ("iPhone16,1" → "iPhone 15 Pro"); for one this table doesn't
    /// know yet, its family ("iPhone", "iPad"); nil for anything else.
    public static func marketingName(_ identifier: String) -> String? {
        if let name = models[identifier] { return name }
        for family in ["iPhone", "iPad", "iPod"] where identifier.hasPrefix(family) { return family }
        return nil
    }

    /// The name this device pairs under: its model on an iPhone or iPad (or what iOS says, for no known model);
    /// the computer's name on a Mac.
    @MainActor public static var thisDevice: String {
        #if os(iOS)
        return marketingName(hardwareIdentifier) ?? UIDevice.current.name
        #else
        return Host.current().localizedName ?? "Mac"
        #endif
    }

    /// "iPhone16,1"; the simulated model's in the simulator.
    public static var hardwareIdentifier: String {
        if let model = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return model }
        var u = utsname()
        uname(&u)
        return withUnsafeBytes(of: &u.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
    }

    /// Each device's name as listed: the name, numbered "(2)", "(3)" … in pairing order after the first device
    /// that has it (names compared ignoring case and surrounding spaces). Keyed by device id.
    public static func labels(_ devices: [Device]) -> [String: String] {
        var seen: [String: Int] = [:]
        var out: [String: String] = [:]
        for d in devices.sorted(by: { ($0.pairedAt, $0.id) < ($1.pairedAt, $1.id) }) {
            let name = d.name.trimmingCharacters(in: .whitespacesAndNewlines)
            let key = name.lowercased()
            let n = (seen[key] ?? 0) + 1
            seen[key] = n
            out[d.id] = n == 1 ? name : "\(name) (\(n))"
        }
        return out
    }

    static let models: [String: String] = {
        var m: [String: String] = [:]
        func add(_ name: String, _ ids: String...) { for id in ids { m[id] = name } }
        add("iPhone 8", "iPhone10,1", "iPhone10,4"); add("iPhone 8 Plus", "iPhone10,2", "iPhone10,5"); add("iPhone X", "iPhone10,3", "iPhone10,6")
        add("iPhone XS", "iPhone11,2"); add("iPhone XS Max", "iPhone11,4", "iPhone11,6"); add("iPhone XR", "iPhone11,8")
        add("iPhone 11", "iPhone12,1"); add("iPhone 11 Pro", "iPhone12,3"); add("iPhone 11 Pro Max", "iPhone12,5")
        add("iPhone SE (2nd generation)", "iPhone12,8")
        add("iPhone 12 mini", "iPhone13,1"); add("iPhone 12", "iPhone13,2"); add("iPhone 12 Pro", "iPhone13,3"); add("iPhone 12 Pro Max", "iPhone13,4")
        add("iPhone 13 Pro", "iPhone14,2"); add("iPhone 13 Pro Max", "iPhone14,3"); add("iPhone 13 mini", "iPhone14,4"); add("iPhone 13", "iPhone14,5")
        add("iPhone SE (3rd generation)", "iPhone14,6"); add("iPhone 14", "iPhone14,7"); add("iPhone 14 Plus", "iPhone14,8")
        add("iPhone 14 Pro", "iPhone15,2"); add("iPhone 14 Pro Max", "iPhone15,3"); add("iPhone 15", "iPhone15,4"); add("iPhone 15 Plus", "iPhone15,5")
        add("iPhone 15 Pro", "iPhone16,1"); add("iPhone 15 Pro Max", "iPhone16,2")
        add("iPhone 16 Pro", "iPhone17,1"); add("iPhone 16 Pro Max", "iPhone17,2"); add("iPhone 16", "iPhone17,3"); add("iPhone 16 Plus", "iPhone17,4")
        add("iPhone 16e", "iPhone17,5")
        add("iPhone 17 Pro", "iPhone18,1"); add("iPhone 17 Pro Max", "iPhone18,2"); add("iPhone 17", "iPhone18,3"); add("iPhone Air", "iPhone18,4")
        add("iPad (8th generation)", "iPad11,6", "iPad11,7"); add("iPad (9th generation)", "iPad12,1", "iPad12,2")
        add("iPad (10th generation)", "iPad13,18", "iPad13,19"); add("iPad (A16)", "iPad15,7", "iPad15,8")
        add("iPad mini (5th generation)", "iPad11,1", "iPad11,2"); add("iPad mini (6th generation)", "iPad14,1", "iPad14,2")
        add("iPad mini (A17 Pro)", "iPad16,1", "iPad16,2")
        add("iPad Air (3rd generation)", "iPad11,3", "iPad11,4"); add("iPad Air (4th generation)", "iPad13,1", "iPad13,2")
        add("iPad Air (5th generation)", "iPad13,16", "iPad13,17")
        add("iPad Air 11-inch (M2)", "iPad14,8", "iPad14,9"); add("iPad Air 13-inch (M2)", "iPad14,10", "iPad14,11")
        add("iPad Air 11-inch (M3)", "iPad15,3", "iPad15,4"); add("iPad Air 13-inch (M3)", "iPad15,5", "iPad15,6")
        add("iPad Pro 11-inch (3rd generation)", "iPad13,4", "iPad13,5", "iPad13,6", "iPad13,7")
        add("iPad Pro 12.9-inch (5th generation)", "iPad13,8", "iPad13,9", "iPad13,10", "iPad13,11")
        add("iPad Pro 11-inch (4th generation)", "iPad14,3", "iPad14,4"); add("iPad Pro 12.9-inch (6th generation)", "iPad14,5", "iPad14,6")
        add("iPad Pro 11-inch (M4)", "iPad16,3", "iPad16,4"); add("iPad Pro 13-inch (M4)", "iPad16,5", "iPad16,6")
        return m
    }()
}

public extension Session {
    /// A device's name as the device lists show it (UX-18): numbered in pairing order when another has the same name.
    /// A hosted assistant's own machine is "KrewBot cloud", not the server's generic "This server" (2026-11-28).
    func deviceLabel(_ d: Device) -> String {
        if d.isHost, isHosted { return "KrewBot cloud" }
        return DeviceNames.labels(devices)[d.id] ?? d.name
    }
}
