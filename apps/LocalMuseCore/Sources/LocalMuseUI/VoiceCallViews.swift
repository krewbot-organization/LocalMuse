// Voice calls (design §16; alpha `voiceCalls`): a turn-based call with the assistant in one chat. You speak,
// what you said goes in as a message, the reply is spoken sentence by sentence; the assistant says what it's doing and the
// call checks in on long tasks;
// approvals are read out and a spoken yes or no answers them (Ask-only ones need a tap). On the iPhone the call is a
// CallKit call (lock screen, Dynamic Island, AirPods, CarPlay); on the Mac it's a window over the app.
// What's decided here without audio is in LocalMuseCore/VoiceCall.swift; the audio in LocalMuseVoice.
import AVFoundation
import LocalMuseCore
import LocalMuseVoice
import Observation
import os
import Speech
import SwiftUI
#if os(iOS)
import CallKit
#endif

/// The models' download, shared by the app: it starts when calls are on (RootView), Settings → Voice shows it.
@MainActor
@Observable
public final class VoiceModelStore {
    public static let shared = VoiceModelStore()
    public private(set) var state: VoiceModelDownloader.State = .notDownloaded
    let downloader = VoiceModelDownloader()
    private var loaded: (root: URL, models: LoadedVoiceModels)?
    private var started = false

    private init() {
        Task { [downloader] in
            _ = await downloader.observe { s in Task { @MainActor in VoiceModelStore.shared.state = s } }
        }
    }

    /// Calls are on for an assistant here: download the models if this device runs them (Apple Silicon, English).
    func ensure(cellular: Bool) {
        guard CallEngines.fluidAudioSupported else { return }
        if case .ready = state { return }
        Task { try? await downloader.ensure(cellular: cellular) }
    }

