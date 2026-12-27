//
//  RowPictures.swift
//  SwiftTerm (ccx)
//
//  What each row of the CoreGraphics renderer looks like, kept between draws. A row that shows the same cells in the
//  same colours is laid out once, and only rows that look different from what the view shows are drawn again.
//
#if os(macOS)
import AppKit
import CoreText

/// One row, laid out: backgrounds, custom glyphs and positioned font glyphs, from the row's bottom left corner.
final class RowPicture {
    struct Background {
        let x: CGFloat
        let width: CGFloat
        let color: CGColor
    }

    struct Run {
        let font: CTFont
        let color: CGColor
        var glyphs: [CGGlyph]
        var positions: [CGPoint]
        /// Underline and strikethrough attributes, with the positions of the cells they span.
        let decoration: (attributes: [NSAttributedString.Key: Any], positions: [CGPoint])?
    }

    var backgrounds: [Background] = []
    var runs: [Run] = []
    var blockElements: [BlockElementRenderItem] = []
    var boxDrawings: [BoxDrawingRenderItem] = []
    var powerlineGlyphs: [PowerlineRenderItem] = []
    /// How far the ink may reach into the rows above and below (tall marks, stacked diacritics, curly underlines).
    var above: CGFloat = 0
    var below: CGFloat = 0

    /// A horizontal rule is one line, not one per cell.
    func addBoxDrawing(_ item: BoxDrawingRenderItem) {
        if let last = boxDrawings.last, last.codePoint == item.codePoint, (0x2500...0x2501).contains(item.codePoint),
           last.column + last.columnWidth == item.column, last.foregroundColor == item.foregroundColor {
            boxDrawings[boxDrawings.count - 1] = BoxDrawingRenderItem(
                column: last.column, columnWidth: last.columnWidth + item.columnWidth, codePoint: last.codePoint,
                foregroundColor: last.foregroundColor)
        } else {
            boxDrawings.append(item)
        }
    }
}

/// Pictures by content, bounded, and the one each screen row last showed. Main thread only.
final class RowPictures {
    /// What every picture depends on besides its cells; another value drops them all.
    struct Style: Equatable {
        var generation: Int
        var cols: Int
        var cell: CGSize
        var scale: CGFloat
        var foreground: NSColor
        var background: NSColor
        var selectedForeground: NSColor
        var selectedBackground: NSColor
        var customGlyphs: Bool
        var brightColors: Bool
        var underlinesLinks: Bool
        var bidi: BidiHostPolicy
    }

    /// The cells of a row and what is laid over them.
    struct Key: Hashable {
        let cells: [CharData]
        let marks: Marks
        private let codes: Int

        init(cells: [CharData], marks: Marks) {
            self.cells = cells
            self.marks = marks
            var h: UInt64 = 0xcbf2_9ce4_8422_2325
            for c in cells {
                h = (h ^ UInt64(UInt32(bitPattern: c.code)) ^ UInt64(c.attribute.style.rawValue) << 32) &* 0x100_0000_01b3
            }
            codes = Int(truncatingIfNeeded: h ^ (h >> 32))
        }

        func hash(into hasher: inout Hasher) { hasher.combine(codes) }

        static func == (a: Key, b: Key) -> Bool {
            guard a.codes == b.codes, a.marks == b.marks, a.cells.count == b.cells.count else { return false }
            if a.cells.isEmpty { return true }
            return a.cells.withUnsafeBufferPointer { p in
                b.cells.withUnsafeBufferPointer { q in
                    // Same bytes, same cells; unused bytes of a colour may differ between equal ones.
                    if memcmp(p.baseAddress!, q.baseAddress!, p.count * MemoryLayout<CharData>.stride) == 0 { return true }
                    for i in 0..<p.count where p[i].code != q[i].code || p[i].width != q[i].width
                        || p[i].payload.code != q[i].payload.code || p[i].attribute != q[i].attribute { return false }
                    return true
                }
            }
        }
    }

    struct Marks: Equatable {
        var selection: Range<Int>?
        var link: Range<Int>?
        var blinkHidden = false
    }

    /// The last answer for a screen row: as long as the line did not change, its cells are not looked at again.
    private struct Slot {
        /// Held, so that no other line can take its address.
        let line: BufferLine
        let generation: UInt64
        let marks: Marks
        let blinks: Bool
        let picture: RowPicture?
    }

