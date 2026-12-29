// Things started from outside the app's screens (design §16: App Intents on the iPhone for Ask, New chat
// and Camera, from Spotlight, Siri, Shortcuts and the Action Button). The intent opens the app and leaves
// the action here; RootView carries it out once connected.
import LocalMuseCore
import Observation
import SwiftUI

public enum AppAction: Equatable, Sendable {
    /// Send this to the main chat (offline: leave it in the main chat's message box).
    case ask(String)
    case newChat
    /// Take a photo and attach it in the main chat's message box.
    case camera
    /// Open a chat (tapping a notification).
    case openChat(String)
    /// Open a chat and send again what wasn't sent ("Your message wasn't sent. Tap to send.").
    case sendUnsent(String)
    /// Open a browser's live view with the user in control (tapping "The assistant needs you in the browser").
    case openBrowser(String)
    /// A `krewbot://friend` invite link was opened: ask, then add that friend (friends.md).
    case addFriend(String)
    /// The same invite, its assistant already chosen (several on the device, 2026-11-27): add it without asking which.
    case addFriendHere(String)
    /// Open what to share with this new friend (tapping "<label> is now your friend").
    case openFriend(String)
    /// A `krewbot://friend-ask` link (a check-in's Feed suggestion): show the message to edit, then ask.
    case askFriend(String)
    /// Call the assistant in the main chat (Siri's "Call KrewBot", design §16).
    case call
}

extension AppAction {
    /// The action a tapped notification asks for, from its `userInfo`: `browserId` opens that browser's live view
    /// (its chat if it closed meanwhile), `chatId` its chat, `chatId` with `unsent` sends again what wasn't sent
    ///. Nothing to open (no chat, or not text) is nil: the app just comes forward.
    public init?(notification info: [AnyHashable: Any]) {
        if let browserId = info["browserId"] as? String, !browserId.isEmpty {
            self = .openBrowser(browserId)
        } else if let friendId = info["friendId"] as? String, !friendId.isEmpty {
            self = .openFriend(friendId)
        } else if let chatId = info["chatId"] as? String, !chatId.isEmpty {
            self = info["unsent"] as? Bool == true ? .sendUnsent(chatId) : .openChat(chatId)
        } else {
            return nil
        }
    }
}

/// What RootView does with a pending action, given what it knows so far (`AppActions.pending` stays set while it
/// waits, so an action left before the app had a session, e.g. by a tap that launched it, runs once it can).
public enum PendingStep: Equatable, Sendable {
    /// Not yet: no main chat known, or it needs the connection.
    case wait
    /// Ask in the main chat (connected) or leave the text in its message box (offline).
    case ask(String, mainChat: String, offline: Bool)
    case newChat
    case openChat(String)
    /// Open the chat and send again what wasn't sent.
    case sendUnsent(String)
    /// Open the browser's chat and its live view, taking over unless already.
    case openBrowser(String, chat: String, takeOver: Bool)
    case camera(mainChat: String)
    /// Open Friends with this invite link to confirm (friends.md); it needs the connection. `here`: the assistant
    /// was chosen already, so don't ask which.
    case addFriend(String, here: Bool)
    /// Open what to share with this friend; it needs the connection (the friend must be known).
    case openFriend(String)
    /// Show this Feed suggestion's message to edit before asking the friend; it needs the connection.
    case askFriend(String)
    /// A Friends link while Friends (alpha) is off: say how to turn it on, with a button to Settings → Alpha
    /// features. Nothing is added or asked.
    case friendsOff
    /// Start a call in the main chat (voice calls, alpha).
    case call(mainChat: String)
    /// A call asked for while voice calls (alpha) are off: say how to turn them on. No call starts.
    case callOff

    /// `friendsOn`: Friends (an alpha feature) is on for this assistant (Session.friendsGate). `locked`: behind the
    /// app lock, or about to be (Session.isAppLocked): every action waits for the unlock, then runs.
    public static func next(_ action: AppAction, mainChat: String?, state: Session.State, browsers: [BrowserInfo],
                            friendsOn: Bool = true, voiceCallsOn: Bool = true, locked: Bool = false) -> PendingStep {
        guard let main = mainChat, !locked else { return .wait }
        let connected = state == .connected || state == .dozing
        switch action {
        case .ask(let text):
            // Sending needs the connection; while connecting, wait; offline, the question waits in the message box.
            if state == .connecting { return .wait }
            return .ask(text, mainChat: main, offline: !connected)
        case .newChat:
            return connected ? .newChat : .wait
        case .openChat(let id):
            return .openChat(id)
        case .sendUnsent(let id):
            return .sendUnsent(id)
        case .openBrowser(let id):
            guard connected else { return .wait }
            // Closed meanwhile: its chat says what happened; unknown here, the main chat.
            guard let b = browsers.first(where: { $0.id == id }) else { return .openChat(main) }
            return .openBrowser(id, chat: b.chatId, takeOver: !b.takenOver)
        case .camera:
            return .camera(mainChat: main)
        case .addFriend(let link):
            return !connected ? .wait : friendsOn ? .addFriend(link, here: false) : .friendsOff
        case .addFriendHere(let link):
            return !connected ? .wait : friendsOn ? .addFriend(link, here: true) : .friendsOff
        case .openFriend(let id):
            // A notification about a friend from before Friends was turned off: just the app, on the main chat.
            return !connected ? .wait : friendsOn ? .openFriend(id) : .openChat(main)
        case .askFriend(let link):
            return !connected ? .wait : friendsOn ? .askFriend(link) : .friendsOff
        case .call:
            // A call needs the assistant: wait for the connection, then know whether calls are on.
            return !connected ? .wait : voiceCallsOn ? .call(mainChat: main) : .callOff
        }
    }
}

@MainActor
@Observable
public final class AppActions {
    public static let shared = AppActions()
    public var pending: AppAction?
    /// The assistant `pending` is for (a tapped notification's, by aid or server id), with several paired: the app
    /// switches to it, and only that assistant's RootView runs the action. nil: whichever is in front.
    public var pendingAssistant: String?
    /// The message whose notification was tapped, until its assistant has been told (Session.messageTapped).
    public var tappedMessage: String?
    /// A Settings page to open next (`SettingsPage` raw value, e.g. "alpha" from "Friends is an alpha feature").
    public var settingsPage: String?

    /// The pending action is done: neither it nor its assistant is pending any more.
    public func finish() {
        pending = nil
        pendingAssistant = nil
    }
}

#if os(iOS)
import UIKit

/// The system camera, returning one photo as JPEG.
struct CameraPicker: UIViewControllerRepresentable {
    let done: (Data?) -> Void

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = UIImagePickerController.isSourceTypeAvailable(.camera) ? .camera : .photoLibrary
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(done: done) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let done: (Data?) -> Void
        init(done: @escaping (Data?) -> Void) { self.done = done }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            done((info[.originalImage] as? UIImage)?.jpegData(compressionQuality: 0.85))
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { done(nil) }
    }
}
#endif
