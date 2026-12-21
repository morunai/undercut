import AppKit
import XCTest
@testable import Ccx
@testable import SwiftTerm

/// What tmux sent a 140x46 client, one entry per frame (recorded with scripts/perf/record-terminal-streams.ts).
struct TerminalStream {
    static let cols = 140, rows = 46
    let frames: [[UInt8]]

    init(_ name: String) throws {
        let bundle = Bundle(for: TerminalPerfTests.self)
        let url = try XCTUnwrap(bundle.url(forResource: name, withExtension: "stream"))
        let bytes = [UInt8](try (Data(contentsOf: url) as NSData).decompressed(using: .zlib) as Data)
        var frames: [[UInt8]] = []
        var i = 0
        while i + 4 <= bytes.count {
            let n = (0..<4).reduce(0) { $0 | Int(bytes[i + $1]) << (8 * $1) }
            frames.append(Array(bytes[(i + 4)..<(i + 4 + n)]))
            i += 4 + n
        }
        self.frames = frames
    }
}

/// A terminal in a window that is never shown: AppKit draws it into its layer as on screen, at the display's scale.
@MainActor
final class DrawnTerminal {
    let view: CcxTerminalView
    let window: NSWindow
    private let sink = TerminalInputTests.Sink()

    init(cols: Int, rows: Int, extraHeight: CGFloat = 0, defaults: UserDefaults) {
        view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 800, height: 400))
        view.terminalDelegate = sink
        view.apply(TerminalSettings(defaults: defaults))
        window = NSWindow(contentRect: view.frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView?.addSubview(view)
        view.setFrameSize(NSSize(width: view.cellSize.width * CGFloat(cols) + 0.5,
                                 height: view.cellSize.height * CGFloat(rows) + extraHeight))
        // AppKit draws only what its window shows.
        window.setContentSize(view.frame.size)
        display()
    }

    /// What a display refresh does after a feed: update what changed, draw it, commit.
    func display() {
        view.updateDisplay()
        view.displayIfNeeded()
        CATransaction.flush()
    }
}
