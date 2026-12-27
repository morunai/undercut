//
//  RowLayers.swift
//  SwiftTerm (ccx)
//
//  Each screen row in a layer of its own. Text that scrolls is moved, not drawn again: only rows that look different from
//  every row on screen before are drawn. A terminal drawn as one picture is drawn in full with each step of the wheel, by
//  the GPU at that size, which keeps about 100 MB for it.
//
#if os(macOS)
import AppKit

final class RowLayers: NSObject, CALayerDelegate {
    /// The ink of `picture`, with what reaches into the rows above and below.
    final class Row: CALayer {
        fileprivate var picture: RowPicture?
        fileprivate weak var view: TerminalView?

        override func draw(in context: CGContext) {
            guard let picture, let view else { return }
            // Underlines are drawn with AppKit.
            let outer = NSGraphicsContext.current
            NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
            view.drawPicture(picture, at: .zero, in: context)
            NSGraphicsContext.current = outer
        }

        /// Nothing slides or fades.
        override func action(forKey event: String) -> (any CAAction)? { NSNull() }
    }

    /// The rows are what is seen; otherwise the view draws the terminal itself.
    private(set) var isShown = false
    /// Rows drawn (tests).
    private(set) var drawn = 0
    let host = CALayer()
    /// The ground under the last row, over what reaches into it.
    private let foot = CALayer()
    /// By screen row; nil: nothing to see there.
    private(set) var rows: [Row?] = []
    /// Hidden ones, to be used again.
    private var spare: [Row] = []

    override init() {
        super.init()
        host.anchorPoint = .zero
        // Under the caret and the views in the terminal.
        host.zPosition = -1
        host.delegate = self
        foot.anchorPoint = .zero
        foot.delegate = self
        host.addSublayer(foot)
    }

    func action(for layer: CALayer, forKey event: String) -> (any CAAction)? { NSNull() }

    /// Shows `pictures` from the top of `view`.
    func show(_ pictures: [RowPicture], in view: TerminalView) {
        guard let root = view.layer else { return }
        if host.superlayer !== root { root.insertSublayer(host, at: 0) }
        if !isShown {
            isShown = true
            host.isHidden = false
        }
        let cell = view.cellDimension.height, scale = view.backingScaleFactor()
        let top = view.frame.height
        let origin = view.pixelOffset()
        if host.position != origin { host.position = origin }
        view.caretView?.offset = origin

        var before: [ObjectIdentifier: [Row]] = [:]
        var next = [Row?](repeating: nil, count: pictures.count)
        for (i, row) in rows.enumerated() {
            guard let row, let picture = row.picture else { continue }
            guard row.contentsScale == scale, row.bounds.width == view.frame.width else {
                spare.append(row)
                continue
            }
            // Most rows stay where they are.
            if i < pictures.count, pictures[i] === picture {
                next[i] = row
            } else {
                before[ObjectIdentifier(picture), default: []].append(row)
            }
        }
        var new: [Int] = []
        for (i, picture) in pictures.enumerated() where next[i] == nil && !picture.isBlank {
            if let moved = before[ObjectIdentifier(picture)]?.popLast() { next[i] = moved } else { new.append(i) }
        }
        for left in before.values { spare += left }
        for i in new {
            let row = spare.popLast() ?? makeRow(for: view)
            let picture = pictures[i]
            row.picture = picture
            if row.contentsScale != scale { row.contentsScale = scale }
            // In steps, so that a layer taken over seldom needs another size.
            let below = Self.margin(picture.below), above = Self.margin(picture.above)
            let bounds = CGRect(x: 0, y: -below, width: view.frame.width, height: cell + below + above)
            if row.bounds != bounds { row.bounds = bounds }
            if row.isHidden { row.isHidden = false }
            row.setNeedsDisplay()
            drawn += 1
            next[i] = row
        }
        for (i, row) in next.enumerated() {
            guard let row else { continue }
            let position = CGPoint(x: 0, y: top - CGFloat(i + 1) * cell + row.bounds.minY)
            if row.position != position { row.position = position }
        }
        let ground = CGRect(x: 0, y: 0, width: view.frame.width, height: top.truncatingRemainder(dividingBy: cell))
        if foot.bounds != ground { foot.bounds = ground }
        let color = view.effectiveNativeBackgroundColor.cgColor
        if foot.backgroundColor != color { foot.backgroundColor = color }
        for row in spare where !row.isHidden { row.isHidden = true }
        let shown = next.compactMap { $0 }
        // Never more than a screen of them.
        if shown.count + spare.count > pictures.count { spare.removeLast(shown.count + spare.count - pictures.count) }
        // From the top: a row's background covers what reaches into it from above, as when they are drawn one after the
        // other. (Not by zPosition, which `CALayer.render` does not look at.)
        let order: [CALayer] = spare + shown + [foot]
        if !(host.sublayers ?? []).elementsEqual(order, by: ===) { host.sublayers = order }
        rows = next
    }

