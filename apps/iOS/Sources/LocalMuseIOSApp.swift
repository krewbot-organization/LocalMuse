// The iPhone app (design §13): pair once by scanning the Mac's QR code, then the same screens as the Mac.
import LocalMuseCore
import LocalMuseUI
import LocalMuseVoice
import SwiftUI
import UIKit
import UserNotifications

/// Registers for push (design §16) and hands the APNs token to the session, which sends it to the server.
final class PhoneAppDelegate: NSObject, UIApplicationDelegate {
    static var onToken: ((String) -> Void)?
    private(set) static var token: String?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        if UITestServer.credentials() == nil { application.registerForRemoteNotifications() }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        Self.token = hex
        Self.onToken?(hex)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {}
}

@MainActor
@Observable
final class PhoneModel {
    /// Every assistant this iPhone is paired with; the one in front is connected, the others push to it.
    @ObservationIgnored private(set) var assistants: AssistantList!
    /// The pairing screen over the app, adding another assistant.
    var adding = false
    /// An opened or pasted pairing link while paired, waiting for the person to say to add it.
    var addingLink: (text: String, link: PairingLink)?
    /// An opened pairing link that doesn't parse, while paired: why, until the person dismisses it.
    var linkError: String?
    /// A link to pair with as soon as the pairing screen is up (the person already said yes to it).
    var linkToPair: String?
    /// The published app's first run chose "Pair with a code instead".
    var pairingByCode = false
    /// A TestFlight (or Xcode) build: Reset KrewBot on this iPhone shows (2026-12-01).
    var testFlight = false

    var session: Session? { assistants.active }

    init() {
        NotificationRouter.shared.install()
        // A private server's assistant in a UI test is paired straight away (otherwise it's joined through the account).
        CloudSetupFlow.shared.onPaired = { [unowned self] creds in self.paired(creds) }
        // A fresh install starts unpaired: iOS kept the Keychain items of an install deleted before (FreshInstall).
        if UITestServer.credentials() == nil, !UITestServer.isOnboarding,
           FreshInstall.isFirstLaunch(defaults: .standard, cacheDirectory: Self.cacheDirectory) {
            FreshInstall.clearKeychain()
        }
        // Only push keys and assistants' keys belong in the group the extension shares; anything older moves out.
        SharedKeychainCleanup.run(sharedGroup: PushKey.sharedAccessGroup())
        let test = UITestServer.credentials()
        // A UI test keeps nothing between runs, also one that starts on the first-run screens.
        let testing = test != nil || UITestServer.isOnboarding
        assistants = AssistantList(keepsAllConnected: false, defaults: testing ? nil : .standard) { [unowned self] creds in
            self.makeSession(creds, cache: testing ? UITestServer.cacheDirectory : nil)
        }
        assistants.onAdd = { [weak self] in self?.adding = true }
        assistants.onForget = { [weak self] s in self?.forgot(s) }
        // One APNs token for the iPhone; each assistant gets its own grant with it (design §16).
        PhoneAppDelegate.onToken = { [weak self] token in
            Task { @MainActor in for s in self?.assistants.sessions ?? [] { s.pushAddress = Self.pushAddress(token) } }
        }
        Task { [weak self] in self?.testFlight = await PublishedBuild.isTestFlight() }
        if let test {
            assistants.add(test)
            // Screenshots with several assistants (KREWBOT_UI_TEST_EXTRA_SERVERS), as on the Mac.
            for extra in UITestServer.extraCredentials() { assistants.add(extra, activate: false) }
            if let ask = UITestServer.ask { AppActions.shared.pending = .ask(ask) }
            return
        }
        if UITestServer.isOnboarding { return }
        assistants.restore(CredentialStore.loadAll())
        watchAccount()
        watchCloudSubscription()
    }

    /// KrewBot Cloud: StoreKit's updates watched from launch; a purchase this iPhone was waiting for (Ask to
    /// Buy, a bank's check) gets its server when approved, also one approved while the app couldn't (CloudSetupFlow).
    private func watchCloudSubscription() {
        let subscription = CloudSubscription.shared, flow = CloudSetupFlow.shared
        subscription.onApproved = { signed, owner in flow.approved(signedTransaction: signed, account: owner) }
        // A renewal, cancel or refund StoreKit tells of shows live (the cloud's view a few seconds later).
        subscription.onChange = { SubscriptionLive.shared.storeChanged() }
        Task {
            await subscription.start()
            flow.resume()
        }
    }

