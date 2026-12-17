import ActivityKit
import SwiftUI
import WidgetKit

@main
struct ReplyWidget: Widget {
    typealias Context = ActivityViewContext<ReplyAttributes>

    private func label(_ context: Context) -> String {
        if context.isStale { return "Open KrewBot for the latest" }
        switch context.state.phase {
        case "tools": return "Using tools"
        case "writing": return "Writing a reply"
        case "failed": return "Couldn’t finish"
        case "stopped": return "Stopped"
        case "done": return "Reply ready"
        default: return "Working on your request"
        }
    }

    private func face(_ context: Context, size: CGFloat) -> some View {
        let phase = context.state.phase
        let mood: MuseMood = phase == "done" ? .done : phase == "failed" ? .oops : .thinking
        return MuseFaceDrawing(palette: .named(context.attributes.avatarColor), size: size, mood: mood,
                               look: mood == .thinking ? CGSize(width: 0, height: -size * 0.06) : .zero)
            .frame(width: size, height: size)
            .accessibilityLabel(context.attributes.assistantName ?? "KrewBot")
    }

    private func name(_ context: Context) -> some View {
        Text(verbatim: context.attributes.assistantName ?? "KrewBot").font(.headline).lineLimit(1)
    }

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ReplyAttributes.self) { context in
            HStack(spacing: 14) {
                face(context, size: 38)
                VStack(alignment: .leading, spacing: 3) {
                    name(context)
                    Text(label(context)).font(.subheadline).foregroundStyle(.secondary)
                }.layoutPriority(1)
                Spacer()
                if !context.isStale {
                    Text(context.attributes.started, style: .timer).monospacedDigit()
                        .multilineTextAlignment(.trailing).frame(maxWidth: 84)
                }
            }.padding(18)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 8) { face(context, size: 28); name(context) }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if !context.isStale { Text(context.attributes.started, style: .timer).monospacedDigit().frame(width: 80) }
                }
                DynamicIslandExpandedRegion(.bottom) { Text(label(context)).frame(maxWidth: .infinity, alignment: .leading) }
            } compactLeading: {
                face(context, size: 20)
            } compactTrailing: {
                if context.isStale { Image(systemName: "questionmark") }
                else { Text(context.attributes.started, style: .timer).monospacedDigit().frame(width: 50) }
            } minimal: {
                face(context, size: 20)
            }
        }
    }
}
