//
//  PlainCells.swift
//  SwiftTerm (ccx)
//
//  Most rows are plain: letters, signs and lines of one column each, whose glyphs do not depend on their neighbours.
//  Those are laid out from a table, without an attributed string and a CoreText line for each row.
//
#if os(macOS)
import AppKit
import CoreText

/// The glyphs of a font's one-column characters. Main thread only.
final class PlainFont {
    struct Glyph {
        /// 0: a blank.
        let glyph: CGGlyph
        /// From the baseline.
        let y: CGFloat
        let low: CGFloat
        let high: CGFloat
    }

    private enum Entry {
        case glyph(Glyph)
        /// Several glyphs, none, or one of another font: CoreText lays out the row.
        case shaped
    }

    let font: CTFont
    /// The font joins no characters (a ligature) and changes none by what is next to it.
    let isPlain: Bool
    private var ascii: [Entry] = []
    private var others: [Int32: Entry] = [:]

    private static var fonts: [CTFont: PlainFont] = [:]

    /// Terminals with the same font share its table.
    static func of(_ font: CTFont) -> PlainFont {
        if let known = fonts[font] { return known }
        if fonts.count >= 16 { fonts = [:] }
        let made = PlainFont(font)
        fonts[font] = made
        return made
    }

    private init(_ font: CTFont) {
        self.font = font
        isPlain = Self.isPlain(font)
        guard isPlain else { return }
        ascii = (0..<128).map { $0 < 0x21 || $0 == 0x7f ? .shaped : measure(Int32($0)) }
        ascii[0] = .glyph(Glyph(glyph: 0, y: 0, low: .infinity, high: -.infinity))
        ascii[0x20] = ascii[0]
    }

    /// nil: only CoreText knows how it looks.
    func glyph(_ code: Int32) -> Glyph? {
        let entry: Entry
        if code < 128 {
            entry = code >= 0 ? ascii[Int(code)] : .shaped
        } else if let known = others[code] {
            entry = known
        } else {
            entry = Self.standsAlone(code) ? measure(code) : .shaped
            if others.count >= 4096 { others = [:] }
            others[code] = entry
        }
        if case .glyph(let glyph) = entry { return glyph }
        return nil
    }

    /// Latin, Greek, Cyrillic, punctuation, arrows and symbols; not the scripts that join their letters.
    private static func standsAlone(_ code: Int32) -> Bool {
        switch code {
        case 0xad: return false
        case 0xa1...0x2ff, 0x370...0x482, 0x48a...0x52f, 0x1e00...0x1fff, 0x2010...0x2027, 0x2030...0x205e, 0x2070...0x20cf,
             0x2100...0x2bff: return true
        default: return false
        }
    }

    private func measure(_ code: Int32) -> Entry {
        guard let scalar = UnicodeScalar(UInt32(code)) else { return .shaped }
        let text = NSAttributedString(string: UnicodeUtil.textPresentationAdjusted(Character(scalar)), attributes: [.font: font])
        let runs = CTLineGetGlyphRuns(CTLineCreateWithAttributedString(text)) as? [CTRun] ?? []
        guard runs.count == 1, CTRunGetGlyphCount(runs[0]) == 1,
              let used = (CTRunGetAttributes(runs[0]) as NSDictionary)[NSAttributedString.Key.font.rawValue] else { return .shaped }
        // Of the fonts that stand in for a missing one CoreText takes another depending on what is next to it.
        guard CFEqual(used as CFTypeRef, font), !CTFontGetSymbolicTraits(font).contains(.traitColorGlyphs) else { return .shaped }
        var glyph: CGGlyph = 0
        var position = CGPoint.zero
        CTRunGetGlyphs(runs[0], CFRange(), &glyph)
        CTRunGetPositions(runs[0], CFRange(), &position)
        // Its own number 0 is the missing character's box, which is drawn, not left blank.
        guard glyph != 0 else { return .shaped }
        let box = CTFontGetBoundingRectsForGlyphs(font, .horizontal, &glyph, nil, 1)
        let empty = box.isNull || box.isEmpty
        return .glyph(Glyph(glyph: glyph, y: position.y, low: empty ? .infinity : box.minY, high: empty ? -.infinity : box.maxY))
    }

    /// Whether every two characters next to each other, and what fonts for programmers join, come out as by themselves.
    private static func isPlain(_ font: CTFont) -> Bool {
        let signs = (UInt16(0x21)...0x7e).map { $0 }
        var text: [UInt16] = []
        for (i, a) in signs.enumerated() {
            for b in signs[i...] { text += [a, b] }
            text.append(a)
        }
        text += "=== !== <=> --> <-- <!-- ==> ... ::: *** /** **/ ### +++ |> || <| 10:24 0xFF 3x4 a:b www ffi fi-fl Wh".utf16
        var single = [CGGlyph](repeating: 0, count: text.count)
        guard CTFontGetGlyphsForCharacters(font, text, &single, text.count) else { return false }
        let string = NSAttributedString(string: String(utf16CodeUnits: text, count: text.count), attributes: [.font: font])
        let runs = CTLineGetGlyphRuns(CTLineCreateWithAttributedString(string)) as? [CTRun] ?? []
        var shaped: [CGGlyph] = []
        for run in runs {
            let count = CTRunGetGlyphCount(run)
            var glyphs = [CGGlyph](repeating: 0, count: count)
            CTRunGetGlyphs(run, CFRange(), &glyphs)
            shaped += glyphs
        }
        return shaped == single
    }
}

