import SwiftTerm
import SwiftUI
import UIKit

/// The keys a phone keyboard lacks, in a row on top of it. Paste and hide-the-keyboard stay in place, the rest scrolls.
final class TerminalKeyBar: UIInputView, UIInputViewAudioFeedback {
    enum Key: String, CaseIterable {
        // The four arrows are in sight without scrolling, also on the narrowest iPhone.
        case escape, left, up, down, right, control, tab, shiftTab, slash, pipe, tilde

        /// What it types. Control itself changes the next key instead; of these keys only the arrows and the slash have a
        /// control version.
        func bytes(applicationCursor: Bool, control: Bool = false) -> [UInt8] {
            func arrow(_ letter: Character) -> [UInt8] {
                control ? Array("\u{1b}[1;5\(letter)".utf8) : [0x1b, applicationCursor ? 0x4f : 0x5b, letter.asciiValue!]
            }
            return switch self {
            case .escape: [0x1b]
            case .control: []
            case .tab: [0x09]
            case .shiftTab: [0x1b, 0x5b, 0x5a]
            case .up: arrow("A")
            case .down: arrow("B")
            case .right: arrow("C")
            case .left: arrow("D")
            case .slash: control ? [0x1f] : Array("/".utf8)
            case .pipe: Array("|".utf8)
            case .tilde: Array("~".utf8)
            }
        }

        fileprivate var title: String? {
            switch self {
            case .escape: "esc"
            case .control: "ctrl"
            case .tab: "tab"
            case .shiftTab: "⇧ tab"
            case .slash: "/"
            case .pipe: "|"
            case .tilde: "~"
            case .up, .down, .left, .right: nil
            }
        }

        fileprivate var symbol: String? {
            switch self {
            case .up: "arrow.up"
            case .down: "arrow.down"
            case .left: "arrow.left"
            case .right: "arrow.right"
            default: nil
            }
        }

        fileprivate var label: String {
            switch self {
            case .escape: "Escape"
            case .control: "Control"
            case .tab: "Tab"
            case .shiftTab: "Shift Tab"
            case .up: "Up"
            case .down: "Down"
            case .left: "Left"
            case .right: "Right"
            case .slash: "Slash"
            case .pipe: "Pipe"
            case .tilde: "Tilde"
            }
        }

        /// Held down, it goes on typing.
        fileprivate var repeats: Bool { symbol != nil }
    }

    private static let barHeight: CGFloat = 54

    private weak var terminal: TerminalView?
    private var control: UIButton?
    private var repeating: Task<Void, Never>?
    /// The held key has typed on its own.
    private var repeated = false

    var enableInputClicksWhenVisible: Bool { true }

