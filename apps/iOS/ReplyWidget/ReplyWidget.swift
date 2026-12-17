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

    private func symbol(_ context: Context) -> Image {
        Image(systemName: context.isStale ? "arrow.clockwise" : context.state.phase == "writing" ? "pencil.line" : "sparkles")
    }

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ReplyAttributes.self) { context in
            HStack(spacing: 14) {
                symbol(context).font(.title2.bold()).foregroundStyle(.orange)
                VStack(alignment: .leading, spacing: 3) {
                    Text("KrewBot").font(.headline)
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
                DynamicIslandExpandedRegion(.leading) { Label("KrewBot", systemImage: "sparkles").foregroundStyle(.orange) }
                DynamicIslandExpandedRegion(.trailing) {
                    if !context.isStale { Text(context.attributes.started, style: .timer).monospacedDigit().frame(width: 80) }
                }
                DynamicIslandExpandedRegion(.bottom) { Text(label(context)).frame(maxWidth: .infinity, alignment: .leading) }
            } compactLeading: {
                symbol(context).foregroundStyle(.orange)
            } compactTrailing: {
                if context.isStale { Image(systemName: "questionmark") }
                else { Text(context.attributes.started, style: .timer).monospacedDigit().frame(width: 50) }
            } minimal: {
                symbol(context).foregroundStyle(.orange)
            }
        }
    }
}
