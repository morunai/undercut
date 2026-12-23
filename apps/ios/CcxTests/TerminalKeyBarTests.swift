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

    @Test func controlChangesArrowsAndSlashOnly() {
        typealias Key = TerminalKeyBar.Key
        for (key, letter) in [(Key.up, "A"), (.down, "B"), (.right, "C"), (.left, "D")] {
            for application in [false, true] {
                #expect(key.bytes(applicationCursor: application, control: true) == Array("\u{1b}[1;5\(letter)".utf8))
            }
        }
        #expect(Key.slash.bytes(applicationCursor: false, control: true) == [0x1f])
        for key in [Key.escape, .control, .tab, .shiftTab, .pipe, .tilde] {
            #expect(key.bytes(applicationCursor: false, control: true) == key.bytes(applicationCursor: false))
        }
    }

    @Test func whatIsPastedCannotEndThePasteOrPressKeys() {
        #expect(TerminalPaste.clean("a\u{1b}[201~b") == "a[201~b")
        #expect(TerminalPaste.clean("x\r\ny\nz") == "x\ry\rz")
        #expect(TerminalPaste.clean("a\tb\u{0}\u{3}\u{7f}\u{9b}c") == "a\tbc")
        #expect(TerminalPaste.clean("Đường 👨‍👩‍👧") == "Đường 👨‍👩‍👧")
    }

    /// Control stays down until the next key.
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
        try #require(find("terminal.key.left", in: bar)).sendActions(for: .touchDown)
        #expect(control.isSelected, "an arrow types when let go")
        try #require(find("terminal.key.left", in: bar)).sendActions(for: .touchUpInside)
        #expect(!control.isSelected && !terminal.controlModifier)
        #expect(typed == 2)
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

    /// On the narrowest iPhones too, the arrows need no scrolling.
    @MainActor @Test func theArrowsAreInSight() throws {
        func find(_ id: String, in view: UIView) -> UIButton? {
            if view.accessibilityIdentifier == id { return view as? UIButton }
            return view.subviews.lazy.compactMap { find(id, in: $0) }.first
        }
        for width in [375.0, 393, 402] {
            let terminal = SizedTerminalView(frame: CGRect(x: 0, y: 0, width: width, height: 400), font: .monospacedSystemFont(ofSize: 10, weight: .regular))
            let bar = TerminalKeyBar(terminal: terminal)
            bar.frame.size.width = width
            bar.layoutIfNeeded()
            let paste = try #require(find("terminal.key.paste", in: bar))
            let end = paste.convert(paste.bounds, to: bar).minX
            for id in ["left", "up", "down", "right"] {
                let key = try #require(find("terminal.key.\(id)", in: bar))
                let frame = key.convert(key.bounds, to: bar)
                #expect(frame.minX >= 0 && frame.maxX <= end, "\(id) at \(width) pt")
            }
        }
    }

    /// Scrolled back in tmux, on any screen: the top row ends in its place.
    @Test func historyIsSeenOnTheTopRow() {
        #expect(TerminalBridge.showsHistory(topRow: "  some output                    [9/1980]"))
        #expect(!TerminalBridge.showsHistory(topRow: "  some output                    [0/1980]"))
        #expect(!TerminalBridge.showsHistory(topRow: "see [9/1980] in the log"))
        #expect(!TerminalBridge.showsHistory(topRow: nil))
    }

    @Test func aDragBecomesWholeWheelReports() {
        var steps = WheelSteps()
        #expect(steps.take(0, step: 13) == 0)
        #expect(steps.take(12, step: 13) == 0)
        #expect(steps.take(2, step: 13) == 1) // 1 left over
        #expect(steps.take(38, step: 13) == 3)
        #expect(steps.take(-12, step: 13) == 0)
        #expect(steps.take(-28, step: 13) == -3)
    }

    /// Zoomed in on the Mac's grid a drag pans; otherwise it is for the terminal.
    @MainActor @Test func aDragScrollsUnlessThereIsSomethingToPan() {
        let terminal = SizedTerminalView(frame: CGRect(x: 0, y: 0, width: 402, height: 600), font: .monospacedSystemFont(ofSize: 10, weight: .regular))
        let zoom = TerminalZoomView(terminal: terminal)
        zoom.layoutIfNeeded()
        #expect(zoom.fitsHeight && terminal.frame.size == zoom.bounds.size)
        zoom.setGrid(.init(cols: 120, rows: 36))
        zoom.layoutIfNeeded()
        #expect(zoom.fitsHeight)
        zoom.zoomScale = zoom.maximumZoomScale
        #expect(!zoom.fitsHeight)
        #expect(!terminal.isScrollEnabled && !terminal.allowMouseReporting)
    }
}
