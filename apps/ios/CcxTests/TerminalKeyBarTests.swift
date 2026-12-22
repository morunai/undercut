import SwiftTerm
import Testing
import UIKit
@testable import Ccx

struct TerminalKeyBarTests {
    @Test func arrowsFollowTheProgramsCursorMode() {
        #expect(TerminalKeyBar.Key.up.bytes(applicationCursor: false) == Array("\u{1b}[A".utf8))
        #expect(TerminalKeyBar.Key.up.bytes(applicationCursor: true) == Array("\u{1b}OA".utf8))
        #expect(TerminalKeyBar.Key.left.bytes(applicationCursor: false) == Array("\u{1b}[D".utf8))
    }

    @Test func shiftTabIsTheBackTab() {
        #expect(TerminalKeyBar.Key.shiftTab.bytes(applicationCursor: false) == Array("\u{1b}[Z".utf8))
        #expect(TerminalKeyBar.Key.control.bytes(applicationCursor: false).isEmpty)
    }

    /// Control stays down until the next key; a key without a letter leaves it alone.
    @MainActor @Test func controlIsStickyAndLetsGo() throws {
        let terminal = SizedTerminalView(frame: CGRect(x: 0, y: 0, width: 402, height: 400), font: .monospacedSystemFont(ofSize: 10, weight: .regular))
        let bar = TerminalKeyBar(terminal: terminal)
        terminal.inputAccessoryView = bar
        bar.frame.size.width = 402
        bar.layoutIfNeeded()
        func find(_ id: String, in view: UIView) -> UIButton? {
            if view.accessibilityIdentifier == id { return view as? UIButton }
            return view.subviews.lazy.compactMap { find(id, in: $0) }.first
        }
        let control = try #require(find("terminal.key.control", in: bar))
        var typed = 0
        terminal.onTyped = { typed += 1 }
        control.sendActions(for: .primaryActionTriggered)
        #expect(control.isSelected && terminal.controlModifier)
        terminal.insertText("c")
        #expect(!control.isSelected && !terminal.controlModifier)
        #expect(typed == 1)
        control.sendActions(for: .primaryActionTriggered)
        for id in ["paste", "hide", "escape"] {
            let key = try #require(find("terminal.key.\(id)", in: bar))
            #expect(key.bounds.width >= 44 && key.bounds.height >= 44)
        }
        let picture = UIGraphicsImageRenderer(bounds: bar.bounds).image { bar.layer.render(in: $0.cgContext) }
        if let folder = ProcessInfo.processInfo.environment["CCX_E2E_SHOTS"] {
            try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
            try picture.pngData()?.write(to: URL(filePath: folder).appending(path: "terminal-keys.png"))
        }
    }
}
