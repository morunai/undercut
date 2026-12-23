import AppKit
import SwiftUI

/// An overlay's text field (palette, find bar, inline renames) that owns the keyboard while it is on screen.
///
/// SwiftUI's `TextField` + `@FocusState` sometimes leaves an AppKit view (the terminal) as first responder, e.g. right
/// after a sheet was cancelled, so what the user typed into the search went to the shell. This field registers with
/// `InputCapture` as soon as it is in a window (terminals stop taking input), makes itself first responder explicitly
/// (retrying until the window accepts it) and receives any keystroke that still lands in a terminal.
final class CaptureTextField: NSTextField {
    var captureId = "field"
    /// Select the whole text when it first takes the keyboard (renames, the find query). Taking the keyboard back
    /// from a terminal later always puts the caret at the end, so the next keystroke appends.
    var selectsAllInitially = false
    /// The one terminal this field takes the keyboard from (the find bar: its own). nil: every terminal of the window.
    var scope: (() -> NSView?)?
    private var focusRetries = 0
    private var initialFocusPending = true

    /// The field (its field editor) is first responder.
    var hasFocus: Bool {
        guard let responder = window?.firstResponder else { return false }
        if responder === self { return true }
        if let text = responder as? NSText, text.delegate === self { return true }
        return false
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        MainActor.assumeIsolated {
            if window != nil {
                InputCapture.shared.begin(captureId, field: self)
                requestFocus()
            } else {
                InputCapture.shared.end(field: self)
            }
        }
    }

    /// Take the keyboard now if the window lets us. Returns whether the field has it.
    @discardableResult
    func takeFocus() -> Bool {
        guard let window else { return false }
        if hasFocus { return true }
        window.makeFirstResponder(self)
        if hasFocus {
            let initial = initialFocusPending
            initialFocusPending = false
            if let editor = currentEditor() {
                let length = (stringValue as NSString).length
                editor.selectedRange = selectsAllInitially && initial ? NSRange(location: 0, length: length)
                                                                      : NSRange(location: length, length: 0)
            }
            MainActor.assumeIsolated { InputCapture.shared.fieldFocused(self) }
            return true
        }
        return false
    }

    /// Focus now, or retry for a moment (a field just added may not be in the responder chain yet).
    func requestFocus() {
        focusRetries = 0
        initialFocusPending = true
        attemptFocus()
    }

    private func attemptFocus() {
        if takeFocus() { return }
        guard window != nil, focusRetries < 25 else { return }
        focusRetries += 1
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.02) { [weak self] in self?.attemptFocus() }
    }
}

/// SwiftUI wrapper of `CaptureTextField`.
struct CaptureField: NSViewRepresentable {
    var captureId: String
    var placeholder: String
    @Binding var text: String
    var font: NSFont = .systemFont(ofSize: 13)
    var textColor: NSColor = .labelColor
    /// Select the whole text when focused (renames).
    var selectAll = false
    /// See `CaptureTextField.scope`.
    var scope: (() -> NSView?)?
    /// Bump to focus the field again (⌘F while the bar is already open).
    var focusRequest = 0
    var accessibilityId: String?
    /// Return (`shift`: ⇧Return).
    var onSubmit: (_ shift: Bool) -> Void = { _ in }
    var onEscape: () -> Void = {}
    /// ↑ (-1) / ↓ (+1); return true when handled.
    var onMove: ((Int) -> Bool)?
    /// ← (-1) / → (+1); return true when handled, else the text cursor moves.
    var onMoveSideways: ((Int) -> Bool)?
    /// The field lost the keyboard (click elsewhere): renames commit.
    var onFocusLost: (() -> Void)?

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> CaptureTextField {
        let field = CaptureTextField()
        field.captureId = captureId
        field.scope = scope
        field.isBordered = false
        field.isBezeled = false
        field.drawsBackground = false
        field.focusRingType = .none
        field.usesSingleLineMode = true
        field.lineBreakMode = .byClipping
        field.cell?.isScrollable = true
        field.cell?.wraps = false
        field.setContentHuggingPriority(.defaultLow, for: .horizontal)
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        field.delegate = context.coordinator
        field.stringValue = text
        if let accessibilityId { field.setAccessibilityIdentifier(accessibilityId) }
        apply(field)
        field.selectsAllInitially = selectAll
        context.coordinator.lastFocusRequest = focusRequest
        return field
    }

    func updateNSView(_ field: CaptureTextField, context: Context) {
        context.coordinator.parent = self
        field.scope = scope
        if field.stringValue != text {
            field.stringValue = text
        }
        apply(field)
        if context.coordinator.lastFocusRequest != focusRequest {
            context.coordinator.lastFocusRequest = focusRequest
            field.requestFocus()
        }
    }

    private func apply(_ field: NSTextField) {
        if field.font != font { field.font = font }
        if field.textColor != textColor { field.textColor = textColor }
        if field.placeholderString != placeholder { field.placeholderString = placeholder }
    }

    static func dismantleNSView(_ field: CaptureTextField, coordinator: Coordinator) {
        coordinator.dismantled = true
        MainActor.assumeIsolated { InputCapture.shared.end(field: field) }
    }

    @MainActor
    final class Coordinator: NSObject, NSTextFieldDelegate {
        var parent: CaptureField
        var lastFocusRequest = 0
        var dismantled = false

        init(_ parent: CaptureField) { self.parent = parent }

        func controlTextDidChange(_ note: Notification) {
            guard let field = note.object as? NSTextField else { return }
            if parent.text != field.stringValue { parent.text = field.stringValue }
        }

        func controlTextDidEndEditing(_ note: Notification) {
            guard !dismantled else { return }
            parent.onFocusLost?()
        }

        func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
            switch selector {
            case #selector(NSResponder.insertNewline(_:)), #selector(NSResponder.insertLineBreak(_:)),
                 #selector(NSResponder.insertNewlineIgnoringFieldEditor(_:)):
                let shift = NSApp.currentEvent?.modifierFlags.contains(.shift) ?? false
                parent.onSubmit(shift)
                return true
            case #selector(NSResponder.cancelOperation(_:)):
                parent.onEscape()
                return true
            case #selector(NSResponder.moveUp(_:)):
                return parent.onMove?(-1) ?? false
            case #selector(NSResponder.moveDown(_:)):
                return parent.onMove?(1) ?? false
            case #selector(NSResponder.moveLeft(_:)):
                return parent.onMoveSideways?(-1) ?? false
            case #selector(NSResponder.moveRight(_:)):
                return parent.onMoveSideways?(1) ?? false
            default:
                return false
            }
        }
    }
}
