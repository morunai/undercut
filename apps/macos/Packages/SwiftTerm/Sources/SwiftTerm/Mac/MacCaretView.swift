//
//  MacCaretView.swift
//  
// Implements the caret of the Mac terminal view
//
//  Created by Miguel de Icaza on 3/20/20.
//

#if os(macOS)
import Foundation
import AppKit
import CoreText
import CoreGraphics

/// Shows the cursor. (ccx: a layer of the terminal's, not a view. Every move of a view goes through the window's layout
/// engine, which lays out every SwiftUI view around the terminal: twice for each character typed.)
class CaretView: NSObject, CALayerDelegate {
    weak var terminal: TerminalView?
    let layer = CALayer()
    /// What is drawn in the caret; the same again is not drawn again.
    private struct Look: Equatable {
        var code: Int32 = 0
        var width: Int8 = 1
        var attribute = CharData.defaultAttr
        var hidesText = false
        /// Fonts and colours of the text.
        var generation = -1
        var color: NSColor?
        var textColor: NSColor?
    }
    private var look = Look()
    private var char = CharData.Null
    var ctline: CTLine?
    /// Cell width of the character currently under the caret (2 for full-width
    /// CJK). Used to center its glyph within the caret, matching the text.
    var glyphColumnWidth: Int = 1
    var powerlineCodePoint: UInt32?
    var tracksFocus = true {
        didSet {
            updateCursorStyle()
        }
    }
    /// Times drawn (tests).
    private(set) var drawn = 0
    
    init (frame: CGRect, cursorStyle: CursorStyle, terminal: TerminalView)
    {
        self.terminal = terminal
        style = cursorStyle
        super.init()
        layer.anchorPoint = .zero
        layer.isOpaque = false
        layer.needsDisplayOnBoundsChange = true
        layer.contentsScale = terminal.backingScaleFactor()
        layer.delegate = self
        self.frame = frame
        updateView()
    }

    /// In the terminal's coordinates.
    var frame: CGRect {
        get { CGRect(origin: CGPoint(x: layer.position.x - offset.x, y: layer.position.y - offset.y), size: layer.bounds.size) }
        set {
            let position = CGPoint(x: newValue.minX + offset.x, y: newValue.minY + offset.y)
            if layer.position != position { layer.position = position }
            if layer.bounds.size != newValue.size { layer.bounds.size = newValue.size }
        }
    }

    /// To the pixels its row is on (`pixelOffset`).
    var offset = CGPoint.zero {
        didSet {
            guard offset != oldValue else { return }
            layer.position = CGPoint(x: layer.position.x - oldValue.x + offset.x, y: layer.position.y - oldValue.y + offset.y)
        }
    }

    var bounds: CGRect { layer.bounds }

    var isHidden: Bool {
        get { layer.isHidden }
        set { if layer.isHidden != newValue { layer.isHidden = newValue } }
    }

    /// Over the text being composed, which is a view of its own above the terminal's text.
    var isRaised = false {
        didSet { if isRaised != oldValue { layer.zPosition = isRaised ? 1 : 0 } }
    }

    /// The window's screen may have another scale now.
    func updateScale() {
        guard let scale = terminal?.window?.backingScaleFactor, layer.contentsScale != scale else { return }
        layer.contentsScale = scale
        updateView()
    }

    /// Nothing slides or fades but the blink.
    func action(for layer: CALayer, forKey event: String) -> (any CAAction)? { NSNull() }

    func setText (ch: CharData) {
        guard let terminal else { return }
        let hidesText = !terminal.textBlinkVisible && ch.attribute.style.contains(.blink)
        let new = Look(code: ch.code, width: ch.width, attribute: ch.attribute, hidesText: hidesText,
                       generation: terminal.renderGeneration, color: terminal.effectiveCaretColor,
                       textColor: terminal.effectiveCaretTextColor)
        if new == look { return }
        look = new
        char = ch
        ctline = nil
        updateView()
    }

    /// The text under the caret, laid out when it is first drawn: a bar or an underline shows none of it.
    func layOutText() -> CTLine? {
        if let ctline { return ctline }
        guard let terminal else { return nil }
        glyphColumnWidth = max(1, Int(char.width))
        if look.hidesText {
            powerlineCodePoint = nil
        } else {
            powerlineCodePoint = PowerlineRenderer.glyph(for: UInt32(char.code)) == nil
                ? nil : UInt32(char.code)
        }
        let character = look.hidesText ? " " : terminal.terminal.getCharacter(for: char)
        let res = NSAttributedString (
            string: UnicodeUtil.textPresentationAdjusted (character),
            attributes: terminal.getAttributedValue(char.attribute,
                                                    usingFg: terminal.effectiveCaretColor,
                                                    andBg: terminal.effectiveCaretTextColor))
        ctline = CTLineCreateWithAttributedString(res)
        return ctline
    }
    
    var style: CursorStyle {
        didSet {
            updateCursorStyle ()
        }
    }
    
    func updateCursorStyle () {
        let canBlink = !tracksFocus || (terminal?.hasFocus ?? true)
        switch style {
        case .blinkUnderline, .blinkBlock, .blinkBar:
            updateAnimation(to: canBlink)
        case .steadyBar, .steadyBlock, .steadyUnderline:
            updateAnimation(to: false)
        }
        updateView ()
    }
    
    func updateAnimation (to: Bool) {
        layer.removeAllAnimations()
        layer.opacity = 1
        if to {
            let anim = CABasicAnimation.init(keyPath: #keyPath (CALayer.opacity))
            anim.duration = 0.7
            anim.autoreverses = true
            anim.repeatCount = Float.infinity
            anim.fromValue = NSNumber (floatLiteral: 1)
            anim.toValue = NSNumber (floatLiteral: 0)
            anim.timingFunction = CAMediaTimingFunction (name: .easeIn)
            // Left to itself it runs at the display's rate: at 120 Hz the window server then composites all of the screen
            // for it, which took half a core for as long as the terminal had the focus.
            anim.preferredFrameRateRange = CAFrameRateRange (minimum: 15, maximum: 30, preferred: 30)
            layer.add(anim, forKey: #keyPath (CALayer.opacity))
        }
    }
    
    func disableAnimations () {
        layer.removeAllAnimations()
        layer.opacity = 1
    }
    
    public var defaultCaretColor = NSColor.selectedControlColor
    
    public var caretColor: NSColor = NSColor.selectedControlColor {
        didSet {
            updateView()
        }
    }

    public var defaultCaretTextColor: NSColor? = nil
    public var caretTextColor: NSColor? = nil {
        didSet {
            updateView()
        }
    }

    public var focused: Bool = false {
        didSet {
            updateCursorStyle()
        }
    }

    func updateView() {
        layer.setNeedsDisplay()
    }
    
    func draw(_ layer: CALayer, in context: CGContext) {
        drawn += 1
        drawCursor (in: context, hasFocus: tracksFocus ? (terminal?.hasFocus ?? true) : true)
    }
}
#endif
