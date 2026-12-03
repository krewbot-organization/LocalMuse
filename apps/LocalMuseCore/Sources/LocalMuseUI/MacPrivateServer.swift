// "Add an assistant" on the Mac (owner, 2026-12-02): the rail's + opens a card with two ways: connect one you run (the
// pairing card) or get a private server, which is a page of its own (owner, same day, "try it as a page"): Sign in
// with Apple first (D192), then what a private server is, then the purchase, finished in the browser: the Mac app is
// a Developer ID build, so it can't use StoreKit (D194); the owner chose a web checkout for the Mac. The checkout's
// backend isn't built yet (MacCheckout.url is where it will be); the screens are. While the payment is pending the
// page can be left: a bar at the top of the window leads back. The server shows up on the account when it's bought,
// and the last step's Set it up brings it to the front, where its first run asks its name and its AI.
#if os(macOS)
import LocalMuseCore
import SwiftUI

enum MacCheckout {
    /// Where the Mac's checkout opens (the web checkout, not built yet).
    static let url = URL(string: "https://krewbot.com/checkout")!
    /// What the private server costs (D190's product: one week free, then $9.99 a month).
    static let price = "1 week free, then $9.99/month"
}

/// A private server being bought on this Mac, kept while its page is left (the window's bar).
@Observable
final class PrivateServerPurchase {
    static let shared = PrivateServerPurchase()
    /// The checkout is open in the browser and the server isn't on the account yet.
    var waiting = false
}

/// The + at the foot of the rail: add an assistant.
struct AddAssistantRailButton: View {
    let session: Session
    @State private var open = false

    var body: some View {
        RailIcon(title: "Add an assistant", symbol: "plus", identifier: "rail.addAssistant") { open = true }
            .sheet(isPresented: $open) { AddAssistantCard { open = false } }
    }
}

/// The + card: the two ways to add an assistant.
struct AddAssistantCard: View {
    let close: () -> Void
    @Environment(\.museAssistants) private var assistants
    @Environment(\.museNavigate) private var navigate

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Spacer()
                Button(action: close) { Image(systemName: "xmark").font(.system(size: 12, weight: .semibold)).frame(width: 26, height: 26) }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
                    .keyboardShortcut(.cancelAction)
                    .accessibilityLabel("Close")
            }
            .padding([.top, .horizontal], 12)
            VStack(spacing: 18) {
                VStack(spacing: 6) {
                    Text("Add an assistant").font(MuseTheme.title)
                    Text("Another assistant, with its own chats, memory and devices.")
                        .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                }
                VStack(spacing: 10) {
                    AddWay(symbol: "lock.shield", title: "Get a private server",
                           detail: "We run it for you, 24/7, even when this Mac is off.", note: MacCheckout.price,
                           id: "addAssistant.buy") {
                        close()
                        navigate?(.privateServer)
                    }
                    AddWay(symbol: "link", title: "Connect your own",
                           detail: "A Mac or server you run yourself: paste its pairing link.", note: nil,
                           id: "addAssistant.connect") {
                        close()
                        // The pairing card (Connect your own: paste its krewbot://pair link).
                        assistants?.onAdd?()
                    }
                }
            }
            .padding(.horizontal, 36).padding(.bottom, 32)
        }
        .frame(width: 460)
        .background(MuseTheme.canvas)
        .accessibilityIdentifier("addAssistant.sheet")
    }
}

/// The private server's page: sign in, what you get, checkout (in the browser), ready.
struct PrivateServerPage: View {
    let session: Session
    var account: KrewBotAccount = .shared
    var purchase: PrivateServerPurchase = .shared
    @Environment(\.openURL) private var openURL
    @Environment(\.museAssistants) private var assistants
    @Environment(\.museNavigate) private var navigate

    enum Step: Equatable { case signIn, explain, checkout, ready, alreadyHave }
    @State private var step: Step = .signIn

    var body: some View {
        ScrollView {
            Group {
                switch step {
                case .signIn: signIn
                case .explain: explain
                case .checkout: checkout
                case .ready: ready
                case .alreadyHave: alreadyHave
                }
            }
            .frame(maxWidth: 620)
            .padding(.horizontal, 32).padding(.vertical, 40)
            .frame(maxWidth: .infinity)
            .transition(.opacity)
        }
        .background(MuseTheme.canvas)
        .navigationTitle("Private server")
        .animation(.snappy, value: step)
        .onAppear {
            step = start
            if step == .checkout { purchase.waiting = true }
        }
        // Bought: the account's server arrives (its status is read live, D200).
        .onChange(of: account.status?.hasHostedAssistant == true) { _, has in
            if has && (step == .checkout || purchase.waiting) {
                purchase.waiting = false
                step = .ready
            }
        }
        .accessibilityIdentifier("privateServer.page")
    }

