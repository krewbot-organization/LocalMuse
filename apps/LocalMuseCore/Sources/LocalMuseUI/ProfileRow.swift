// The Mac sidebar's profile (2026-11-27), at the bottom left as in the App Store: signed in, the person's initials
// or "Private email (via Apple)", with Account Settings… and Sign Out; signed out, the soft "Sign in with Apple" card
// (SignInCard.swift, 2026-11-28), or "Sign In" with a note in a build that can't sign in with Apple. The KrewBot
// account is how a Mac joins the account's assistants (a hosted one too, cloud D165) and how
// this Mac's assistant reaches your other devices; running KrewBot on this Mac never needs it. The sign-in is
// AppleSignInButton's (Apple's web page on the Mac, D186).
#if os(macOS)
import LocalMuseCore
import SwiftUI

struct ProfileRow: View {
    /// The assistant in front: on its host Mac, signing in puts it on the account.
    var session: Session?
    var account: KrewBotAccount
    /// Settings → Account.
    let openAccount: () -> Void
    @State private var signingIn = false
    @State private var confirmSignOut = false

    var body: some View {
        Group {
            if account.signedIn {
                Menu {
                    if let email = account.emailText { Text(email) }
                    Button("Account Settings…", action: openAccount)
                    Divider()
                    Button("Sign Out…") { confirmSignOut = true }
                } label: {
                    row(avatar: privateEmail
                        ? AnyView(Circle().fill(MuseTheme.glow).overlay(Image(systemName: "person.fill").font(.system(size: 13)).foregroundStyle(.white)))
                        : AnyView(Initials(name: displayName)), title: displayName)
                }
                .menuStyle(.button)
                .menuIndicator(.hidden)
                .buttonStyle(.plain)
                .accessibilityIdentifier("profile.menu")
            } else if SignInWithAppleCard.canSignIn {
                // Signed out (2026-11-28): the soft "Sign in with Apple" card, one click to Apple's page.
                SignInWithAppleCard(session: session, account: account)
            } else {
                Button { signingIn = true } label: {
                    row(avatar: AnyView(Image(systemName: "person.crop.circle.fill").font(.system(size: 26))
                        .foregroundStyle(.secondary)), title: "Sign In")
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("profile.signIn")
                .popover(isPresented: $signingIn, arrowEdge: .trailing) {
                    AppleSignInPanel(session: session, account: account, openAccount: { signingIn = false; openAccount() }) { signingIn = false }
                }
            }
        }
        .confirmationDialog("Sign out of KrewBot?", isPresented: $confirmSignOut) {
            Button("Sign Out", role: .destructive) { Task { try? await account.signOut() } }
        } message: {
            Text("This Mac leaves the assistants it reached through your account. Your assistants keep running.")
        }
    }

    /// Apple gives KrewBot the email only (D167): the email, or "Private email (via Apple)".
    private var displayName: String { account.emailText ?? "Your account" }
    /// Hidden behind Apple's relay: no initials to show, a person instead.
    private var privateEmail: Bool { account.status?.emailPrivate ?? (displayName == "Private email (via Apple)") }

    private func row(avatar: AnyView, title: String) -> some View {
        HStack(spacing: 10) {
            avatar.frame(width: 30, height: 30)
            Text(title).font(.body.weight(.semibold)).lineLimit(1).truncationMode(.tail)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .contentShape(Rectangle())
    }
}

/// A circle with the name's initials ("Alberto Sconfienza": AS; an email: its first letter).
struct Initials: View {
    let name: String

    var body: some View {
        Circle()
            .fill(MuseTheme.glow)
            .overlay(Text(Self.letters(name)).font(.system(size: 12, weight: .semibold, design: .rounded)).foregroundStyle(.white))
            .accessibilityHidden(true)
    }

    static func letters(_ name: String) -> String {
        let words = name.split(whereSeparator: { $0 == " " || $0 == "@" || $0 == "." }).filter { !$0.isEmpty }
        if name.contains("@") { return words.first.map { String($0.prefix(1)).uppercased() } ?? "?" }
        return words.prefix(2).compactMap { $0.first.map { String($0).uppercased() } }.joined().ifEmpty("?")
    }
}

private extension String {
    func ifEmpty(_ other: String) -> String { isEmpty ? other : self }
}

/// "Sign In": Sign in with Apple (main's AppleSignInButton: on the Mac, Apple's web page, D186). On the host Mac its
/// own assistant goes on the account too (D156, D160), then every assistant on the account joins (a hosted one an
/// admin made on the account among them, cloud D165).
struct AppleSignInPanel: View {
    let session: Session?
    var account: KrewBotAccount
    let openAccount: () -> Void
    let done: () -> Void
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Sign in to KrewBot").font(.headline)
            Text("Get every assistant on your account here, a hosted one too, and reach this Mac's assistant from your other devices. KrewBot on this Mac works without an account.")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if SignInWithAppleCard.canSignIn {
                AppleSignInButton(account: account) {
                    error = await SignInWithAppleCard.afterSignIn(session: session, account: account)
                    if error == nil { done() }
                }
            } else {
                Text("This build of KrewBot can't sign in with Apple. Pair your devices with a code instead.")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Button("Account Settings…", action: openAccount).buttonStyle(.link).font(.callout)
            if let error { Text(error).font(.callout).foregroundStyle(MuseTheme.danger).fixedSize(horizontal: false, vertical: true) }
        }
        .padding(18)
        .frame(width: 320)
    }
}
#endif
