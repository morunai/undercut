import AppKit
import SwiftTerm
import XCTest
@testable import Ccx

/// QA P0 "Search can execute text in the terminal behind it": while the palette, the find bar, a rename field or a
/// sheet is up, nothing typed reaches a terminal's PTY; the overlay's field gets it instead.
@MainActor
final class InputCaptureTests: XCTestCase {
    private final class Recorder: NSObject, TerminalViewDelegate {
        var sent: [UInt8] = []
        var text: String { String(decoding: sent, as: UTF8.self) }
        func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {}
        func setTerminalTitle(source: TerminalView, title: String) {}
        func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
        func send(source: TerminalView, data: ArraySlice<UInt8>) { sent += data }
        func scrolled(source: TerminalView, position: Double) {}
        func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
    }

    private var window: NSWindow!
    private var terminal: CcxTerminalView!
    private var recorder: Recorder!

    override func setUp() async throws {
        InputCapture.shared.reset()
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 600, height: 400), styleMask: [.titled],
                          backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        terminal = CcxTerminalView(frame: NSRect(x: 0, y: 40, width: 600, height: 360))
        recorder = Recorder()
        terminal.terminalDelegate = recorder
        window.contentView?.addSubview(terminal)
        XCTAssertTrue(window.makeFirstResponder(terminal))
    }

    override func tearDown() async throws {
        InputCapture.shared.reset()
        window.close()
        window = nil
    }

    private func key(_ chars: String, code: UInt16 = 18, flags: NSEvent.ModifierFlags = []) -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
                         windowNumber: window.windowNumber, context: nil, characters: chars,
                         charactersIgnoringModifiers: chars, isARepeat: false, keyCode: code)!
    }

    private func addField(_ id: String = "palette") -> CaptureTextField {
        let field = CaptureTextField(frame: NSRect(x: 10, y: 5, width: 200, height: 22))
        field.captureId = id
        window.contentView?.addSubview(field)
        return field
    }

    func testTypingReachesTheTerminalWhenNothingCaptures() {
        terminal.keyDown(with: key("1"))
        terminal.insertText("23", replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertEqual(recorder.text, "123")
        XCTAssertFalse(InputCapture.shared.isCaptured)
    }

    func testAFieldInTheWindowCapturesAndTakesTheKeyboard() {
        let field = addField()
        XCTAssertTrue(InputCapture.shared.isCaptured)
        XCTAssertTrue(field.hasFocus, "the field makes itself first responder")
        window.makeFirstResponder(terminal)
        XCTAssertFalse(window.firstResponder === terminal, "a terminal refuses focus while captured")
        let back = expectation(description: "the field takes the keyboard back")
        DispatchQueue.main.async { if field.hasFocus { back.fulfill() } }
        wait(for: [back], timeout: 1)
    }

    /// The QA sequence: the terminal still had the keyboard when the palette appeared; 1, 2, 3, Return.
    func testKeysThatStillReachTheTerminalGoToTheFieldNotThePTY() {
        let field = addField()
        for c in ["1", "2", "3"] { terminal.keyDown(with: key(c)) }
        terminal.insertText("4", replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertEqual(field.stringValue, "1234")
        terminal.keyDown(with: key("\r", code: 36))
        XCTAssertEqual(recorder.sent, [], "nothing typed reaches the shell, Return included")
        XCTAssertGreaterThanOrEqual(InputCapture.shared.blockedCount, 5)
    }

    func testPasteWhileCapturedGoesToTheField() {
        let field = addField("find-thr_1")
        let saved = NSPasteboard.general.string(forType: .string)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString("rm -rf build", forType: .string)
        terminal.paste(self)
        if let saved { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(saved, forType: .string) }
        XCTAssertEqual(recorder.sent, [])
        XCTAssertEqual(field.stringValue, "rm -rf build")
    }

    func testModelCaptureWithoutAFieldHoldsKeysAndReplaysThemIntoTheField() {
        var paletteOpen = true
        InputCapture.shared.modelCaptured = { paletteOpen }
        InputCapture.shared.refresh()
        terminal.keyDown(with: key("a"))
        terminal.keyDown(with: key("b"))
        XCTAssertEqual(recorder.sent, [], "a sheet or a palette whose field is not there yet still blocks")
        let field = addField()
        XCTAssertEqual(field.stringValue, "ab", "keys typed before the field existed land in it")
        field.removeFromSuperview()
        paletteOpen = false
        InputCapture.shared.refresh()
        XCTAssertFalse(InputCapture.shared.isCaptured)
    }

    func testReleaseHandsTheKeyboardBackOnce() {
        var released: [(NSView?, NSView?)] = []
        InputCapture.shared.onRelease = { previous, requested in released.append((previous, requested)) }
        let field = addField()
        XCTAssertNotNil(field.window)
        let other = CcxTerminalView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        InputCapture.shared.deferFocus(other)
        field.removeFromSuperview()
        XCTAssertEqual(released.count, 1)
        XCTAssertTrue(released.first?.0 === terminal, "the terminal that had the keyboard")
        XCTAssertTrue(released.first?.1 === other, "the terminal asked for meanwhile")
        terminal.keyDown(with: key("x"))
        XCTAssertEqual(recorder.text, "x", "typing reaches the terminal again")
    }

    func testStackedFieldsTopOneOwnsTyping() {
        let find = addField("find-thr_1")
        let palette = addField("palette")
        terminal.keyDown(with: key("k"))
        XCTAssertEqual(palette.stringValue, "k")
        XCTAssertEqual(find.stringValue, "")
        palette.removeFromSuperview()
        XCTAssertTrue(InputCapture.shared.isCaptured, "the find bar is still open")
        terminal.keyDown(with: key("f"))
        XCTAssertEqual(find.stringValue, "f")
        XCTAssertEqual(recorder.sent, [])
    }

    /// A find bar takes the keyboard from its own terminal only: the split's other pane and the drawer keep typing.
    func testAFindFieldLeavesOtherTerminalsOfTheWindowAlone() {
        let other = CcxTerminalView(frame: NSRect(x: 300, y: 40, width: 300, height: 360))
        let otherRecorder = Recorder()
        other.terminalDelegate = otherRecorder
        window.contentView?.addSubview(other)
        let find = CaptureTextField(frame: NSRect(x: 10, y: 5, width: 200, height: 22))
        find.captureId = "find-thr_1"
        find.scope = { [weak terminal] in terminal }
        window.contentView?.addSubview(find)
        XCTAssertFalse(InputCapture.shared.allowsInput(to: terminal), "its own terminal is captured")
        XCTAssertTrue(InputCapture.shared.allowsInput(to: other))
        XCTAssertTrue(window.makeFirstResponder(other), "a click gives the other terminal the keyboard")
        XCTAssertFalse(InputCapture.shared.intercept(key("l"), from: other))
        other.keyDown(with: key("l"))
        other.insertText("s", replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertEqual(otherRecorder.text, "ls")
        XCTAssertEqual(find.stringValue, "")
        terminal.keyDown(with: key("q"))
        XCTAssertEqual(find.stringValue, "q", "typing into the bar's own terminal still goes to the bar")
        XCTAssertEqual(recorder.sent, [])
        // The palette is for the whole window.
        let palette = addField()
        XCTAssertFalse(InputCapture.shared.allowsInput(to: other))
        other.keyDown(with: key("k"))
        XCTAssertEqual(palette.stringValue, "k")
        XCTAssertEqual(otherRecorder.text, "ls")
    }

    /// AppModel: the palette and sheets capture; closing them gives the keyboard back.
    func testAppModelPaletteAndSheetCapture() {
        let defaults = scratchDefaults()
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47996"])
        let api = FakeAPI()
        let model = AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, bundled: nil, defaults: defaults),
                             defaults: defaults)
        model.installInputCapture()
        XCTAssertFalse(InputCapture.shared.isCaptured)
        model.paletteOpen = true
        XCTAssertTrue(InputCapture.shared.isCaptured)
        terminal.keyDown(with: key("1"))
        XCTAssertEqual(recorder.sent, [])
        model.paletteOpen = false
        XCTAssertFalse(InputCapture.shared.isCaptured)
        model.sheet = .deleteThread("thr_1")
        XCTAssertTrue(InputCapture.shared.isCaptured)
        model.sheet = nil
        XCTAssertFalse(InputCapture.shared.isCaptured)
    }
}