    private var start: Step {
        #if DEBUG
        // UI tests and screenshots: a step to start on (signIn, explain, checkout, ready, alreadyHave).
        if let name = ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_PRIVATE_SERVER_STEP"] {
            switch name {
            case "explain": return .explain
            case "checkout": return .checkout
            case "ready": return .ready
            case "alreadyHave": return .alreadyHave
            default: return .signIn
            }
        }
        #endif
        if purchase.waiting { return .checkout }
        if account.status?.hasHostedAssistant == true { return .alreadyHave }
        return account.signedIn ? .explain : .signIn
    }

    /// Back to the main chat (Not now, OK).
    private func leave() {
        if let main = session.mainChat { navigate?(.chat(main.id)) }
    }

    /// The new server in front: its first run (FirstRunView: name, then the AI and its key) shows at once. Not on
    /// this Mac yet, it's joined from the account first (AccountJoin), which brings it to the front.
    private func setUp() {
        guard let aid = account.status?.hostedAssistants.first?.aid else { return leave() }
        if let s = assistants?.session(for: aid) {
            assistants?.activate(s.credentials.serverId)
        } else {
            let list = assistants
            Task {
                try? await AccountJoin.shared.add(aid)
                if let s = list?.session(for: aid) { list?.activate(s.credentials.serverId) }
            }
        }
    }

    // MARK: - the steps

    private var hero: some View {
        Image(systemName: "lock.shield.fill")
            .font(.system(size: 38))
            .foregroundStyle(.white)
            .frame(width: 84, height: 84)
            .background(MuseTheme.glow, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
            .shadow(color: MuseTheme.accent.opacity(0.25), radius: 16, y: 6)
    }

    private var signIn: some View {
        VStack(spacing: 16) {
            hero
            Text("Get your private server").font(MuseTheme.display).multilineTextAlignment(.center)
            Text("First, sign in with Apple. Your server belongs to your Apple ID, so all your devices can reach it.")
                .font(.title3).foregroundStyle(.secondary).multilineTextAlignment(.center)
            AppleSignInButton(account: account) { step = account.status?.hasHostedAssistant == true ? .alreadyHave : .explain }
                .padding(.top, 8)
            Button("Not now", action: leave).buttonStyle(.plain).foregroundStyle(.secondary)
        }
    }

    private var explain: some View {
        VStack(spacing: 28) {
            VStack(spacing: 12) {
                hero
                Text("Your private server").font(MuseTheme.display)
                Text("\(session.info?.assistantName ?? "Your assistant") gets a server of its own, run by KrewBot.")
                    .font(.title3).foregroundStyle(.secondary).multilineTextAlignment(.center)
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 250), spacing: 14)], spacing: 14) {
                Benefit(symbol: "clock.arrow.circlepath", title: "Always on",
                        detail: "It keeps working 24/7, even when this Mac is asleep or closed.")
                Benefit(symbol: "lock", title: "Private",
                        detail: "Its own server, encrypted. Only your devices can reach it.")
                Benefit(symbol: "iphone.and.arrow.forward", title: "Everywhere",
                        detail: "Your Mac and iPhone connect to it from anywhere.")
                Benefit(symbol: "xmark.circle", title: "Cancel any time",
                        detail: "Stop whenever you like. Nothing is deleted until you say so.")
            }
            VStack(spacing: 10) {
                Text(MacCheckout.price).font(.title3.weight(.semibold))
                Button("Continue to checkout") {
                    openURL(MacCheckout.url)
                    purchase.waiting = true
                    step = .checkout
                }
                .buttonStyle(MusePrimaryButtonStyle())
                .controlSize(.large)
                .accessibilityIdentifier("privateServer.checkout")
                Button("Not now", action: leave).buttonStyle(.plain).foregroundStyle(.secondary)
                HStack(spacing: 6) {
                    Link("Terms", destination: CloudSetupFlow.termsURL)
                    Text("·")
                    Link("Privacy", destination: CloudSetupFlow.privacyURL)
                }
                .font(.caption).foregroundStyle(.secondary).tint(.secondary)
            }
        }
    }

    private var checkout: some View {
        VStack(spacing: 16) {
            MuseAvatar(size: 96, mood: .thinking)
            Text("Finish in your browser").font(MuseTheme.display)
            Text("Pay in the page that just opened. Your server is set up as soon as the payment goes through: it takes about a minute. You can carry on in KrewBot meanwhile.")
                .font(.title3).foregroundStyle(.secondary).multilineTextAlignment(.center)
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Waiting for your payment…").foregroundStyle(.secondary)
            }
            .padding(.top, 4)
            .accessibilityIdentifier("privateServer.waiting")
            HStack(spacing: 14) {
                Button("Open checkout again") { openURL(MacCheckout.url) }.buttonStyle(MuseQuietButtonStyle())
                Button("Cancel") { purchase.waiting = false; step = .explain }.buttonStyle(.plain).foregroundStyle(.secondary)
            }
            .padding(.top, 6)
        }
    }

    private var ready: some View {
        VStack(spacing: 16) {
            MuseAvatar(size: 96, mood: .happy, lively: true)
            Text("Your private server is ready").font(MuseTheme.display).multilineTextAlignment(.center)
            Text("Next, give your new assistant a name and choose the AI it uses. Your iPhone connects to it on its own.")
                .font(.title3).foregroundStyle(.secondary).multilineTextAlignment(.center)
            Button("Set it up", action: setUp)
                .buttonStyle(MusePrimaryButtonStyle()).controlSize(.large)
                .accessibilityIdentifier("privateServer.setUp")
        }
    }

    private var alreadyHave: some View {
        VStack(spacing: 16) {
            Image(systemName: "checkmark.shield.fill").font(.system(size: 44)).foregroundStyle(MuseTheme.sage)
            Text("You have a private server").font(MuseTheme.display)
            // D200's words for "Get another private server".
            Text("At the moment you can only have one hosted server.")
                .font(.title3).foregroundStyle(.secondary).multilineTextAlignment(.center)
            Button("OK", action: leave).buttonStyle(MusePrimaryButtonStyle())
        }
    }
}