    /// Loaded once per app run; nil until downloaded (the call then uses Apple's speech).
    func models() async -> LoadedVoiceModels? {
        guard CallEngines.fluidAudioSupported, case .ready(let root) = state else { return nil }
        if let loaded, loaded.root == root { return loaded.models }
        do {
            let m = try await VoiceModelSet.load(root: root)
            loaded = (root, m)
            return m
        } catch {
            // The call still works, with the system's voice; the log says why (TestFlight 2026-12-02: "Ready" but robotic).
            Logger(subsystem: "com.krewbot", category: "voice").error("speech models didn't load, using the system voice: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }
}

@MainActor
@Observable
public final class VoiceCallController {
    public static let shared = VoiceCallController()

    public enum Phase: Equatable {
        case idle
        /// Loading the voice, asking for the microphone.
        case starting
        case listening
        case thinking
        case speaking
        /// Ended with something to say (no microphone, no connection).
        case ended(String)
    }

    public private(set) var phase: Phase = .idle
    /// What you're saying, as it's heard.
    public private(set) var heard = ""
    /// The microphone's recent levels, for the waveform.
    public private(set) var levels: [Float] = Array(repeating: 0, count: 32)
    public private(set) var chatId: String?
    public private(set) var assistantName = "KrewBot"
    /// An approval the call read out, shown on the call screen until it's decided.
    public private(set) var approvalOnScreen: Approval?
    /// The approval whose answer is on its way: its card's buttons wait.
    public private(set) var answering: Int?
    /// The card's buttons work: the call's audio is up and no answer is on its way.
    public var canAnswer: Bool { audio != nil && answering == nil }
    public var muted = false { didSet { audio?.muted = muted } }

    public var inCall: Bool { phase != .idle }
    /// A call is going on (not over, not just ended): the connection has to stay while the app is in the background.
    public var callGoingOn: Bool {
        switch phase {
        case .idle, .ended: false
        default: true
        }
    }

    private weak var session: Session?
    private var audio: CallAudio?
    private var follower: CallFollower?
    /// The approval a spoken yes or no answers now.
    private var voiceApproval: Int?
    private var waitingForReply = false
    /// Only sentences that reached the player can come back through the microphone.
    private var saying: [String] = []
    private var tasks: [Task<Void, Never>] = []
    #if os(iOS)
    private let callKit = CallKitBridge()
    #endif

    /// Call the assistant in this chat. Nothing happens while voice calls are off or a call is on.
    public func start(session: Session, chatId: String) {
        guard VoiceCalls.isOn(in: session.info), phase == .idle || { if case .ended = phase { return true } else { return false } }() else { return }
        self.session = session
        self.chatId = chatId
        assistantName = session.info?.assistantName ?? session.credentials.name
        heard = ""
        approvalOnScreen = nil
        answering = nil
        voiceApproval = nil
        waitingForReply = false
        muted = false
        follower = CallFollower(chatId: chatId, after: session.messages[chatId]?.last?.id)
        phase = .starting
        #if os(iOS) && !targetEnvironment(simulator)
        callKit.start(name: assistantName,
                      onActivate: { [weak self] in Task { await self?.beginAudio() } },
                      onEnd: { [weak self] in self?.finish(nil) },
                      onMute: { [weak self] m in self?.muted = m },
                      onFail: { [weak self] error in
                          // CallKit refused (B: "The call couldn't start.", 2026-12-01): the call goes on in the app,
                          // without the lock screen, rather than not at all (recovery is invisible).
                          Logger(subsystem: "com.krewbot", category: "voice").error("CallKit refused the call: \(String(describing: error), privacy: .public)")
                          self?.startInApp()
                      })
        #elseif os(iOS)
        // The Simulator has no CallKit (it ends every call at once): the in-app call, as when CallKit refuses.
        startInApp()
        #else
        Task { await beginAudio() }
        #endif
    }

    #if os(iOS)
    /// A call without CallKit: the app sets up the audio session itself.
    private func startInApp() {
        do {
            try CallKitBridge.configureSession()
            try AVAudioSession.sharedInstance().setActive(true)
            Task { await beginAudio() }
        } catch {
            finish("The call couldn't start: \(error.localizedDescription)")
        }
    }
    #endif

    public func end() {
        #if os(iOS)
        callKit.end()
        #endif
        finish(nil)
    }

    /// Close the "call ended" message.
    public func dismiss() { if case .ended = phase { phase = .idle } }

    /// Tapping the approval on the call screen (the only way for an Ask-only one).
    public func decide(_ approve: Bool) {
        guard let a = approvalOnScreen else { return }
        answer(a.id, approve: approve, spoken: false)
    }

    /// Answers an approval (spoken or tapped), one at a time: its card waits for the answer and goes only once it's
    /// decided. A spoken one says "Okay."; a failed one says it couldn't, and stays to answer again.
    private func answer(_ id: Int, approve: Bool, spoken: Bool) {
        guard let session, let call = audio, answering == nil else { return }
        answering = id
        let byVoice = voiceApproval == id
        if byVoice { voiceApproval = nil }
        Task {
            let (line, decided, asAsked) = await Self.answered(approve: approve, stored: {
                session.approvals.first(where: { $0.id == id })?.status
            }) { try await session.decide(id, approve: approve, within: Self.answerTimeout) }
            answering = nil
            guard audio === call else { return } // the call ended meanwhile
            if decided {
                if approvalOnScreen?.id == id { approvalOnScreen = nil }
                // A tap that did what it said needs no words; one already decided otherwise says so.
                guard spoken || !asAsked else { return }
            } else if byVoice, voiceApproval == nil, approvalOnScreen?.id == id {
                voiceApproval = id // not over a newer one
            }
            say(line)
            phase = .speaking
        }
    }

    /// How long an approval's answer may take once connected: a half-open connection never answers; past it (or the
    /// connection lost on the way), the answer is withdrawn (half as long again), the call says it couldn't once the
    /// assistant confirms, and the card can be answered again. The wait for the connection (a dozing assistant woken)
    /// is bounded the same, separately: past it nothing is sent. At most about 45 s in all.
    static let answerTimeout: TimeInterval = 15

    /// A short yes or no heard while an approval's answer is on its way: it waits ("One moment.").
    static func waitsForAnswer(answering: Int?, _ text: String) -> Bool { answering != nil && VoiceAnswer.parse(text) != nil }

    /// What the call says once it answered an approval: "Okay." only once it's decided as asked (or already was,
    /// elsewhere); already decided otherwise or expired, that; else that it couldn't. `decided`: it's no longer
    /// waiting; `asAsked`: it ended as the answer said.
    static func answered(approve: Bool, stored: () -> Approval.Status? = { nil },
                         _ decide: () async throws -> Void) async -> (line: String, decided: Bool, asAsked: Bool) {
        let okay = approve ? "Okay." : "Okay, I won't."
        do { try await decide() } catch {
            // Decided before: as the session has it, else the server's "Approval #7 is already approved" (never
            // read out, number and all).
            var status = stored().flatMap { $0 == .pending || $0 == .unknown ? nil : $0 }
            if status == nil, case .rpc(_, let m)? = error as? ConnectionError, m.hasPrefix("Approval #"),
               let r = m.range(of: " is already ") {
                status = Approval.Status(rawValue: String(m[r.upperBound...]))
            }
            switch status {
            case .approved?, .used?: return approve ? (okay, true, true) : ("That one was already approved.", true, false)
            case .rejected?: return approve ? ("That one was already declined.", true, false) : (okay, true, true)
            case .expired?: return ("That one had expired.", true, false)
            // Neither answered nor withdrawn: never "couldn't" (it may yet count). Answering again is safe.
            case _ where error is AnswerUnconfirmed || error is AssistantStillWaking: return (error.localizedDescription, false, false)
            default: return ("I couldn't answer that. \(error.localizedDescription)", false, false)
            }
        }
        return (okay, true, true)
    }

    private func finish(_ message: String?) {
        guard phase != .idle else { return }
        tasks.forEach { $0.cancel() }
        tasks = []
        audio?.stop()
        audio = nil
        follower = nil
        heard = ""
        saying = []
        levels = Array(repeating: 0, count: levels.count)
        phase = message.map { .ended($0) } ?? .idle
    }

    private func beginAudio() async {
        guard phase == .starting else { return }
        guard await Self.microphoneAllowed() else { return finishCall("Allow the microphone for KrewBot in Settings to call.") }
        let voice = session?.info?.voice?.voice ?? VoiceModelSet.defaultVoice
        let listener: CallListener
        let speaker: CallSpeaker
        if let models = await VoiceModelStore.shared.models() {
            listener = await ParakeetListener(asr: models.asr)
            speaker = PocketSpeaker(tts: models.tts, voice: voice)
        } else {
            guard await Self.speechAllowed(), let l = AppleListener() else {
                return finishCall("Allow Speech Recognition for KrewBot in Settings to call.")
            }
            listener = l
            speaker = AppleSpeaker()
        }
        guard phase == .starting else { return } // ended while loading
        let audio = CallAudio(listener: listener, speaker: speaker)
        do { try audio.start() } catch { return finishCall("The microphone couldn't start: \(error.localizedDescription)") }
        audio.muted = muted
        self.audio = audio
        phase = .listening
        if let line = CheckIn.opening(provider: session?.info?.model.provider) {
            say(line)
            phase = .speaking
        }
        tasks.append(Task { [weak self] in
            for await event in audio.events { self?.handle(event) }
        })
        tasks.append(Task { [weak self] in
            while !Task.isCancelled {
                self?.tick()
                try? await Task.sleep(nanoseconds: 150_000_000)
            }
        })
        tasks.append(Task { [weak self] in await self?.checkMicrophone(audio) })
    }

    /// A microphone that sends nothing (not even room noise) gets one restart, then the call ends saying so, instead
    /// of sitting on "Listening" (TestFlight 2026-12-01). Never without echo cancellation: the assistant would hear itself.
    private func checkMicrophone(_ audio: CallAudio) async {
        var retried = false
        while !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            guard !Task.isCancelled, self.audio === audio else { return }
            switch MicCheck.decide(audio.health, retried: retried) {
            case .fine:
                return
            case .retry:
                Logger(subsystem: "com.krewbot", category: "voice").error("mic silent (\(audio.health.buffers, privacy: .public) buffers); restarting it")
                retried = true
                do { try audio.restart() } catch {
                    return finishCall("The microphone couldn't start: \(error.localizedDescription)")
                }
            case .giveUp:
                Logger(subsystem: "com.krewbot", category: "voice").error("mic still silent after a restart (\(audio.health.buffers, privacy: .public) buffers)")
                return finishCall(MicCheck.noSound)
            }
        }
    }

    private func finishCall(_ message: String) {
        #if os(iOS)
        callKit.end()
        #endif
        finish(message)
    }

    private func handle(_ event: CallAudioEvent) {
        switch event {
        case .level(let l):
            levels.removeFirst()
            levels.append(l)
        case .playbackStarted(let sentence):
            guard phase == .speaking else { return }
            saying = Array((saying + [sentence]).suffix(3))
        case .partial(let text):
            heard = text
            // Talking over the assistant stops it; its own voice coming back doesn't.
            if phase == .speaking, BargeIn.isUser(text, saying: saying) { bargeIn() }
        case .turn(let text):
            heard = ""
            // A final can arrive without a usable partial. Never take that shortcut
            // for a spoken approval while its prompt may still be playing.
            if phase == .speaking {
                guard voiceApproval == nil, BargeIn.isUser(text, saying: saying) else { return }
                bargeIn()
            }
            userSaid(text)
        case .doneSpeaking:
            // A new sentence may already have started while this completion was queued.
            guard phase == .speaking, audio?.speaking == false else { return }
            saying = []
            audio?.resetListening()
            phase = waitingForReply ? .thinking : .listening
            if waitingForReply { audio?.setWorking(true) }
        case .failed:
            break
        }
    }

    private func say(_ sentence: String) {
        audio?.say(sentence)
    }

    private func bargeIn() {
        audio?.stopSpeaking()
        saying = []
        if let session, let chatId { follower?.interrupted(session.messages[chatId] ?? []) }
        phase = .listening
    }

    private func userSaid(_ text: String) {
        guard let session, let chatId, let audio else { return }
        // A yes or no while an answer is on its way (a tap clears the spoken one): not a message to the assistant.
        if Self.waitsForAnswer(answering: answering, text) {
            say("One moment.")
            phase = .speaking
            return
        }
        if let id = voiceApproval, let reply = VoiceAnswer.parse(text) {
            phase = .thinking
            answer(id, approve: reply == .yes, spoken: true)
            return
        }
        waitingForReply = true
        phase = .thinking
        audio.setWorking(true)
        Task {
            do {
                let sent = try await session.send(text, in: chatId, onCall: true)
                follower?.userSent(sent.id)
            } catch {
                waitingForReply = false
                say("I couldn't send that. \(error.localizedDescription)")
                phase = .speaking
            }
        }
    }

    private func tick() {
        guard let session, let chatId, var follower, let audio else { return }
        let cues = follower.update(messages: session.messages[chatId] ?? [], approvals: session.approvals, now: Date(), speaking: audio.speaking)
        self.follower = follower
        if let a = approvalOnScreen, session.approvals.first(where: { $0.id == a.id })?.status != .pending {
            approvalOnScreen = nil
            if voiceApproval == a.id { voiceApproval = nil }
        }
        for cue in cues {
            switch cue {
            case .say(let s):
                say(s)
                phase = .speaking
            case .status(let s):
                say(s)
                audio.setWorking(true)
                phase = .speaking
            case .approval(let id, let prompt, let byVoice):
                say(prompt)
                phase = .speaking
                approvalOnScreen = session.approvals.first { $0.id == id }
                if byVoice { voiceApproval = id }
            case .turnDone:
                waitingForReply = false
                audio.setWorking(false)
                if !audio.speaking { phase = .listening }
            }
        }
    }

    static func microphoneAllowed() async -> Bool {
        #if os(iOS)
        await AVAudioApplication.requestRecordPermission()
        #else
        await AVCaptureDevice.requestAccess(for: .audio)
        #endif
    }

    static func speechAllowed() async -> Bool {
        await withCheckedContinuation { c in SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0 == .authorized) } }
    }
}