    private var style: Style?
    private var slots: [Slot?] = []
    /// Two halves of a cache: the older one goes when the newer one is full, what is still in use moves over.
    private var recent: [Key: RowPicture] = [:]
    private var older: [Key: RowPicture] = [:]
    private var limit = 128
    /// What the view was last asked to show in each screen row; nil: not known, or drawn without a picture.
    var shown: [RowPicture?] = []
    /// Lines with images when they were last drawn.
    var imageLines: [ObjectIdentifier: UInt64] = [:]
    /// Pictures laid out so far (tests, diagnostics).
    private(set) var built = 0
    /// How attributes are painted in this style; .some(nil): not without CoreText.
    var paints: [Attribute: CellPaint?] = [:]

    /// Fit `style` and `rows`. Another style: nothing on screen counts as known.
    func prepare(_ new: Style, rows: Int) {
        if style != new {
            clear()
            style = new
        }
        // One row more: a height that is no whole number of rows shows the start of the next.
        if slots.count != rows + 1 {
            slots = Array(repeating: nil, count: rows + 1)
            shown = Array(repeating: nil, count: rows + 1)
            limit = max(128, rows * 2)
        }
    }

    func clear() {
        style = nil
        slots = slots.map { _ in nil }
        shown = shown.map { _ in nil }
        recent = [:]
        older = [:]
        paints = [:]
    }

    /// The picture of `line` in screen row `row`; `build` lays it out if no row showed the same before. nil: it is not
    /// `plain` and is drawn cell by cell. `alone`: no other line has a say in how this one looks.
    func picture(row: Int, line: BufferLine, marks: Marks, blinkHidden: Bool, alone: Bool,
                 plain: () -> Bool, build: ([CharData], Marks) -> RowPicture) -> RowPicture? {
        if alone, let slot = slots[row], slot.line === line, slot.generation == line.generation {
            var now = marks
            now.blinkHidden = slot.blinks && blinkHidden
            if slot.marks == now { return slot.picture }
        }
        var marks = marks
        let cells = line.getData()
        let blinks = cells.contains { $0.attribute.style.contains(.blink) }
        marks.blinkHidden = blinks && blinkHidden
        var picture: RowPicture?
        if plain() {
            let key = Key(cells: cells, marks: marks)
            if let hit = recent[key] {
                picture = hit
            } else {
                let made: RowPicture
                if let old = older[key] {
                    made = old
                } else {
                    made = build(cells, marks)
                    built += 1
                }
                if recent.count >= limit {
                    older = recent
                    recent.removeAll(keepingCapacity: true)
                }
                recent[key] = made
                picture = made
            }
        }
        slots[row] = Slot(line: line, generation: line.generation, marks: marks, blinks: blinks, picture: picture)
        return picture
    }

    /// The lowest and highest ink of a glyph, from its baseline. Asking the font costs more than laying out the text.
    private var ink: [CTFont: [CGGlyph: (low: CGFloat, high: CGFloat)]] = [:]

    /// Moves `top` and `bottom` out to where the glyphs reach.
    func extendInk(of glyphs: [CGGlyph], at positions: [CGPoint], font: CTFont, top: inout CGFloat, bottom: inout CGFloat, blur: CGFloat) {
        // Fallback fonts and sizes come and go; there are few at a time.
        if ink.count > 32 { ink = [:] }
        var known = ink.removeValue(forKey: font) ?? [:]
        if known.count > 8192 { known = [:] }
        for (glyph, position) in zip(glyphs, positions) {
            let extent: (low: CGFloat, high: CGFloat)
            if let hit = known[glyph] {
                extent = hit
            } else {
                var one = glyph
                let box = CTFontGetBoundingRectsForGlyphs(font, .horizontal, &one, nil, 1)
                extent = box.isNull || box.isEmpty ? (.infinity, -.infinity) : (box.minY, box.maxY)
                known[glyph] = extent
            }
            top = max(top, position.y + extent.high + blur)
            bottom = min(bottom, position.y + extent.low - blur)
        }
        ink[font] = known
    }
}

extension TerminalView {
    /// Call before asking for pictures.
    func prepareRowPictures() {
        rowPictures.prepare(RowPictures.Style(generation: renderGeneration, cols: terminal.displayBuffer.cols,
                                              cell: cellDimension, scale: backingScaleFactor(),
                                              foreground: effectiveNativeForegroundColor,
                                              background: effectiveNativeBackgroundColor,
                                              selectedForeground: selectedTextForegroundColor,
                                              selectedBackground: selectedTextBackgroundColor,
                                              customGlyphs: customBlockGlyphs, brightColors: useBrightColors,
                                              underlinesLinks: linkHighlightMode == .always
                                                  || linkHighlightMode == .alwaysWithModifier && commandActive,
                                              bidi: bidiHostPolicy),
                            rows: terminal.rows)
    }