/// How the cells of one attribute are painted.
struct CellPaint {
    let font: PlainFont
    let color: TTColor
    let cgColor: CGColor
    /// nil: the default background, which is the layer's.
    let background: CGColor?
}

extension TerminalView {
    private func cellPaint(_ attribute: Attribute) -> CellPaint? {
        if let known = rowPictures.paints[attribute] { return known }
        var paint: CellPaint?
        if !attribute.style.contains(.underline), !attribute.style.contains(.crossedOut),
           let attributes = getAttributes(attribute, withUrl: false), let font = attributes[.font] as? TTFont {
            let color = attributes[.foregroundColor] as? TTColor ?? effectiveNativeForegroundColor
            let background = attributes[.backgroundColor] as? TTColor
            paint = CellPaint(font: PlainFont.of(font as CTFont), color: color, cgColor: cachedCGColor(color),
                              background: background.flatMap { $0 == effectiveNativeBackgroundColor ? nil : cachedCGColor($0) })
        }
        if rowPictures.paints.count >= 4096 { rowPictures.paints = [:] }
        rowPictures.paints[attribute] = .some(paint)
        return paint
    }

    /// The row's picture from the tables; nil when a cell of it needs CoreText (`layOutShapedRow`). The two are the same.
    func layOutPlainRow(_ cells: [CharData], marks: RowPictures.Marks, cols: Int) -> RowPicture? {
        guard marks == RowPictures.Marks(), linkHighlightMode == .hover || linkHighlightMode == .hoverWithModifier,
              cells.count >= cols else { return nil }
        let picture = RowPicture()
        let cell = cellDimension!
        let baseline = ceil(CTFontGetDescent(fontSet.normal) + CTFontGetLeading(fontSet.normal))
        var low = CGFloat.infinity, high = -CGFloat.infinity
        var attribute: Attribute?
        var paint: CellPaint!
        var filled = -1
        var font: CTFont!, color: CGColor!
        var glyphs: [CGGlyph] = [], positions: [CGPoint] = []
        glyphs.reserveCapacity(cols)
        positions.reserveCapacity(cols)
        // Copies, which take only the room they need: pictures are kept.
        func endRun() {
            if !glyphs.isEmpty {
                picture.runs.append(.init(font: font, color: color, glyphs: Array(glyphs[...]), positions: Array(positions[...]), decoration: nil))
            }
            glyphs.removeAll(keepingCapacity: true)
            positions.removeAll(keepingCapacity: true)
        }

        for col in 0..<cols {
            let c = cells[col]
            guard c.width == 1 || c.width == 0 && c.code == 0 else { return nil }
            if c.attribute != attribute {
                attribute = c.attribute
                paint = cellPaint(c.attribute)
                guard paint != nil, paint.font.isPlain else { return nil }
            }
            if let background = paint.background {
                let x = CGFloat(col) * cell.width
                if col == filled, let last = picture.backgrounds.last, last.color === background {
                    picture.backgrounds[picture.backgrounds.count - 1] = .init(x: last.x, width: x + cell.width - last.x, color: background)
                } else {
                    picture.backgrounds.append(.init(x: x, width: cell.width, color: background))
                }
                filled = col + 1
            }
            if c.code == 0 || c.code == 0x20 { continue }
            if customBlockGlyphs, c.code >= 0x2500, c.code <= 0x259f || c.code >= 0xe0b0 {
                let code = UInt32(c.code)
                if code <= UInt32(BoxDrawingRenderer.upperBoundary) {
                    picture.addBoxDrawing(BoxDrawingRenderItem(column: col, columnWidth: 1, codePoint: code, foregroundColor: paint.color))
                    continue
                }
                if let rects = BlockElementMapping.rects(for: code) {
                    picture.blockElements.append(BlockElementRenderItem(column: col, columnWidth: 1, codePoint: code, rects: rects,
                                                                        foregroundColor: paint.color))
                    continue
                }
                if PowerlineRenderer.glyph(for: code) != nil {
                    picture.powerlineGlyphs.append(PowerlineRenderItem(column: col, columnWidth: 1, codePoint: code, foregroundColor: paint.color))
                    continue
                }
            }
            guard let glyph = paint.font.glyph(c.code) else { return nil }
            low = min(low, glyph.y + glyph.low)
            high = max(high, glyph.y + glyph.high)
            if color !== paint.cgColor || font !== paint.font.font {
                endRun()
                font = paint.font.font
                color = paint.cgColor
            }
            glyphs.append(glyph.glyph)
            positions.append(CGPoint(x: CGFloat(col) * cell.width, y: baseline + glyph.y))
        }
        endRun()

        let pixel = 1 / max(backingScaleFactor(), 1)
        // Aligned to whole pixels, also where the row starts between two.
        let aligned = picture.blockElements.isEmpty && picture.boxDrawings.isEmpty && picture.powerlineGlyphs.isEmpty ? 0 : pixel
        picture.above = max(aligned, baseline + high + 1.5 * pixel - cell.height)
        picture.below = max(aligned, -(baseline + low - 1.5 * pixel))
        return picture
    }
}
#endif
