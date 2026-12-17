// Settings → Alpha features (docs/localmuse/alpha-features.md, decisions of 2026-11-27): each alpha feature with an
// Alpha badge, a line on what it does and a switch, for this assistant (all its devices follow). Off, a feature is
// nowhere in the apps (FriendsGate) and does nothing on the server; its data waits until it's back on. On, from
// here, it just happens (announced to every device); the assistant itself can only ask, with an Ask-only card.
import LocalMuseCore
import SwiftUI

struct AlphaFeaturesSection: View {
    let session: Session
    @State private var error: String?

    var body: some View {
        Section {
            ForEach(AlphaFeatures.configurable(in: session.info)) { f in
                Toggle(isOn: .init(get: { f.enabled }, set: { on in
                    error = nil
                    Task {
                        do { try await session.setAlpha(f.id, enabled: on) } catch { self.error = error.localizedDescription }
                    }
                })) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(f.title)
                            AlphaBadge()
                        }
                        Text(f.description).font(.caption).foregroundStyle(.secondary)
                    }
                }
                .disabled(!session.isConnected)
                .accessibilityIdentifier("alpha.\(f.id)")
            }
            if let error { Text(error).foregroundStyle(MuseTheme.danger) }
        } footer: {
            Text("Alpha features are still being built: they may change, break or go away. Off, a feature does nothing and isn't shown anywhere; what it kept waits until you turn it back on. This is for this assistant, on all its devices.")
        }
    }
}

struct AlphaBadge: View {
    var body: some View {
        Text("Alpha")
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 6).padding(.vertical, 1)
            .foregroundStyle(MuseTheme.accent)
            .overlay(Capsule().strokeBorder(MuseTheme.accent.opacity(0.6)))
            .accessibilityLabel("Alpha feature")
    }
}

/// Where Friends was, once it's turned off (from another device, while its page was open).
struct FriendsOffView: View {
    let openSettings: () -> Void

    var body: some View {
        VStack(spacing: 16) {
            MuseEmptyState(title: "Friends is off", symbol: "person.2", detail: FriendsGate.offMessage)
            Button(AlphaFeatures.openSettingsButton, action: openSettings).buttonStyle(.borderedProminent)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(MuseTheme.canvas)
    }
}
