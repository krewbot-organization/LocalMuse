// Mac-only services: keep awake, start at login and notifications (design §4, §13).
import Foundation
import IOKit.ps
import IOKit.pwr_mgt
import LocalMuseCore
import LocalMuseUI
import ServiceManagement
import UserNotifications

/// settings.json `power` (both off by default; Settings → Privacy & Security on any device): "Keep the Mac
/// awake on power" holds a no-idle-sleep assertion, "Don't let the disk sleep" a no-disk-idle one. Each only
/// on AC power, checked every 30 s, and only in Host mode (the assistant runs on this Mac; in Connect mode it
/// runs elsewhere). IOKit assertions need no admin rights, unlike `pmset`.
@MainActor
final class KeepAwake {
    private var system: IOPMAssertionID = 0
    private var disk: IOPMAssertionID = 0
    private var timer: Timer?
    /// Host mode: this Mac runs the assistant.
    var hosting = false {
        didSet { update() }
    }

    /// A move to the cloud (the cloud's protocol): running, the Mac stays awake whatever the setting says.
    var migration: MigrationStatus? {
        didSet { if migration != oldValue { update() } }
    }

    /// The server's settings (`ServerInfo.power`).
    var power = PowerInfo() {
        didSet { if power != oldValue { update() } }
    }

    /// The menu bar toggle from before it was in settings.json: moved there once, then forgotten.
    static var oldSetting: Bool? {
        get { UserDefaults.standard.object(forKey: "keepAwake") == nil ? nil : UserDefaults.standard.bool(forKey: "keepAwake") }
        set {
            if let newValue { UserDefaults.standard.set(newValue, forKey: "keepAwake") } else { UserDefaults.standard.removeObject(forKey: "keepAwake") }
        }
    }

    func start() {
        update()
        timer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.update() }
        }
    }

    private func update() {
        let holds = KeepAwakeHold.holds(hosting: hosting, migration: migration, onACPower: Self.onACPower(), power: power)
        Self.hold(&system, kIOPMAssertPreventUserIdleSystemSleep, holds.system, "KrewBot keeps your assistant reachable")
        Self.hold(&disk, kIOPMAssertPreventDiskIdle, holds.disk, "KrewBot keeps the disks awake")
    }

    private static func hold(_ id: inout IOPMAssertionID, _ type: String, _ on: Bool, _ name: String) {
        if on && id == 0 {
            if IOPMAssertionCreateWithName(type as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn), name as CFString, &id) != kIOReturnSuccess {
                NSLog("KrewBot: couldn't hold \(type)")
                id = 0
            }
        } else if !on && id != 0 {
            IOPMAssertionRelease(id)
            id = 0
        }
    }

    static func onACPower() -> Bool {
        guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
              let type = IOPSGetProvidingPowerSourceType(info)?.takeUnretainedValue() as String? else { return true }
        return type == kIOPMACPowerKey
    }
}

/// Start at login (design §13, 2026-11-15): no longer turned on at first launch. A card offers it once,
/// after the user's 15th message; the menu bar and Settings → Privacy & Security switch it.
enum LoginItem {
    static var enabled: Bool { SMAppService.mainApp.status == .enabled }

    static func set(_ on: Bool) {
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
        } catch {
            NSLog("KrewBot: login item change failed: \(error)")
        }
    }
}

/// Local notifications for "Remind me on my Mac" (approvals: LocalNotifications.approval). Permission is
/// asked when the first one goes out, never at launch (design §13).
enum Notifier {
    /// From the iPhone: a permission only this Mac can grant (a mac_access card); tapping opens its chat.
    @MainActor
    static func remind(title: String, body: String, chatId: String?) async -> LocalNotifications.AskedDelivery {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        if let chatId { content.userInfo = ["chatId": chatId] }
        return await LocalNotifications.deliverUnlessOff(UNNotificationRequest(identifier: "remind-\(UUID().uuidString)", content: content, trigger: nil))
    }

    static let askingText = "Asked your Mac for permission to notify you; the reminder shows there once it's allowed."
    static let offText = "KrewBot's notifications are off on your Mac, so it can't remind you there. Turn them on at the Mac: System Settings → Notifications → KrewBot."
}
