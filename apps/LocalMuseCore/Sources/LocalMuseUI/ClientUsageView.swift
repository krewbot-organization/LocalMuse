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
    @AppStorage("clientUsageNoticeSeen", store: ClientUsage.preferences) private var noticeSeen = false
    @AppStorage(ClientUsage.preference, store: ClientUsage.preferences) private var reporting = true
    @State private var eligible = false
    #if os(macOS)
    @State private var monitor: Any?
    #endif

    func body(content: Content) -> some View {
        let usage = ClientUsage.shared
        content
            .safeAreaInset(edge: .bottom) {
                if eligible && reporting && !noticeSeen {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("App usage privacy").font(.headline)
                        Text("KrewBot uses a random ID to link daily app time, counts and hardware details. No chat content or account IDs are shared. Change this anytime in Privacy & Security.")
                            .font(.caption)
                        HStack(spacing: 20) {
                            Button("Turn off") {
                                usage.setEnabled(false)
                                noticeSeen = true
                            }
                            Button("Dismiss") { noticeSeen = true }
                        }
                    }
                    .padding().frame(maxWidth: .infinity, alignment: .leading).background(.regularMaterial)
                }
            }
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
            .task(id: reporting ? session.map { "\(ObjectIdentifier($0))-\($0.isConnected)-\($0.credentials.relay != nil)" } : nil) {
                guard reporting else { return }
                await usage.follow(session)
                guard !Task.isCancelled else { return }
                eligible = usage.hasSelection
                // The host can complete its first relay registration after the initial status read.
                if !eligible, session?.thisDeviceIsHost == true, session?.isConnected == true {
                    do { try await Task.sleep(for: .seconds(30)) } catch { return }
                    await usage.follow(session)
                    if !Task.isCancelled { eligible = usage.hasSelection }
                }
            }
            .task {
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(30)) } catch { return }
                    usage.tick()
                }
            }
            #if os(iOS)
            .simultaneousGesture(DragGesture(minimumDistance: 0).onChanged { _ in usage.interaction() })
            .onReceive(NotificationCenter.default.publisher(for: UITextView.textDidChangeNotification)) { _ in usage.interaction() }
            .onReceive(NotificationCenter.default.publisher(for: UITextField.textDidChangeNotification)) { _ in usage.interaction() }
            #endif
    }
}

public extension View {
    @MainActor func clientUsage(_ session: Session?) -> some View { modifier(UsageLifecycle(session: session)) }
}