/// While a private server's payment is pending and its page isn't open: a bar at the top of the window, back to it.
struct PrivateServerWaitingBar: View {
    /// On a chat: under the assistant's face and name, which sit at the top (ChatHeader).
    var belowFace = false
    var purchase: PrivateServerPurchase = .shared
    @Environment(\.museNavigate) private var navigate

    var body: some View {
        if purchase.waiting {
            Button { navigate?(.privateServer) } label: {
                HStack(spacing: 10) {
                    ProgressView().controlSize(.small)
                    Text("Finishing your private server… pay in your browser.").font(.callout)
                    Spacer(minLength: 8)
                    Text("Open").font(.callout.weight(.semibold)).foregroundStyle(MuseTheme.accent)
                }
                .padding(.horizontal, 14).padding(.vertical, 9)
                .background(MuseTheme.wash, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .frame(maxWidth: MuseTheme.column)
                .padding(.horizontal, 16).padding(.top, belowFace ? 44 : 6)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("privateServer.waitingBar")
        }
    }
}

/// One way to add an assistant: an icon, what it is, a line about it (and its price), as a card.
private struct AddWay: View {
    let symbol: String
    let title: String
    let detail: String
    let note: String?
    let id: String
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 14) {
                Image(systemName: symbol)
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(MuseTheme.accent)
                    .frame(width: 40, height: 40)
                    .background(MuseTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.body.weight(.semibold)).foregroundStyle(MuseTheme.ink)
                    Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    if let note { Text(note).font(.caption.weight(.semibold)).foregroundStyle(MuseTheme.accent).padding(.top, 2) }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").foregroundStyle(.tertiary)
            }
            .padding(14)
            .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(MuseTheme.surface))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(hovering ? MuseTheme.accent.opacity(0.4) : MuseTheme.line))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .accessibilityIdentifier(id)
    }
}

/// One thing a private server gives you, as a card on its page.
private struct Benefit: View {
    let symbol: String
    let title: String
    let detail: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(MuseTheme.accent)
                .frame(width: 36, height: 36)
                .background(MuseTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            Text(title).font(.headline)
            Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, minHeight: 120, alignment: .topLeading)
        .museCard()
        .accessibilityElement(children: .combine)
    }
}
#endif