    /// The picture of a line of `buffer` (an index into its lines), or nil when it is drawn cell by cell: images,
    /// double-size lines, right-to-left text (which its whole paragraph shapes).
    func rowPicture(_ row: Int, in buffer: Buffer) -> RowPicture? {
        let line = buffer.lines[row]
        guard line.renderMode == .single, line.images?.isEmpty ?? true else { return nil }
        let wrapped = line.isWrapped || row + 1 < buffer.lines.count && buffer.lines[row + 1].isWrapped
        var marks = RowPictures.Marks(selection: selectedColumnsRange(row: row, cols: buffer.cols))
        if linkHighlightMode == .hover || linkHighlightMode == .hoverWithModifier && commandActive {
            marks.link = linkHighlightRange?.first { $0.row == row }?.range
        }
        return rowPictures.picture(row: row - buffer.yDisp, line: line, marks: marks, blinkHidden: !textBlinkVisible,
                                   alone: !wrapped, plain: {
            isPlain(row, line: line, wrapped: wrapped, in: buffer)
        }, build: { cells, marks in
            layOutPlainRow(cells, marks: marks, cols: buffer.cols) ?? layOutShapedRow(row, line: line, in: buffer)
        })
    }

    private func isPlain(_ row: Int, line: BufferLine, wrapped: Bool, in buffer: Buffer) -> Bool {
        for col in 0..<line.count where line[col].code >= 0x0590 {
            let cell = line[col]
            if cell.isSimpleRune {
                if TerminalBidi.isRTLTrigger(UInt32(cell.code)) || UInt32(cell.code) == KittyPlaceholder.baseScalar { return false }
            } else if terminal.getCharacter(for: cell).unicodeScalars.contains(where: {
                TerminalBidi.isRTLTrigger($0.value) || $0.value == KittyPlaceholder.baseScalar
            }) {
                return false
            }
        }
        if !wrapped, line.bidiState.fallbackDirection == .leftToRight { return true }
        return TerminalBidi.layout(row: row, buffer: buffer, cols: buffer.cols, terminal: terminal,
                                   font: fontSet.normal, hostPolicy: bidiHostPolicy) == nil
    }

