// Run with swift on an unlocked Mac. This window records real mouse events and never sends input.
import AppKit

final class Target: NSView {
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private let centers = [CGPoint(x: 125, y: 87), CGPoint(x: 391, y: 214)]
    private var hits = 0

    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        bounds.fill()
        for (index, point) in centers.enumerated() {
            (hits > index ? NSColor.systemGreen : NSColor.systemBlue).setFill()
            NSBezierPath(ovalIn: NSRect(x: point.x - 12, y: point.y - 12, width: 24, height: 24)).fill()
        }
    }

    override func mouseDown(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        print("mouseDown x=\(p.x) y=\(p.y) in content points")
        guard hits < centers.count, hypot(p.x - centers[hits].x, p.y - centers[hits].y) <= 12 else {
            print("FAIL unexpected click")
            exit(1)
        }
        hits += 1
        needsDisplay = true
        if hits == centers.count { print("Both targets received clicks. Inspect the window for two green dots.") }
        fflush(stdout)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let frame = NSRect(x: 0, y: 0, width: 520, height: 300)
let window = NSWindow(contentRect: frame, styleMask: [.titled, .closable], backing: .buffered, defer: false)
window.title = "KrewBot coordinate check"
window.contentView = Target(frame: frame)
window.center()
window.makeKeyAndOrderFront(nil)
print("pid=\(getpid()) window_id=\(window.windowNumber) backingScale=\(window.backingScaleFactor)")
fflush(stdout)
let close = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) { _ in
    exit(0)
}
app.run()