#if os(iOS)
/// The call as an iPhone call: CallKit owns the audio session and shows it on the lock screen, in the Dynamic
/// Island and in CarPlay; its mute and end buttons work. It isn't kept in the Phone app's recents.
final class CallKitBridge: NSObject, CXProviderDelegate {
    private let provider: CXProvider
    private let controller = CXCallController()
    private var uuid: UUID?
    private var onActivate: (() -> Void)?
    private var onEnd: (() -> Void)?
    private var onMute: ((Bool) -> Void)?
    private var onFail: ((Error) -> Void)?

    override init() {
        let config = CXProviderConfiguration()
        config.supportsVideo = false
        config.maximumCallGroups = 1
        config.maximumCallsPerCallGroup = 1
        config.supportedHandleTypes = [.generic]
        config.includesCallsInRecents = false
        provider = CXProvider(configuration: config)
        super.init()
        provider.setDelegate(self, queue: .main)
    }

    func start(name: String, onActivate: @escaping () -> Void, onEnd: @escaping () -> Void, onMute: @escaping (Bool) -> Void, onFail: @escaping (Error) -> Void) {
        self.onActivate = onActivate
        self.onEnd = onEnd
        self.onMute = onMute
        self.onFail = onFail
        let id = UUID()
        uuid = id
        let action = CXStartCallAction(call: id, handle: CXHandle(type: .generic, value: name))
        controller.request(CXTransaction(action: action)) { [weak self] error in
            guard let error else { return }
            DispatchQueue.main.async { self?.uuid = nil; self?.onFail?(error) }
        }
    }