    /// Positions every glyph of a row, as `drawTerminalContents` does for the rows without a picture.
    func layOutShapedRow(_ row: Int, line: BufferLine, in buffer: Buffer) -> RowPicture {
        let picture = RowPicture()
        let info = buildAttributedString(row: row, line: line, cols: buffer.cols)
        picture.blockElements = info.blockElements
        for item in info.boxDrawings { picture.addBoxDrawing(item) }
        picture.powerlineGlyphs = info.powerlineGlyphs
        let cell = cellDimension!
        let baseline = ceil(CTFontGetDescent(fontSet.normal) + CTFontGetLeading(fontSet.normal))
        // Antialiasing and font smoothing darken the pixel next to an outline.
        let blur = 1.5 / max(backingScaleFactor(), 1)
        var top = cell.height, bottom: CGFloat = 0
        if !picture.powerlineGlyphs.isEmpty || !picture.blockElements.isEmpty || !picture.boxDrawings.isEmpty {
            // Aligned to whole pixels, also where the row starts between two.
            top += 1 / max(backingScaleFactor(), 1)
            bottom -= 1 / max(backingScaleFactor(), 1)
        }

        for segment in prepareSegments(info.segments) {
            var processed = 0
            let width = segment.segment.columnWidth, first = segment.segment.column
            for prepared in segment.runs {
                let count = CTRunGetGlyphCount(prepared.run)
                guard count > 0 else { continue }
                var glyphs = [CGGlyph](repeating: 0, count: count)
                CTRunGetGlyphs(prepared.run, CFRange(), &glyphs)
                var natural = [CGPoint](repeating: .zero, count: count)
                CTRunGetPositions(prepared.run, CFRange(), &natural)

                var positions = [CGPoint](repeating: .zero, count: count)
                let start: Int, end: Int
                if segment.segment.utf16IsCellIdentity {
                    start = first + processed * width
                    end = start + count * width
                    for i in 0..<count {
                        positions[i] = CGPoint(x: CGFloat(start + i * width) * cell.width, y: baseline + natural[i].y)
                    }
                } else {
                    var indices = [CFIndex](repeating: 0, count: count)
                    CTRunGetStringIndices(prepared.run, CFRange(), &indices)
                    var low = Int.max, high = Int.min
                    var anchor = -1
                    var anchorX: CGFloat = 0
                    for i in 0..<count {
                        let ordinal = segment.segment.cellOrdinal(forUTF16: indices[i])
                        low = min(low, ordinal)
                        high = max(high, ordinal)
                        // Glyphs of one cell (a base and its marks) keep their distance from the first of them.
                        if ordinal != anchor {
                            anchor = ordinal
                            anchorX = natural[i].x
                        }
                        positions[i] = CGPoint(x: CGFloat(first + ordinal * width) * cell.width + natural[i].x - anchorX,
                                               y: baseline + natural[i].y)
                    }
                    start = first + low * width
                    end = first + (high + 1) * width
                }
                processed += count

                // The default background is the layer's.
                if let background = prepared.backgroundColor, background != effectiveNativeBackgroundColor, end > start {
                    picture.backgrounds.append(.init(x: CGFloat(start) * cell.width, width: CGFloat(end - start) * cell.width,
                                                     color: cachedCGColor(background)))
                }

                let font = (prepared.font ?? fontSet.normal) as CTFont
                let color = cachedCGColor(prepared.foregroundColor ?? effectiveNativeForegroundColor)
                var decoration: (attributes: [NSAttributedString.Key: Any], positions: [CGPoint])?
                if prepared.hasDecorations {
                    let attributes = prepared.attributes as? [NSAttributedString.Key: Any] ?? [:]
                    decoration = (attributes, positions)
                    if attributes[.underlineStyle] != nil {
                        // The lowest line: the second of a double one, or a wave's trough.
                        let thickness = max(fontSet.underlineThickness(), 1)
                        bottom = min(bottom, baseline + fontSet.underlinePosition() - 2 * thickness - 1 - blur)
                    }
                }

                // Wide glyphs are centred in their cells, and made smaller when they do not fit.
                var scales: [CGFloat]?
                if width >= 2 {
                    for i in 0..<count {
                        let fit = glyphSlotFit(font: font, glyph: glyphs[i], columnWidth: width)
                        positions[i].x += fit.dx
                        positions[i].y += fit.dy
                        if fit.scale != 1 {
                            if scales == nil { scales = Array(repeating: 1, count: count) }
                            scales![i] = fit.scale
                        }
                    }
                }

                rowPictures.extendInk(of: glyphs, at: positions, font: font, top: &top, bottom: &bottom, blur: blur)

                if let scales {
                    for i in 0..<count {
                        let size = CTFontGetSize(font) * scales[i]
                        let fitted = scales[i] == 1 ? font : CTFontCreateCopyWithAttributes(font, size, nil, nil)
                        picture.runs.append(.init(font: fitted, color: color, glyphs: [glyphs[i]], positions: [positions[i]],
                                                  decoration: i == count - 1 ? decoration : nil))
                    }
                    continue
                }
                // Blank cells need no drawing.
                var space: CGGlyph = 0
                var blank: UniChar = 0x20
                if CTFontGetGlyphsForCharacters(font, &blank, &space, 1), glyphs.contains(space) {
                    let kept = glyphs.indices.filter { glyphs[$0] != space }
                    positions = kept.map { positions[$0] }
                    glyphs = kept.map { glyphs[$0] }
                }
                if glyphs.isEmpty, decoration == nil { continue }
                // Emoji are images, aligned to pixels once per call: they stay as they are.
                if decoration == nil, let last = picture.runs.last, last.decoration == nil, last.color === color, last.font === font,
                   !CTFontGetSymbolicTraits(font).contains(.traitColorGlyphs) {
                    picture.runs[picture.runs.count - 1].glyphs += glyphs
                    picture.runs[picture.runs.count - 1].positions += positions
                } else {
                    picture.runs.append(.init(font: font, color: color, glyphs: glyphs, positions: positions, decoration: decoration))
                }
            }
        }
        picture.above = top - cell.height
        picture.below = -bottom
        return picture
    }

    func drawPicture(_ picture: RowPicture, at origin: CGPoint, in context: CGContext) {
        if !picture.backgrounds.isEmpty {
            context.saveGState()
            context.setShouldAntialias(false)
            for b in picture.backgrounds {
                context.setFillColor(b.color)
                context.fill(CGRect(x: origin.x + b.x, y: origin.y, width: b.width, height: cellDimension.height))
            }
            context.restoreGState()
        }
        drawBoxDrawings(picture.boxDrawings, lineOrigin: origin, in: context)
        drawBlockElements(picture.blockElements, lineOrigin: origin, in: context)
        drawPowerlineGlyphs(picture.powerlineGlyphs, lineOrigin: origin, renderMode: .single, in: context)
        // Box drawing leaves it off, and it is no part of the saved graphics state.
        context.setAllowsAntialiasing(true)
        guard !picture.runs.isEmpty else { return }
        func at(_ p: CGPoint) -> CGPoint { CGPoint(x: origin.x + p.x, y: origin.y + p.y) }
        context.setShouldAntialias(true)
        context.setShouldSmoothFonts(fontSmoothing)
        context.setAllowsFontSmoothing(fontSmoothing)
        for run in picture.runs {
            context.setFillColor(run.color)
            CTFontDrawGlyphs(run.font, run.glyphs, run.positions.map { at($0) }, run.glyphs.count, context)
            if let decoration = run.decoration {
                drawRunAttributes(decoration.attributes, glyphPositions: decoration.positions.map { at($0) }, in: context)
            }
        }
    }

