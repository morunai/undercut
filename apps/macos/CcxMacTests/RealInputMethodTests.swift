import AppKit
import Carbon
import SwiftTerm
import XCTest
@testable import Ccx

/// Typing through the real input method the Mac has selected (Vietnamese Telex), not a stand-in. macOS hands keys to an
/// input method only in the frontmost app, so this brings the test runner forward for a few seconds: it runs only
/// when asked (`TEST_RUNNER_CCX_REAL_IME=1`), with a Telex input source selected, and keys typed meanwhile go to it.
@MainActor
final class RealInputMethodTests: XCTestCase {
    func testTelexComposesAtTheCaretAndKeysCommitFirst() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["CCX_REAL_IME"] == "1", "set TEST_RUNNER_CCX_REAL_IME=1")
        let source = TISCopyCurrentKeyboardInputSource().takeRetainedValue()
        let id = TISGetInputSourceProperty(source, kTISPropertyInputSourceID)
            .map { Unmanaged<CFString>.fromOpaque($0).takeUnretainedValue() as String } ?? ""
        try XCTSkipUnless(id.contains("Telex"), "select a Vietnamese Telex input source first (now: \(id))")

        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 600, height: 200))
        let sink = TerminalInputTests.Sink()
        view.terminalDelegate = sink
        view.optionAsMetaKey = true
        let window = NSWindow(contentRect: view.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        NSApp.setActivationPolicy(.regular)
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
        XCTAssertTrue(window.makeFirstResponder(view))
        let deadline = Date().addingTimeInterval(5)
        while !NSApp.isActive || !window.isKeyWindow, Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
        try XCTSkipUnless(NSApp.isActive, "the test runner could not come forward")
        defer { window.close() }

        let codes: [Character: UInt16] = ["v": 9, "i": 34, "e": 14, "t": 17, "j": 38, "n": 45, "a": 0, "m": 46, " ": 49]
        func send(_ chars: String, code: UInt16, flags: NSEvent.ModifierFlags = []) {
            let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags,
                                         timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                         context: nil, characters: chars, charactersIgnoringModifiers: chars,
                                         isARepeat: false, keyCode: code)!
            window.sendEvent(event)
            RunLoop.main.run(until: Date().addingTimeInterval(0.08))
        }
        func type(_ text: String) { for c in text { send(String(c), code: codes[c]!) } }
        let cell = view.cellSize.width
        let start = view.caretFrame.minX

        type("vieetj")
        XCTAssertTrue(view.hasMarkedText(), "Telex composes in place")
        XCTAssertEqual(sink.text, "", "nothing reaches the program while composing")
        XCTAssertEqual(view.caretFrame.minX, start + CGFloat((view.markedRange().length)) * cell, accuracy: cell * 0.5,
                       "the caret is after the composed text, not at its start")
        type(" ")
        XCTAssertFalse(view.hasMarkedText())
        XCTAssertEqual(sink.text.precomposedStringWithCanonicalMapping, "việt ")

        sink.sent = []
        type("nam")
        let left = String(UnicodeScalar(NSLeftArrowFunctionKey)!)
        send(left, code: 123, flags: [.option, .function, .numericPad])
        XCTAssertFalse(view.hasMarkedText())
        XCTAssertEqual(sink.text, "nam\u{1b}b", "⌥← commits the word, then moves back over it")
    }
}
