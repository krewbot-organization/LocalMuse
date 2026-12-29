import SwiftUI
import LocalMuseCore
#if os(iOS)
import UIKit
#else
import AppKit
#endif

/// Screen data stays in this view for the lifetime of an explicitly opened preview.
struct DesktopActivity: View {
    let session: Session
    @State private var state: DesktopState?
    @State private var preview: String?
    @State private var previewTask: String?
    @State private var frame: Data?
    /// The preview's picture, decoded once per new frame (not on every redraw).
    @State private var picture: Image?
    @State private var error: String?
    @State private var request = 0
    @Environment(\.scenePhase) private var phase

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let state {
                ForEach(state.choices) { choice in
                    HStack {
                        Text(choice.label).lineLimit(1)
                        Menu("Choose Mac") {
                            ForEach(state.macs) { mac in
                                Button(mac.name) { act("choose", mac.id, task: choice.id) }
                            }
                        }
                    }.padding(8)
                }
                ForEach(state.macs) { mac in
                    if mac.paused || !mac.step.isEmpty || !mac.queue.isEmpty {
                        panel(mac)
                    }
                }
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
        // Asked on opening, and again at once when the assistant starts working (a desktop task starts only in a
        // chat's turn or a worker's run): then every 2 s while it works or a Mac has something, else every 15 s.
        .task(id: Poll(active: phase == .active, working: working)) {
            guard phase == .active else { setFrame(nil); preview = nil; return }
            while !Task.isCancelled {
                let id = preview
                await refresh(id == nil ? "status" : "preview", id, task: id == nil ? nil : previewTask, polling: true)
                try? await Task.sleep(for: Self.pollEvery(preview: id != nil, working: working, state: state))
            }
        }
    }

    private struct Poll: Hashable { let active: Bool; let working: Bool }
    private var working: Bool { session.chats.contains(where: \.busy) || session.runningWorkers > 0 }

    /// How long until the next status: 0.9 s for an open preview, 2 s while the assistant works or a Mac shows
    /// something (a task, a queue, a pause, a step, a question), 15 s when all is quiet.
    static func pollEvery(preview: Bool, working: Bool, state: DesktopState?) -> Duration {
        if preview { return .milliseconds(900) }
        let shows = state.map { s in
            !s.choices.isEmpty || s.macs.contains { $0.task != nil || $0.paused || $0.focus || !$0.step.isEmpty || !$0.queue.isEmpty }
        } ?? false
        return working || shows ? .seconds(2) : .seconds(15)
    }

    private func setFrame(_ data: Data?) {
        guard data != frame else { return }
        frame = data
        #if os(iOS)
        picture = data.flatMap(UIImage.init(data:)).map { Image(uiImage: $0) }
        #else
        picture = data.flatMap(NSImage.init(data:)).map { Image(nsImage: $0) }
        #endif
    }

    private func panel(_ mac: DesktopState.Mac) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Label(mac.name, systemImage: "desktopcomputer").font(.headline)
                Spacer()
                if mac.paused {
                    Button("Resume queue") { act("resume", mac.id) }
                } else if mac.online {
                    Button("Stop", role: .destructive) { act("stop", mac.id) }
                        .accessibilityLabel("Stop desktop task and pause queue")
                }
            }
            Text(mac.paused ? "Queue paused" : [mac.app, mac.step].filter { !$0.isEmpty }.joined(separator: " · "))
                .font(.subheadline)
            if let first = mac.queue.first { Text(first).lineLimit(1).font(.caption) }
            if mac.queue.count > 1 {
                DisclosureGroup("Waiting (\(mac.queue.count - 1))") {
                    ForEach(Array(mac.queue.indices.dropFirst()), id: \.self) { i in Text(mac.queue[i]).font(.caption) }
                }
            }
            if mac.focus {
                Button("Allow this task to take focus") { act("focus", mac.id, task: mac.task) }
            }
            if mac.online && !mac.paused, let activeTask = mac.task {
                Button(preview == mac.id ? "Hide preview" : "Show preview") {
                    #if os(iOS)
                    if preview != mac.id { UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil) }
                    #endif
                    setFrame(nil)
                    previewTask = activeTask
                    preview = preview == mac.id ? nil : mac.id
                }
                if preview == mac.id, let picture {
                    picture.resizable().scaledToFit().frame(maxHeight: 220)
                }
            }
        }
        .padding(12)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
        .padding(.horizontal)
    }

    private func act(_ action: String, _ id: String, task: String? = nil) {
        preview = nil
        setFrame(nil)
        Task { await refresh(action, id, task: task) }
    }

    private func refresh(_ action: String, _ id: String?, task: String? = nil, polling: Bool = false) async {
        request += 1
        let sent = request
        do {
            let result = try await session.desktopControl(action, device: id, task: task)
            guard !Task.isCancelled, sent == request else { return }
            // The same answer again changes nothing, so the panel isn't drawn again for it.
            if result != state { state = result }
            if action == "preview", preview == id, task == previewTask {
                setFrame(result.preview.flatMap { Data(base64Encoded: $0) })
                if frame == nil { preview = nil }
            }
            if !polling || action == "preview" || result.macs.allSatisfy({ $0.task == nil }) { error = nil }
        } catch {
            guard !Task.isCancelled, sent == request else { return }
            setFrame(nil)
            preview = nil
            if !polling || action == "preview" { self.error = error.localizedDescription }
        }
    }
}