    /// The KrewBot account: joins put assistants in the switcher, the most recent in front
    ///; leaving the account forgets the ones reached through it.
    private func watchAccount() {
        let join = AccountJoin.shared, account = KrewBotAccount.shared
        join.have = { [unowned self] in assistants.sessions.map(\.credentials) }
        // Signed in already: the account's assistants not here join, or wait in the switcher as "Add your assistant"
        // (they were joined only right after a sign-in, so one missed then never showed, 2026-12-05).
        if account.signedIn { Task { await join.joinAll() } }
        join.onJoined = { [weak self] creds in
            try? CredentialStore.save(creds)
            self?.assistants.add(creds, activate: false)
        }
        join.onOpen = { [weak self] aid in
            guard let self, let s = assistants.session(for: aid) else { return }
            assistants.activate(s.credentials.serverId)
        }
        account.onLeft = { [weak self] aids in
            guard let self else { return }
            join.reset()
            pairingByCode = false
            // A guest's hosted assistants go too (the assistant unpairs this device when it reads the sign-out).
            for s in assistants.sessions where s.credentials.relay.map({ aids.contains($0.aid) }) == true || s.isGuestHere {
                assistants.forget(s.credentials.serverId)
            }
        }
        account.watchRevocation()
        Task {
            await account.checkCredentialState() // Apple's Stop Using
            await account.refreshIfStale(maxAge: 0)
            await join.joinAll()
        }
    }

    func paired(_ creds: ServerCredentials) {
        linkToPair = nil
        adding = false
        if !UITestServer.isOnboarding { try? CredentialStore.save(creds) }
        assistants.add(creds)
    }

    /// Forget the assistant in front (this iPhone was removed, its server was erased, or the person said so).
    func unpair() {
        guard let session else { return }
        assistants.forget(session.credentials.serverId)
    }

    /// Reset KrewBot's wipe (TestFlight, 2026-12-01), after its account deletion (ResetThisDeviceButton): back to the
    /// first run as a new install. Signed out (the cloud told when it can be reached), every assistant forgotten, every Keychain item (iOS keeps them when the app
    /// is deleted: the sign-in, passes, push keys, the passcode copy), the settings, caches and files, and pending
    /// notifications. The device key stays (2026-12-02: a new one is a new relay identity, once a month), so the next
    /// sign-in is the same device signing in afresh; and the voice models, a large download.
    func resetThisDevice() async {
        ClientUsage.shared.resetDevice()
        await KrewBotAccount.shared.signOutHere()
        for s in assistants.sessions { assistants.forget(s.credentials.serverId) }
        FreshInstall.clearKeychain()
        let fm = FileManager.default
        let folders = [FileManager.SearchPathDirectory.cachesDirectory, .applicationSupportDirectory, .documentDirectory]
            .map { fm.urls(for: $0, in: .userDomainMask)[0] } + [fm.temporaryDirectory]
        FreshInstall.wipeData(defaults: .standard, domain: Bundle.main.bundleIdentifier ?? "", folders: folders,
                              keeping: [VoiceModelDownloader.defaultFolder])
        let center = UNUserNotificationCenter.current()
        center.removeAllPendingNotificationRequests()
        center.removeAllDeliveredNotifications()
        AccountJoin.shared.reset()
        pairingByCode = false
        linkToPair = nil
        adding = false
    }

    /// After AssistantList forgot it: what the iPhone keeps for it in the Keychain, and its reminders.
    private func forgot(_ s: Session) {
        s.forgetOfflinePasscode()
        s.forgetRelayPush()
        CredentialStore.delete(serverId: s.credentials.serverId)
        let source = NotificationSource(id: s.credentials.assistantId, name: nil)
        Task { await LocalNotifications.removeReminders(from: source) }
    }

    private var sendingTask = UIBackgroundTaskIdentifier.invalid

    /// In the background, keeps trying to send what's on its way while iOS lets it; if the app is suspended
    /// (or the message fails) before it's delivered, a notification says so. Then the connection goes (UX 2).
    func keepSending(_ s: Session) {
        guard sendingTask == .invalid else { return }
        let waiting = s.outboxIds
        sendingTask = UIApplication.shared.beginBackgroundTask(withName: "Send message") { [weak self] in
            MainActor.assumeIsolated { self?.stopSending(s, waiting) }
        }
        Task { [weak self] in
            while s.hasSending, self?.sendingTask != .invalid { try? await Task.sleep(nanoseconds: 500_000_000) }
            self?.stopSending(s, waiting)
        }
    }

    private func stopSending(_ s: Session, _ waiting: Set<String>) {
        guard sendingTask != .invalid else { return }
        if UIApplication.shared.applicationState == .background {
            let undelivered = s.outbox.first { $0.value.contains { waiting.contains($0.id) } }
            if let chatId = undelivered?.key { LocalNotifications.unsent(chatId: chatId, from: assistants.source(for: s)) }
            if s === assistants.active { assistants.pause() } else { s.pause() }
        }
        UIApplication.shared.endBackgroundTask(sendingTask)
        sendingTask = .invalid
    }

