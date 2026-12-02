// App Intents (design §16): Ask, New chat, Camera and Call (voice calls, alpha), for Spotlight, Siri, Shortcuts
// and the Action Button. Each opens the app and hands the action to RootView, which runs it once connected.
import AppIntents
import LocalMuseUI

struct AskIntent: AppIntent {
    static let title: LocalizedStringResource = "Ask"
    static let description = IntentDescription("Ask KrewBot something in the main chat.")
    static let openAppWhenRun = true

    @Parameter(title: "Question", requestValueDialog: "What do you want to ask?")
    var question: String

    @MainActor
    func perform() async throws -> some IntentResult {
        AppActions.shared.pending = .ask(question)
        return .result()
    }
}

struct NewChatIntent: AppIntent {
    static let title: LocalizedStringResource = "New chat"
    static let description = IntentDescription("Start a new side chat.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        AppActions.shared.pending = .newChat
        return .result()
    }
}

struct CameraIntent: AppIntent {
    static let title: LocalizedStringResource = "Camera"
    static let description = IntentDescription("Take a photo and attach it in the main chat.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        AppActions.shared.pending = .camera
        return .result()
    }
}

/// "Call KrewBot" (V4): a call in the main chat. While voice calls are off it says how to turn them on.
struct CallIntent: AppIntent {
    static let title: LocalizedStringResource = "Call"
    static let description = IntentDescription("Talk with KrewBot hands-free in the main chat.")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        AppActions.shared.pending = .call
        return .result()
    }
}

struct LocalMuseShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: AskIntent(), phrases: ["Ask \(.applicationName)"], shortTitle: "Ask", systemImageName: "sparkles")
        AppShortcut(intent: NewChatIntent(), phrases: ["New \(.applicationName) chat", "Start a chat in \(.applicationName)"],
                    shortTitle: "New chat", systemImageName: "square.and.pencil")
        AppShortcut(intent: CameraIntent(), phrases: ["Show \(.applicationName) a photo", "\(.applicationName) camera"],
                    shortTitle: "Camera", systemImageName: "camera")
        AppShortcut(intent: CallIntent(), phrases: ["Call \(.applicationName)", "Talk to \(.applicationName)"],
                    shortTitle: "Call", systemImageName: "phone")
    }
}
