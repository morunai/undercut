import AppKit
import XCTest
@testable import Ccx

/// A word an input method still composes (Telex keeps it marked until a space) must count when a button saves the
/// field: the rename sheet's Rename button read the binding without it, so the name did not change.
@MainActor
final class TextCompositionTests: XCTestCase {
    private func focusedField(_ value: String) -> (NSWindow, NSTextField, NSTextView) {
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 300, height: 80), styleMask: [.titled],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let field = NSTextField(string: value)
        field.frame = CGRect(x: 10, y: 10, width: 200, height: 24)
        window.contentView?.addSubview(field)
        window.orderFront(nil)
        XCTAssertTrue(window.makeFirstResponder(field))
        let editor = window.fieldEditor(false, for: field) as! NSTextView
        return (window, field, editor)
    }

    func testComposingWordIsCommittedAndReturned() {
        let (window, field, editor) = focusedField("")
        defer { window.close() }
        editor.insertText("Dự án ", replacementRange: NSRange(location: NSNotFound, length: 0))
        editor.setMarkedText("mới", selectedRange: NSRange(location: 3, length: 0),
                             replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertTrue(editor.hasMarkedText())

        XCTAssertEqual(TextComposition.commit(), "Dự án mới")
        XCTAssertFalse(editor.hasMarkedText())
        XCTAssertEqual(field.stringValue, "Dự án mới", "the field (and so its binding) has the word too")
    }

    func testNothingComposingLeavesTheFieldAlone() {
        let (window, field, _) = focusedField("acme-web")
        defer { window.close() }
        XCTAssertNil(TextComposition.commit())
        XCTAssertEqual(field.stringValue, "acme-web")
    }
}