    /// Reminders fire from local notifications on the iPhone; keep each assistant's in step with its schedules (once
    /// it has them from a connection: before, its reminders from last time stay as they are).
    private func watchSchedules(_ s: Session) {
        withObservationTracking {
            _ = s.schedules
        } onChange: { [weak self, weak s] in
            Task { @MainActor in
                guard let self, let s, self.assistants.sessions.contains(where: { $0 === s }) else { return }
                self.syncReminders(s)
                self.watchSchedules(s)
            }
        }
    }

    private func syncReminders(_ s: Session) {
        guard s.isConnected else { return }
        // iOS keeps 64 pending: shared out between the assistants.
        let limit = 60 / max(1, assistants.sessions.count)
        let source = assistants.source(for: s)
        Task { await LocalNotifications.syncReminders(s.schedules, from: source, limit: limit) }
    }

    private static func pushAddress(_ token: String) -> PushTokenParams {
        // A Release build installed from Xcode can still be development-signed.
        #if DEBUG || KREWBOT_APNS_SANDBOX
        let environment = PushTokenParams.Environment.sandbox
        #else
        let environment = PushTokenParams.Environment.production
        #endif
        return PushTokenParams(token: token, environment: environment, topic: Bundle.main.bundleIdentifier ?? "")
    }

    /// The chat cache. Versions before FreshInstall made it too, which is how an update from one is recognized.
    static let cacheDirectory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("KrewBot")

    /// A session for one assistant, its notifications naming it once there are several (AssistantList starts it).
    private func makeSession(_ creds: ServerCredentials, cache: URL?) -> Session {
        // UI tests (their own cache) keep no unsent text between runs.
        let drafts: UserDefaults? = cache == nil ? .standard : nil
        let s = Session(credentials: creds, cacheDirectory: cache ?? Self.cacheDirectory, draftStore: drafts)
        // A UI test of Settings → Plan: the test server stands in for a hosted assistant.
        if UITestServer.isPlan { s.hostedForTests = true }
        let activities = ReplyActivities(session: s)
        s.onChatSent = { activities.start($0) }
        s.reconcileActivities = { activities.reconcile(chat: $0) }
        s.onReminder = { [weak self, weak s] a, reason in
            guard let self, let s else { return }
            LocalNotifications.approval(a, reminder: reason, from: self.assistants.source(for: s))
        }
        s.onAlert = { [weak self, weak s] alert in
            guard let self, let s else { return }
            LocalNotifications.alert(alert, from: self.assistants.source(for: s))
        }
        // Erase everything from this iPhone (design §17): the server is wiped, so this device forgets that assistant.
        s.onErased = { [weak self, weak s] in
            guard let self, let s else { return }
            self.assistants.forget(s.credentials.serverId)
        }
        if let token = PhoneAppDelegate.token { s.pushAddress = Self.pushAddress(token) }
        // The published app gets its alerts through the relay, sealed to a push key for this assistant and signed by
        // it (design §16); a self-built app (another bundle ID) is pushed straight from the server with its
        // owner's APNs key, as before.
        if Bundle.main.bundleIdentifier == PushGrant.publishedTopic {
            s.relayPush = KeychainRelayPushStore(accessGroup: PushKey.sharedAccessGroup())
        }
        watchSchedules(s)
        return s
    }
}

