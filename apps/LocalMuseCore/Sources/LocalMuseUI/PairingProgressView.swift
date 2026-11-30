// While a device pairs (UX 12): the steps so far — reaching the assistant, checking it's the one the code names,
// pairing — and a Cancel button, instead of a bare spinner during the long waits (8 s per address, then the relay).
import LocalMuseCore
import SwiftUI

public struct PairingProgressView: View {
    let progress: PairingProgress
    /// Who it pairs with ("your assistant" when the link doesn't say).
    let name: String?
    let onCancel: () -> Void

    public init(progress: PairingProgress, name: String?, onCancel: @escaping () -> Void) {
        self.progress = progress
        self.name = name
        self.onCancel = onCancel
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(PairingStep.allCases, id: \.self) { step in
                HStack(spacing: 10) {
                    Group {
                        if step < progress.step {
                            Image(systemName: "checkmark.circle.fill").foregroundStyle(MuseTheme.sage)
                        } else if step == progress.step {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "circle").foregroundStyle(.tertiary)
                        }
                    }
                    .frame(width: 20)
                    Text(Self.label(step, progress: progress, name: name))
                        .foregroundStyle(step > progress.step ? .secondary : .primary)
                }
                .accessibilityElement(children: .combine)
            }
            Button("Cancel", role: .cancel, action: onCancel)
                .buttonStyle(MuseSecondaryButtonStyle())
                .accessibilityIdentifier("pairing.cancel")
        }
    }

    public static func label(_ step: PairingStep, progress: PairingProgress, name: String?) -> String {
        let who = name ?? "your assistant"
        switch step {
        case .reaching: return progress.viaRelay ? "Reaching \(who) through KrewBot" : "Reaching \(who) on this network"
        case .verifying: return "Checking it's really \(who)"
        case .pairing:
            #if os(iOS)
            return "Pairing this iPhone"
            #else
            return "Pairing this Mac"
            #endif
        }
    }
}