    /// Draws what waits for it now.
    func displayIfNeeded() {
        for row in rows { row?.displayIfNeeded() }
    }

    /// The view draws again, or nothing is to be seen of it: no memory is kept for rows.
    func remove() {
        guard isShown || !rows.isEmpty else { return }
        isShown = false
        host.isHidden = true
        host.sublayers = [foot]
        rows = []
        spare = []
    }

    private static func margin(_ ink: CGFloat) -> CGFloat { (max(ink, 0) / 4).rounded(.up) * 4 }

    private func makeRow(for view: TerminalView) -> Row {
        let row = Row()
        row.view = view
        row.anchorPoint = .zero
        row.isOpaque = false
        row.contentsFormat = .RGBA8Uint
        return row
    }
}

extension RowPicture {
    var isBlank: Bool {
        runs.isEmpty && backgrounds.isEmpty && boxDrawings.isEmpty && blockElements.isEmpty && powerlineGlyphs.isEmpty
    }
}

extension TerminalView {
    /// Shows the terminal as it is now in row layers. false: something in it has no picture (`rowPicture`) or it is not in
    /// a window, and the view draws it.
    @discardableResult
    func showRowLayers() -> Bool {
        guard let pictures = visibleRowPictures() else {
            if rowLayers.isShown {
                rowLayers.remove()
                needsDisplay = true
                // With the rows gone: not a frame later.
                displayIfNeeded()
            }
            return false
        }
        let was = rowLayers.isShown
        rowLayers.show(pictures, in: self)
        if !was {
            // What the view drew itself; it keeps no picture of its own meanwhile.
            layer?.contents = nil
            needsDisplay = true
        }
        return true
    }

    /// From the view's corner to the next whole pixel. The view may start between two (its padding), what it draws does
    /// not: AppKit sees to that for a view's own drawing, but not for layers in it.
    func pixelOffset() -> CGPoint {
        guard window != nil else { return .zero }
        let scale = backingScaleFactor(), corner = convert(CGPoint(x: 0, y: frame.height), to: nil)
        return CGPoint(x: (corner.x * scale).rounded() / scale - corner.x, y: (corner.y * scale).rounded() / scale - corner.y)
    }

    private func visibleRowPictures() -> [RowPicture]? {
        guard drawsRowsInLayers, window != nil, metalView == nil else { return nil }
        prepareRowPictures()
        let buffer = terminal.displayBuffer
        // Scrolled back, a height that is no whole number of rows shows the start of one more.
        let last = CGFloat(terminal.rows) * cellDimension.height < frame.height ? terminal.rows : terminal.rows - 1
        var pictures: [RowPicture] = []
        pictures.reserveCapacity(last + 1)
        for row in 0...max(last, 0) {
            guard buffer.yDisp + row < buffer.lines.count else { break }
            guard let picture = rowPicture(buffer.yDisp + row, in: buffer) else { return nil }
            pictures.append(picture)
        }
        for (row, picture) in pictures.enumerated() { rowPictures.shown[row] = picture }
        rowPictures.imageLines = [:]
        return pictures
    }

    override open var wantsUpdateLayer: Bool { rowLayers.isShown }

    /// Asked for with `needsDisplay`: another size, font, colour or selection.
    override open func updateLayer() {
        layer?.contents = nil
        if let pictures = visibleRowPictures() {
            rowLayers.show(pictures, in: self)
            rowLayers.displayIfNeeded()
        } else {
            // Not in the middle of drawing. Until then the rows stay as they were.
            DispatchQueue.main.async { [weak self] in self?.showRowLayers() }
        }
    }
}
#endif