    init(terminal: TerminalView) {
        self.terminal = terminal
        super.init(frame: CGRect(x: 0, y: 0, width: terminal.bounds.width, height: Self.barHeight), inputViewStyle: .keyboard)
        autoresizingMask = .flexibleWidth
        backgroundColor = UIColor(Color.ccxSurfaceBase)
        accessibilityIdentifier = "terminal.keys"

        let keys = UIStackView(arrangedSubviews: Key.allCases.map(button))
        let fixed = UIStackView(arrangedSubviews: [
            button(symbol: "doc.on.clipboard", label: "Paste", identifier: "terminal.key.paste") { [weak self] in self?.terminal?.paste(nil) },
            button(symbol: "keyboard.chevron.compact.down", label: "Hide Keyboard", identifier: "terminal.key.hide") { [weak self] in
                _ = self?.terminal?.resignFirstResponder()
            },
        ])
        let scroll = KeyRow()
        scroll.showsHorizontalScrollIndicator = false
        scroll.addSubview(keys)
        for row in [keys, fixed] {
            row.spacing = CCXSpace.s6
            row.alignment = .center
        }
        for view in [scroll, fixed] {
            view.translatesAutoresizingMaskIntoConstraints = false
            addSubview(view)
        }
        keys.translatesAutoresizingMaskIntoConstraints = false
        let content = scroll.contentLayoutGuide
        NSLayoutConstraint.activate([
            scroll.leadingAnchor.constraint(equalTo: safeAreaLayoutGuide.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: fixed.leadingAnchor, constant: -CCXSpace.s6),
            scroll.topAnchor.constraint(equalTo: topAnchor),
            scroll.heightAnchor.constraint(equalToConstant: Self.barHeight),
            fixed.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor, constant: -CCXSpace.s8),
            fixed.centerYAnchor.constraint(equalTo: scroll.centerYAnchor),
            keys.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: CCXSpace.s8),
            keys.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            keys.topAnchor.constraint(equalTo: content.topAnchor),
            keys.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            keys.heightAnchor.constraint(equalTo: scroll.frameLayoutGuide.heightAnchor),
        ])
        // SwiftTerm lets go of control after the next key.
        NotificationCenter.default.addObserver(self, selector: #selector(controlReleased), name: .terminalViewControlModifierReset,
                                               object: terminal)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil { stopRepeating() }
    }

    @objc private func controlReleased() { control?.isSelected = false }

    private func press(_ key: Key) {
        guard let terminal else { return }
        UIDevice.current.playInputClick()
        if key == .control {
            terminal.controlModifier.toggle()
            control?.isSelected = terminal.controlModifier
        } else {
            (terminal as? SizedTerminalView)?.onTyped?()
            terminal.send(key.bytes(applicationCursor: terminal.getTerminal().applicationCursor, control: terminal.controlModifier))
            terminal.controlModifier = false
        }
    }

    /// Typed when let go, or on its own once held: a drag that starts on the key scrolls the row instead.
    private func startRepeating(_ key: Key) {
        stopRepeating()
        repeated = false
        repeating = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(450))
            while !Task.isCancelled {
                self?.repeated = true
                self?.press(key)
                try? await Task.sleep(for: .milliseconds(90))
            }
        }
    }

    private func letGo(_ key: Key) {
        let typed = repeated
        stopRepeating()
        if !typed { press(key) }
    }

    private func stopRepeating() {
        repeating?.cancel()
        repeating = nil
    }

    // MARK: Buttons

    private func button(_ key: Key) -> UIButton {
        guard key.repeats else {
            let b = button(title: key.title, label: key.label, identifier: "terminal.key.\(key.rawValue)") { [weak self] in self?.press(key) }
            if key == .control { control = b }
            return b
        }
        let b = button(symbol: key.symbol, label: key.label, identifier: "terminal.key.\(key.rawValue)", action: nil)
        b.addAction(UIAction { [weak self] _ in self?.startRepeating(key) }, for: .touchDown)
        b.addAction(UIAction { [weak self] _ in self?.letGo(key) }, for: .touchUpInside)
        b.addAction(UIAction { [weak self] _ in self?.stopRepeating() }, for: [.touchUpOutside, .touchCancel, .touchDragExit])
        return b
    }

    private func button(title: String? = nil, symbol: String? = nil, label: String, identifier: String,
                        action: (() -> Void)?) -> UIButton {
        var look = UIButton.Configuration.plain()
        look.title = title
        look.image = symbol.map { UIImage(systemName: $0) } ?? nil
        look.preferredSymbolConfigurationForImage = .init(pointSize: 14, weight: .semibold)
        look.titleTextAttributesTransformer = .init { var a = $0; a.font = .systemFont(ofSize: 14, weight: .semibold); return a }
        look.contentInsets = .init(top: 0, leading: CCXSpace.s12, bottom: 0, trailing: CCXSpace.s12)
        let shape = KeyShape()
        look.background.customView = shape
        look.background.backgroundInsets = .init(top: 3, leading: 0, bottom: 3, trailing: 0)
        let b = UIButton(configuration: look, primaryAction: action.map { run in UIAction { _ in run() } })
        b.configurationUpdateHandler = { b in
            let on = b.isSelected || b.isHighlighted
            shape.backgroundColor = UIColor(b.isSelected ? Color.ccxActionPrimaryBg : on ? .ccxSurfaceRaised : .ccxSurfacePanel)
            shape.edge = on ? 0.45 : 0.24
            b.configuration?.baseForegroundColor = UIColor(b.isSelected ? Color.ccxActionPrimaryFg : .ccxTextPrimary)
        }
        b.accessibilityLabel = label
        b.accessibilityIdentifier = identifier
        b.heightAnchor.constraint(equalToConstant: 44).isActive = true
        b.widthAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        return b
    }
}

/// A drag that starts on a key scrolls the row; the key lets go of it.
private final class KeyRow: UIScrollView {
    override func touchesShouldCancel(in view: UIView) -> Bool { true }
}

/// A key's capsule with the thin edge of the project chips: brightest at the top.
private final class KeyShape: UIView {
    var edge = 0.24 { didSet { if edge != oldValue { setColors() } } }
    private let light = CAGradientLayer(), ring = CAShapeLayer()

    init() {
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        ring.fillColor = nil
        ring.strokeColor = UIColor.black.cgColor
        ring.lineWidth = 1
        light.mask = ring
        light.locations = [0, 0.5, 1]
        layer.addSublayer(light)
        setColors()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    private func setColors() {
        light.colors = [1, 0.4, 0.6].map { UIColor.white.withAlphaComponent(edge * $0).cgColor }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        layer.cornerRadius = bounds.height / 2
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        light.frame = bounds
        ring.path = UIBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), cornerRadius: (bounds.height - 1) / 2).cgPath
        CATransaction.commit()
    }
}