    // MARK: What to draw again

    /// Shows the terminal as it is now, without waiting for the next update (it just came into view).
    public func showNow() {
        updateDisplay()
        if !showRowLayers() { needsDisplay = true }
    }

    /// Asks AppKit to draw the rows that look different from what the view shows. `reported` are the screen rows the
    /// terminal touched: the only ones considered of those without a picture.
    func invalidateChangedRows(_ reported: ClosedRange<Int>?) {
        guard window != nil else {
            // Drawn in full once it is in a window again.
            rowPictures.clear()
            setNeedsDisplay(bounds)
            return
        }
        if showRowLayers() { return }
        prepareRowPictures()
        let buffer = terminal.displayBuffer
        let height = cellDimension.height
        let scrolledBack = buffer.yDisp != buffer.yBase
        var images: [ObjectIdentifier: UInt64] = [:]
        var changed: [CGRect] = []
        for row in 0..<terminal.rows {
            let index = buffer.yDisp + row
            var picture: RowPicture?
            if index < buffer.lines.count {
                let line = buffer.lines[index]
                if !(line.images?.isEmpty ?? true) { images[ObjectIdentifier(line)] = line.generation &+ UInt64(row) << 48 }
                picture = rowPicture(index, in: buffer)
            }
            let old = rowPictures.shown[row]
            if let picture {
                if picture === old { continue }
            } else if old == nil, !scrolledBack, reported?.contains(row) != true {
                continue
            }
            let above = max(old?.above ?? height, picture?.above ?? height)
            let below = max(old?.below ?? height, picture?.below ?? height)
            changed.append(CGRect(x: 0, y: frame.height - CGFloat(row + 1) * height - below, width: frame.width,
                                  height: height + above + below))
            rowPictures.shown[row] = picture
        }
        // An image reaches over rows of its own height.
        if images != rowPictures.imageLines {
            rowPictures.imageLines = images
            changed = [bounds]
        }
        invalidate(changed)
    }

    /// AppKit draws one rectangle around everything invalid: a status line at the top and an input line at the bottom
    /// would draw every row between them. Bands far enough apart are drawn on their own, one after the other.
    private func invalidate(_ rects: [CGRect]) {
        var bands: [CGRect] = []
        for rect in rects {
            if let last = bands.last, last.minY - rect.maxY < Self.bandGap * cellDimension.height {
                bands[bands.count - 1] = last.union(rect)
            } else {
                bands.append(rect)
            }
        }
        while bands.count > Self.maxBands {
            let i = (1..<bands.count).min { bands[$0 - 1].minY - bands[$0].maxY < bands[$1 - 1].minY - bands[$1].maxY }!
            bands[i - 1] = bands[i - 1].union(bands.remove(at: i))
        }
        // The last one waits for the next display as usual; so do all when something is already waiting (one draw).
        if layer?.needsDisplay() == false {
            while bands.count > 1 {
                setNeedsDisplay(bands.removeFirst())
                layer?.displayIfNeeded()
            }
        }
        for band in bands { setNeedsDisplay(band) }
    }

    /// Rows between two bands that are worth a draw of their own, and the most draws for one update.
    private static let bandGap: CGFloat = 4
    private static let maxBands = 3

    /// Whether a row's ink reaches into `dirtyRect`. All rows whose does are drawn, from the top, as in a full redraw.
    func rowNeedsDrawing(_ row: Int, picture: RowPicture?, origin: CGPoint, dirtyRect: CGRect, in buffer: Buffer) -> Bool {
        let screenRow = row - buffer.yDisp
        // Newer than what the last update compared: the next one draws it again.
        if rowPictures.shown[screenRow] !== picture { rowPictures.shown[screenRow] = nil }
        guard buffer.lines[row].images?.isEmpty ?? true else { return true }
        let height = cellDimension.height
        return origin.y - (picture?.below ?? height) < dirtyRect.maxY
            && origin.y + height + (picture?.above ?? height) > dirtyRect.minY
    }
}
#endif
