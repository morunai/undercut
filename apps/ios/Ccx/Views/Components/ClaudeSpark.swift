import SwiftUI
import UIKit

/// Claude at work: the terracotta mark that turns like the terminal's. The same one everywhere a turn runs. Core Animation
/// steps through the drawn glyphs, so a list full of them costs the app nothing.
struct ClaudeSpark: View {
    @ScaledMetric private var size: CGFloat

    init(size: CGFloat = 14, relativeTo style: Font.TextStyle = .footnote) {
        _size = ScaledMetric(wrappedValue: size, relativeTo: style)
    }

    var body: some View {
        SparkLayer(size: size).frame(width: size, height: size).accessibilityHidden(true)
    }
}

private struct SparkLayer: UIViewRepresentable {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let size: CGFloat

    func makeUIView(context: Context) -> SparkUIView { SparkUIView() }
    func updateUIView(_ view: SparkUIView, context: Context) { view.show(size: size, turns: !reduceMotion) }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: SparkUIView, context: Context) -> CGSize? { CGSize(width: size, height: size) }
}

final class SparkUIView: UIView {
    private static let glyphs = ["·", "✢", "✳", "✶", "✻", "✽"]
    /// Grows, rests while open, closes again.
    private static let order = [0, 1, 2, 3, 4, 5, 5, 4, 3, 2, 1]
    private static var drawn: [CGFloat: [CGImage]] = [:]
    private var shown: (size: CGFloat, turns: Bool)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        layer.contentsGravity = .resizeAspect
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// Off screen, and in the background, the system drops animations.
    override func didMoveToWindow() {
        super.didMoveToWindow()
        NotificationCenter.default.removeObserver(self)
        guard window != nil else { return }
        NotificationCenter.default.addObserver(self, selector: #selector(turn), name: UIApplication.willEnterForegroundNotification, object: nil)
        turn()
    }

    func show(size: CGFloat, turns: Bool) {
        guard shown?.size != size || shown?.turns != turns else { return }
        shown = (size, turns)
        turn()
    }

    @objc private func turn() {
        guard let shown else { return }
        let images = Self.images(shown.size)
        layer.contents = images[4]
        layer.removeAnimation(forKey: "turn")
        guard shown.turns, window != nil else { return }
        let a = CAKeyframeAnimation(keyPath: "contents")
        a.values = Self.order.map { images[$0] }
        a.calculationMode = .discrete
        a.duration = 1.3
        a.repeatCount = .infinity
        layer.add(a, forKey: "turn")
    }

    private static func images(_ size: CGFloat) -> [CGImage] {
        if let known = drawn[size] { return known }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 3
        let box = CGSize(width: size, height: size)
        let made = glyphs.compactMap { glyph in
            UIGraphicsImageRenderer(size: box, format: format).image { _ in
                let text = NSAttributedString(string: glyph.asTextGlyph, attributes: [
                    .font: UIFont.systemFont(ofSize: size * 1.05, weight: .bold), .foregroundColor: UIColor(Color.ccxChatWorking),
                ])
                // By its ink, not its line: the glyphs sit at different heights.
                let ink = text.boundingRect(with: CGSize(width: 200, height: 200), options: [.usesDeviceMetrics], context: nil)
                let line = text.size()
                let font = UIFont.systemFont(ofSize: size * 1.05, weight: .bold)
                let y = box.height / 2 - font.ascender + ink.midY
                text.draw(at: CGPoint(x: (box.width - line.width) / 2, y: y))
            }.cgImage
        }
        drawn[size] = made
        return made
    }
}
