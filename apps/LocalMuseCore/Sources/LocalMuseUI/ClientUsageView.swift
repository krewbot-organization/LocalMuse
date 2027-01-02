// Privacy: observe interaction timing only. Never inspect key values, touches or text.
import LocalMuseCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

@MainActor
private struct UsageLifecycle: ViewModifier {
    @Environment(\.scenePhase) private var phase
    let session: Session?
    @AppStorage(ClientUsage.preference, store: ClientUsage.preferences) private var reporting = true
    #if os(macOS)
    @State private var monitor: Any?
    #endif

    func body(content: Content) -> some View {
        let usage = ClientUsage.shared
        content
            .onAppear {
                usage.prepare()
                usage.focus(phase == .active)
                #if os(macOS)
                if monitor == nil {
                    monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .keyDown, .scrollWheel]) { event in
                        Task { @MainActor in ClientUsage.shared.interaction() }
                        return event
                    }
                }
                #endif
            }
            .onDisappear {
                usage.focus(false)
                #if os(macOS)
                if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
                #endif
            }
            .onChange(of: phase) { _, value in usage.focus(value == .active) }
            .task(id: reporting ? session.map { "\(ObjectIdentifier($0))-\($0.state == .connected)-\($0.credentials.relay != nil)" } : nil) {
                guard reporting else { return }
                await usage.follow(session)
                guard !Task.isCancelled else { return }
                // The host can complete its first relay registration after the initial status read.
                if !usage.hasSelection, session?.thisDeviceIsHost == true, session?.isConnected == true {
                    do { try await Task.sleep(for: .seconds(30)) } catch { return }
                    await usage.follow(session)
                }
            }
            .task(id: session.map(ObjectIdentifier.init)) {
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(30)) } catch { return }
                    await usage.countUnasked(session)
                    usage.tick()
                }
            }
            #if os(iOS)
            // Touches are noted by PressWatch. Never with a gesture around the app: on iOS 18 it took the touch away from
            // the system's own controls (the back button, swipe actions, list rows), and they did nothing.
            .watchesPresses()
            .modifier(OldGesture())
            .onReceive(NotificationCenter.default.publisher(for: UITextView.textDidChangeNotification)) { _ in usage.interaction() }
            .onReceive(NotificationCenter.default.publisher(for: UITextField.textDidChangeNotification)) { _ in usage.interaction() }
            #endif
    }
}

#if os(iOS)
private struct OldGesture: ViewModifier {
    @ViewBuilder func body(content: Content) -> some View {
        if ProcessInfo.processInfo.environment["KB_TRIAL"] == "old" {
            content.simultaneousGesture(DragGesture(minimumDistance: 0).onChanged { _ in ClientUsage.shared.interaction() })
        } else { content }
    }
}
#endif

public extension View {
    @MainActor func clientUsage(_ session: Session?) -> some View { modifier(UsageLifecycle(session: session)) }
}
