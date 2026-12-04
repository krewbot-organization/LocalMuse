// A hosted assistant's invite redeemed signed out, or with a stale sign-in (D196): the assistant answers
// `sign_in_needed` before the code is spent, so this asks for Sign in with Apple, says what sharing means, and the
// pairing tries the same code again with the token.
import LocalMuseCore
import SwiftUI

public struct InviteSignIn: View {
    var account: KrewBotAccount
    /// The assistant the invite is for (D239: the token is made for it).
    let aid: String
    /// Signed in, with a fresh token: pair again with it.
    let onGrant: (AccountProof) -> Void
    let onCancel: () -> Void
    @State private var busy = false
    @State private var error: String?

    public init(account: KrewBotAccount? = nil, aid: String, onGrant: @escaping (AccountProof) -> Void, onCancel: @escaping () -> Void) {
        self.account = account ?? .shared
        self.aid = aid
        self.onGrant = onGrant
        self.onCancel = onCancel
    }

    /// What joining someone's private server means, said before signing in (D196).
    public static let sharingNote = "This assistant runs on KrewBot Cloud. Sign in with Apple to join it. Its owner sees your Apple email (or that it's private), and everything on it is shared: chats, memory and connected apps."

    public var body: some View {
        VStack(spacing: 12) {
            Text("Sign in to join").font(MuseTheme.headline).multilineTextAlignment(.center)
            Text(Self.sharingNote).font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("invite.signInNote")
            if account.signedIn {
                Button { continueSignedIn() } label: { Text("Continue with Apple").frame(maxWidth: .infinity) }
                    .buttonStyle(MusePrimaryButtonStyle())
                    .disabled(busy)
                    .accessibilityIdentifier("invite.continue")
            } else {
                AppleSignInButton(account: account) { grant() }
            }
            Button("Cancel", action: onCancel).buttonStyle(.plain).foregroundStyle(.secondary).frame(minHeight: 44)
            if let error { ErrorLine(error) }
        }
        .frame(maxWidth: 360)
    }

    /// Just signed in: a fresh token for this assistant if there is one, else one Apple sheet for it (D239: the sign-in's
    /// own token is the account's, never sent to an assistant).
    private func grant() {
        if let proof = Pairing.inviteGrant(account, aid: aid) { onGrant(proof) } else { continueSignedIn() }
    }

    /// Signed in earlier: one Apple sheet for a fresh token for this device's key and this assistant.
    private func continueSignedIn() {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { onGrant(AccountProof(apple: try await account.joinToken(aid: aid), chain: [])) } catch let e as AccountError where e == .cancelled {} catch {
                self.error = error.localizedDescription
            }
        }
    }
}