@main
struct LocalMuseIOSApp: App {
    @UIApplicationDelegateAdaptor(PhoneAppDelegate.self) private var appDelegate
    @State private var model = PhoneModel()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            Group {
                if let session = model.session, session.info == nil {
                    // Nothing known about the server yet: not the main screen, which the first run may replace (UX 17).
                    SessionLoadingView(session: session, onUnpair: { model.unpair() })
                } else if let session = model.session, session.info?.setupDone == false {
                    // A container nobody has set up yet: the first device to pair does it.
                    FirstRunView(session: session)
                } else if let session = model.session {
                    RootView(session: session, features: PlatformFeatures(canAddDevices: true, onUnpair: { model.unpair() }))
                } else if PublishedBuild.isPublished || UITestServer.isOnboarding, !model.pairingByCode, model.linkToPair == nil,
                          UITestServer.credentials() == nil {
                    // The first run: your Mac's assistant (Sign in with Apple), a private server (KrewBot
                    // Cloud), or today's pairing.
                    AccountWelcome(onPair: { model.pairingByCode = true })
                } else {
                    PairingView(startWith: model.linkToPair, onCancel: PublishedBuild.isPublished ? { model.pairingByCode = false } : nil) { creds in
                        model.paired(creds)
                    }
                }
            }
            // Switching assistants starts each screen afresh (its selection, its sheets).
            .id(model.session?.credentials.serverId)
            .clientUsage(model.session)
            .environment(\.museAssistants, model.assistants)
            .environment(\.phonePairing, { close in
                AnyView(PairingView(startWith: nil, scanImmediately: true, onCancel: close) { creds in
                    close()
                    model.paired(creds)
                })
            })
            .environment(\.museResetThisDevice, model.testFlight ? { await model.resetThisDevice() } : nil)
            // Adding another assistant: the pairing screen over the one in front, which stays paired.
            .sheet(isPresented: $model.adding, onDismiss: { model.linkToPair = nil }) {
                PairingView(startWith: model.linkToPair, onCancel: { model.adding = false }) { creds in model.paired(creds) }
            }
            // A private server's setup (KrewBot Cloud), over whatever is in front: signing in may change the
            // screen under it (to an assistant already on the account), and that doesn't end it.
            .fullScreenCover(isPresented: Bindable(CloudSetupFlow.shared).presented) { CloudSetupView(flow: .shared) }
            // Signed in again: a purchase approved meanwhile gets its server. Signed out: nothing waits for it.
            .onChange(of: KrewBotAccount.shared.signedIn) { _, signedIn in
                if signedIn { CloudSetupFlow.shared.resume() } else { CloudSetupFlow.shared.signedOut() }
            }
            // The launch animation, once each time the app starts.
            .launchSplash()
            .onOpenURL { url in
                // A friend invite (friends.md): the main screen asks, then adds the friend, once connected (after
                // pairing, if this iPhone isn't paired yet).
                if url.scheme == "krewbot", url.host == "friend-ask" {
                    AppActions.shared.pending = .askFriend(url.absoluteString)
                    return
                }
                if url.scheme == "krewbot", url.host == "friend" {
                    AppActions.shared.pending = .addFriend(url.absoluteString)
                    return
                }
                // Paired already, or on the first run's Sign in with Apple: an opened pairing link asks whether to add
                // that assistant. (On the pairing screen, it asks about it itself.)
                let welcome = model.session == nil && PublishedBuild.isPublished && !model.pairingByCode
                guard model.session != nil || welcome, url.scheme == "krewbot", url.host == "pair" else { return }
                do { model.addingLink = (url.absoluteString, try PairingLink(link: url.absoluteString)) } catch {
                    model.linkError = error.localizedDescription
                }
            }
            .alert(model.linkError ?? "", isPresented: Binding(
                get: { model.linkError != nil }, set: { if !$0 { model.linkError = nil } })) {
                Button("OK") {}
            }
            .alert("Add this assistant?", isPresented: Binding(
                get: { model.addingLink != nil }, set: { if !$0 { model.addingLink = nil } })) {
                Button("Add") {
                    guard let opened = model.addingLink else { return }
                    model.addingLink = nil
                    model.linkToPair = opened.text
                    model.adding = true
                }
                Button("Cancel", role: .cancel) { model.addingLink = nil }
            } message: {
                let name = model.session?.info?.assistantName ?? model.session?.credentials.name ?? "your assistant"
                Text(((model.session == nil ? [] : ["\(name) stays paired: switch between them from the face at the top of your chats."]) +
                    (model.addingLink?.link.confirmation.details ?? []) + ["Only pair with an assistant you set up or someone shared with you."])
                    .joined(separator: "\n"))
            }
            .onChange(of: phase) { _, p in
                switch p {
                // Back: the one in front connects again (or, if it stayed connected, checks the connection answers).
                case .active:
                    model.assistants.resume()
                    // An approval may be waiting (its push), or an assistant added; a subscription
                    // changed in Settings or on another device shows (StoreKit and the cloud read again).
                    SubscriptionLive.shared.foreground()
                // Away: let the connection go, so the server pushes to this iPhone instead of writing to a
                // connection iOS has frozen (UX 2). A message still on its way keeps it while iOS allows; a call
                // keeps it while it goes on (CallKit keeps the app running, locked or on the Home Screen).
                case .background:
                    if VoiceCallController.shared.callGoingOn { break }
                    if let session = model.session, session.hasSending { model.keepSending(session) } else { model.assistants.pause() }
                default: break
                }
            }
            // A call that ends while the app is away lets the connection go then.
            .onChange(of: VoiceCallController.shared.callGoingOn) { _, on in
                if !on, phase == .background { model.assistants.pause() }
            }
        }
    }
}