    func end() {
        guard let id = uuid else { return }
        uuid = nil
        controller.request(CXTransaction(action: CXEndCallAction(call: id))) { _ in }
    }

    /// voiceChat: Apple's echo cancellation; the speaker unless AirPods or the car are there.
    static func configureSession() throws {
        try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetooth, .defaultToSpeaker])
    }

    func providerDidReset(_ provider: CXProvider) {
        uuid = nil
        onEnd?()
    }

    func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        do {
            try Self.configureSession()
        } catch {
            action.fail()
            return
        }
        provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: Date())
        provider.reportOutgoingCall(with: action.callUUID, connectedAt: Date())
        action.fulfill()
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        uuid = nil
        action.fulfill()
        onEnd?()
    }

    func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        onMute?(action.isMuted)
        action.fulfill()
    }

    func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) { onActivate?() }
    func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {}
}
#endif

// MARK: - The call screen

/// One call screen (design §16): who you're talking to, what it's doing, a plain waveform, what you're saying, an
/// approval to tap when there is one, mute and end.
struct VoiceCallScreen: View {
    @Bindable var call: VoiceCallController

    var body: some View {
        VStack(spacing: 24) {
            Spacer(minLength: 12)
            VStack(spacing: 6) {
                Text(call.assistantName).font(.title2.weight(.semibold))
                Text(status).font(.callout).foregroundStyle(.secondary)
                    .accessibilityIdentifier("call.status")
            }
            Waveform(levels: call.levels, active: call.phase == .listening && !call.muted)
                .frame(height: 64)
                .padding(.horizontal, 32)
                .accessibilityHidden(true)
            Text(call.heard.isEmpty ? " " : call.heard)
                .font(.body)
                .multilineTextAlignment(.center)
                .lineLimit(3)
                .padding(.horizontal, 24)
                .foregroundStyle(.secondary)
            if let a = call.approvalOnScreen {
                VStack(spacing: 10) {
                    Text(a.action).font(.callout).multilineTextAlignment(.center)
                    if a.critical == true {
                        Text("This one needs a tap.").font(.caption).foregroundStyle(.secondary)
                    }
                    HStack(spacing: 12) {
                        Button("Not now") { call.decide(false) }.buttonStyle(.bordered).disabled(!call.canAnswer)
                        Button("Approve") { call.decide(true) }.buttonStyle(.borderedProminent).disabled(!call.canAnswer)
                    }
                }
                .padding(16)
                .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 14))
                .padding(.horizontal, 24)
            }
            Spacer(minLength: 12)
            if case .ended(let message) = call.phase {
                Text(message).font(.callout).multilineTextAlignment(.center).padding(.horizontal, 24)
                Button("Close") { call.dismiss() }.buttonStyle(.borderedProminent)
                    .padding(.bottom, 32)
            } else {
                HStack(spacing: 40) {
                    Button { call.muted.toggle() } label: {
                        Image(systemName: call.muted ? "mic.slash.fill" : "mic.fill")
                            .font(.title2).frame(width: 64, height: 64)
                            .background(MuseTheme.surface, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(call.muted ? "Unmute" : "Mute")
                    Button { call.end() } label: {
                        Image(systemName: "phone.down.fill")
                            .font(.title2).foregroundStyle(.white).frame(width: 64, height: 64)
                            .background(Color.red, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("End call")
                    .accessibilityIdentifier("call.end")
                }
                .padding(.bottom, 32)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(MuseTheme.canvas)
        #if os(macOS)
        .frame(minWidth: 360, minHeight: 480)
        #endif
    }

    private var status: String {
        switch call.phase {
        case .idle, .ended: "Call ended"
        case .starting: "Getting ready…"
        case .listening: call.muted ? "Muted" : "Listening"
        case .thinking: "Thinking…"
        case .speaking: "Speaking"
        }
    }
}

/// A plain waveform: the microphone's last levels as bars.
struct Waveform: View {
    let levels: [Float]
    let active: Bool

    var body: some View {
        HStack(alignment: .center, spacing: 4) {
            ForEach(Array(levels.enumerated()), id: \.offset) { _, l in
                Capsule()
                    .fill(active ? MuseTheme.accent : MuseTheme.accent.opacity(0.35))
                    .frame(width: 4, height: max(4, CGFloat(l) * 64))
            }
        }
        .animation(.linear(duration: 0.08), value: levels)
    }
}

extension View {
    /// The call screen over the app while a call is on, and the models' download while calls are on.
    func voiceCalls(session: Session) -> some View {
        modifier(VoiceCallsModifier(session: session))
    }
}

private struct VoiceCallsModifier: ViewModifier {
    let session: Session
    @State private var call = VoiceCallController.shared

    func body(content: Content) -> some View {
        content
            #if os(iOS)
            .fullScreenCover(isPresented: .init(get: { call.inCall }, set: { if !$0 { call.end() } })) {
                VoiceCallScreen(call: call)
            }
            #else
            .sheet(isPresented: .init(get: { call.inCall }, set: { if !$0 { call.end() } })) {
                VoiceCallScreen(call: call)
            }
            #endif
            .task(id: "\(VoiceCalls.isOn(in: session.info))-\(session.info?.voice?.cellularDownload ?? false)") {
                guard VoiceCalls.isOn(in: session.info) else { return }
                VoiceModelStore.shared.ensure(cellular: session.info?.voice?.cellularDownload ?? false)
            }
    }
}

/// The call button in a chat's composer, while voice calls are on.
struct CallButton: View {
    let session: Session
    let chatId: String

    var body: some View {
        if VoiceCalls.isOn(in: session.info) {
            Button { VoiceCallController.shared.start(session: session, chatId: chatId) } label: {
                Image(systemName: "phone")
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .foregroundStyle(.secondary)
            .disabled(!session.isConnected || VoiceCallController.shared.inCall)
            .help("Call")
            .accessibilityLabel("Call \(session.info?.assistantName ?? session.credentials.name)")
            .accessibilityIdentifier("chat.call")
        }
    }
}

// MARK: - Settings → Voice

struct VoiceSettingsSection: View {
    let session: Session
    @State private var models = VoiceModelStore.shared
    @State private var error: String?

    var body: some View {
        Section {
            Picker("Voice", selection: .init(
                get: { session.info?.voice?.voice ?? VoiceModelSet.defaultVoice },
                set: { v in set { try await session.setVoice(voice: v) } })) {
                ForEach(VoiceSettingsInfo.voices, id: \.id) { v in Text(v.name).tag(v.id) }
            }
            .disabled(!session.isConnected || !CallEngines.fluidAudioSupported)
        } footer: {
            Text(CallEngines.fluidAudioSupported
                 ? "The voice the assistant speaks with on calls, on all your devices."
                 : "This device uses its own system voice for calls.")
        }
        Section {
            Toggle("Download over mobile data", isOn: .init(
                get: { session.info?.voice?.cellularDownload ?? false },
                set: { on in set { try await session.setVoice(cellularDownload: on) } }))
                .disabled(!session.isConnected)
            if CallEngines.fluidAudioSupported {
                LabeledContent("Speech models", value: modelsLine)
            }
            if let error { Text(error).foregroundStyle(MuseTheme.danger) }
        } footer: {
            Text("Calls hear and speak on this device; nothing you say is sent anywhere as audio. The speech models (about 620 MB) download once, over Wi-Fi unless you allow mobile data. Until they're here, calls use the system's voice.")
        }
    }

    private var modelsLine: String {
        switch models.state {
        case .notDownloaded: "Not downloaded"
        case .downloading(let done, let total): total > 0 ? "Downloading \(Int(Double(done) / Double(total) * 100))%" : "Downloading"
        case .waitingForWiFi: "Waiting for Wi-Fi"
        case .ready: "Ready"
        case .failed(let message): message
        }
    }

    private func set(_ f: @escaping () async throws -> Void) {
        error = nil
        Task { do { try await f() } catch { self.error = error.localizedDescription } }
    }
}
