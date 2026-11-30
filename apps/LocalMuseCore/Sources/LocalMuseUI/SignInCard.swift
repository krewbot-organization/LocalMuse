// "Sign in with Apple" as a soft card (2026-11-28): Apple's logo in a black circle and the words, on a light rounded
// card, so being signed out draws the eye without Apple's full black button. One tap is Apple's sign-in (the sheet on
// the iPhone, Apple's web page on the Mac, D186). Shown while signed out in the Mac's sidebar corner
// and at the top of the iPhone's Settings.
import LocalMuseCore
import SwiftUI

struct SignInWithAppleCard: View {
    /// The assistant in front: on its host Mac, signing in puts it on the account.
    var session: Session?
    var account: KrewBotAccount = .shared
    @State private var busy = false
    @State private var error: String?
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button { signIn() } label: {
                HStack(spacing: 10) {
                    Circle().fill(scheme == .dark ? Color.white : Color.black)
                        .overlay(Image(systemName: busy ? "ellipsis" : "apple.logo").font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(scheme == .dark ? Color.black : Color.white))
                        .frame(width: 30, height: 30)
                    Text("Sign in with Apple").font(.body.weight(.semibold)).foregroundStyle(.primary).lineLimit(1)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 8).padding(.vertical, Self.verticalPadding)
                .background(RoundedRectangle(cornerRadius: 10).fill(Color.primary.opacity(0.06)))
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.primary.opacity(0.12)))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(busy)
            .accessibilityIdentifier("account.signInWithApple")
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger).fixedSize(horizontal: false, vertical: true) }
        }
    }

    #if os(iOS)
    private static let verticalPadding: CGFloat = 9
    #else
    private static let verticalPadding: CGFloat = 6
    #endif

    private func signIn() {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await account.signIn()
                error = await Self.afterSignIn(session: session, account: account)
            } catch let e as AccountError where e == .cancelled {} catch { self.error = error.localizedDescription }
        }
    }

    /// Only a build signed with the publisher's team can sign in with Apple (or the UI tests' stand-in).
    static var canSignIn: Bool { PublishedBuild.isPublished || UITestServer.credentials() != nil }

    /// After Apple's sign-in: on the host Mac its own assistant goes on the account, then every assistant on the
    /// account joins. The error to show, if putting this Mac's assistant on the account failed.
    static func afterSignIn(session: Session?, account: KrewBotAccount) async -> String? {
        var failure: String?
        if let session, session.thisDeviceIsHost {
            do { _ = try await session.addToAccount(account) } catch let e as AccountError where e == .cancelled {} catch {
                failure = error.localizedDescription
            }
        }
        await AccountJoin.shared.joinAll()
        return failure
    }
}
