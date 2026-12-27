import AppKit
import SwiftUI

/// Chrome colours on top of the design tokens.
enum Chrome {
    /// Signal amber (#F5B83D), the icon's accent: the working spinner and the onboarding glow.
    static let working = Color(red: 0xF5 / 255, green: 0xB8 / 255, blue: 0x3D / 255)
    static let hairline = Color.white.opacity(0.08)
    static let tabSelected = Color.white.opacity(0.09)
    static let tabHover = Color.white.opacity(0.05)
    static let textPrimary = Color.ccxTextPrimary
    static let textSecondary = Color.ccxTextSecondary
    static let textTertiary = Color.ccxTextTertiary
}

extension ThreadStatus {
    var label: String {
        switch self {
        case .working: "Working"
        case .needsInput: "Needs input"
        case .idle: "Idle"
        case .exited: "Exited"
        case .dormant: "Resumes when opened"
        case .done: "Done"
        case .failed: "Failed"
        }
    }
}

extension AgentStatus {
    var label: String {
        switch self {
        case .starting: "Starting"
        case .running: "Running"
        case .done: "Done"
        case .failed: "Failed"
        case .stopped: "Stopped"
        case .interrupted: "Interrupted"
        }
    }
}

/// Small status dot: working breathes, needs-input pulses, dormant is a ring.
struct StatusDot: View {
    var status: ThreadStatus
    var size: CGFloat = 7
    var live = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let color = status.ccxStatus.dot
        ZStack {
            if status == .dormant || status == .exited {
                Circle().strokeBorder(color, lineWidth: 1.3)
            } else {
                Circle().fill(color)
            }
            if status == .working && live && !reduceMotion {
                BreathingRing(color: color)
            }
        }
        .frame(width: size, height: size)
        .opacity(live ? 1 : 0.5)
        .accessibilityLabel(status.label)
        .help(status.label)
    }
}

/// "✶ Working… 17s · ↓ 1.5k tokens" / "✻ Brewed for 36s". The spinner glyph cycles like Claude Code's.
struct WorkingLine: View {
    var indicator: WorkingIndicator
    var size: CGFloat = 11.5

    var body: some View {
        let font = Font.system(size: size)
        switch indicator.phase {
        case .working:
            HStack(spacing: 5) {
                SpinnerGlyph(size: size)
                // In a narrow split pane the tokens go first, then the verb: the time says most.
                ViewThatFits(in: .horizontal) {
                    ForEach(indicator.shorterTexts, id: \.self) { Text($0).lineLimit(1) }
                }
                .foregroundStyle(Chrome.textSecondary)
            }
            .font(font)
            .monospacedDigit()
        case .done:
            HStack(spacing: 5) {
                Text(WorkingIndicator.doneGlyph).foregroundStyle(Chrome.textTertiary).frame(width: 10)
                Text(indicator.text).foregroundStyle(Chrome.textTertiary).lineLimit(1)
            }
            .font(font)
            .monospacedDigit()
        case .waiting:
            HStack(spacing: 5) {
                Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Color.ccxStatusNeedsInputDot)
                    .font(.system(size: 10))
                    .frame(width: 10)
                Text(indicator.text).foregroundStyle(Color.ccxStatusNeedsInputFg).lineLimit(1)
            }
            .font(font)
        }
    }
}

/// The working indicator, its elapsed time every second while a turn runs. "Worked for 36s" stays as it is: no clock then.
struct LiveWorkingLine: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    var size: CGFloat = 11.5

    var body: some View {
        if let now = model.store.indicator(for: thread, now: .now), now.phase != .working {
            WorkingLine(indicator: now, size: size)
        } else {
            TimelineView(.aligned(every: 1)) { ctx in
                if let ind = model.store.indicator(for: thread, now: ctx.date) {
                    WorkingLine(indicator: ind, size: size)
                }
            }
        }
    }
}

/// Lets the user drag the window by an empty area (the title bar is hidden; the tab bar is the title bar).
struct WindowDragArea: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { DragView() }
    func updateNSView(_ nsView: NSView, context: Context) {}

    /// What a double click on a title bar does (System Settings › Desktop & Dock).
    enum DoubleClick: Equatable {
        case zoom, minimize, nothing

        /// `setting` is the `AppleActionOnDoubleClick` default; not set, it zooms.
        init(setting: String?) {
            switch setting {
            case "Minimize": self = .minimize
            case "None": self = .nothing
            default: self = .zoom
            }
        }
    }

    final class DragView: NSView {
        override var mouseDownCanMoveWindow: Bool { true }
        override func mouseDown(with event: NSEvent) {
            if event.clickCount == 2 {
                switch DoubleClick(setting: UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick")) {
                case .zoom: window?.performZoom(nil)
                case .minimize: window?.performMiniaturize(nil)
                case .nothing: break
                }
            } else {
                window?.performDrag(with: event)
            }
        }
    }
}

/// Tells of a left click in the scroll view it is in or behind, and where in this view, before whatever is clicked acts on
/// it. Not of one in a text field there, nor in something that lies over it.
struct MouseDownWatcher: NSViewRepresentable {
    var action: (CGPoint) -> Void

    func makeNSView(context: Context) -> WatcherView { WatcherView() }
    func updateNSView(_ view: WatcherView, context: Context) { view.action = action }

    final class WatcherView: NSView {
        var action: (CGPoint) -> Void = { _ in }
        nonisolated(unsafe) private var monitor: Any?

        /// Counted from the top, as SwiftUI does.
        override var isFlipped: Bool { true }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = window == nil ? nil : NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) { [weak self] event in
                MainActor.assumeIsolated { self?.noteMouseDown(event) }
                return event
            }
        }

        deinit { if let monitor { NSEvent.removeMonitor(monitor) } }

        func noteMouseDown(_ event: NSEvent) {
            let point = convert(event.locationInWindow, from: nil)
            guard let window, event.window === window, bounds.contains(point),
                  let hit = window.contentView?.superview?.hitTest(event.locationInWindow), !(hit is NSText), !(hit is NSTextField),
                  sequence(first: hit, next: \.superview).contains(where: { $0 is NSScrollView }) else { return }
            action(point)
        }
    }
}

/// Middle-click handler (SwiftUI has none): closes tabs like every browser.
struct MiddleClickCatcher: NSViewRepresentable {
    var action: () -> Void

    func makeNSView(context: Context) -> NSView {
        let v = CatcherView()
        v.action = action
        return v
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        (nsView as? CatcherView)?.action = action
    }

    final class CatcherView: NSView {
        var action: () -> Void = {}
        override func otherMouseUp(with event: NSEvent) {
            if event.buttonNumber == 2 { action() } else { super.otherMouseUp(with: event) }
        }
        // Let normal clicks through to the SwiftUI button underneath.
        override func hitTest(_ point: NSPoint) -> NSView? {
            guard let event = NSApp.currentEvent else { return nil }
            switch event.type {
            case .otherMouseDown, .otherMouseUp, .otherMouseDragged: return super.hitTest(point)
            default: return nil
            }
        }
    }
}

/// The target size and hover highlight of an icon in a bar. A Menu takes it around itself: it redraws its label.
struct BarHighlight: ViewModifier {
    var active = false
    @State private var hover = false

    func body(content: Content) -> some View {
        content
            .frame(width: 26, height: 24)
            .background(RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(hover || active ? Chrome.tabSelected : .clear))
            .contentShape(Rectangle())
            .onHover { hover = $0 }
    }
}

/// Hover-highlighted icon button used in bars.
struct BarButton: View {
    var symbol: String
    var help: String
    var active = false
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(active ? Chrome.textPrimary : Chrome.textSecondary)
                .modifier(BarHighlight(active: active))
        }
        .buttonStyle(.plain)
        .help(help)
        .accessibilityLabel(help)
    }
}

/// The small × of a floating card. Its whole square takes the click, not only the strokes of the glyph.
struct CardCloseButton: View {
    var help = "Dismiss"
    var label: String?
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark").font(.system(size: 10, weight: .bold)).foregroundStyle(Chrome.textSecondary)
                .frame(width: 24, height: 24)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // The card keeps the size it had around the bare glyph.
        .padding(-6)
        .help(help)
        .accessibilityLabel(label ?? help)
    }
}

/// Rounded pill used for chips (branch, model, mode).
struct Chip: View {
    var text: String
    var symbol: String?
    var tint: Color = Chrome.textSecondary
    /// Longer text loses its middle.
    var maxWidth: CGFloat?

    var body: some View {
        HStack(spacing: 4) {
            if let symbol { Image(systemName: symbol).font(.system(size: 9.5, weight: .semibold)) }
            if let maxWidth {
                Text(text).lineLimit(1).truncationMode(.middle).modifier(IdealWidth(limit: maxWidth))
            } else {
                Text(text).lineLimit(1)
            }
        }
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(tint)
        .padding(.horizontal, 7)
        .padding(.vertical, 2.5)
        .background(Capsule().fill(Color.white.opacity(0.06)))
        .overlay(Capsule().strokeBorder(Color.white.opacity(0.07)))
    }
}

/// As wide as its content, up to `limit` (`frame(maxWidth:)` fills the space there is).
struct IdealWidth: ViewModifier {
    var limit: CGFloat

    func body(content: Content) -> some View { Fit(limit: limit) { content } }

    private struct Fit: Layout {
        var limit: CGFloat

        func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
            guard let view = subviews.first else { return .zero }
            let ideal = view.sizeThatFits(.unspecified)
            let width = min(ideal.width, limit, proposal.width ?? .infinity)
            return CGSize(width: max(width, 0), height: ideal.height)
        }

        func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
            subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
        }
    }
}

/// The banner: something above the tab that needs a human (trust, take over, permission, exited, setup).
struct Banner<Actions: View>: View {
    var symbol: String
    var tint: Color
    var title: String
    var detail: String?
    /// One slim row (title and detail side by side): for a standing notice above every terminal.
    var compact = false
    /// A click on the detail shows all of it somewhere (nil: plain text).
    var onDetail: (() -> Void)?
    /// Whether the detail's two lines cut it off, now and whenever that changes (the window is resized).
    var onDetailCut: ((Bool) -> Void)?
    @ViewBuilder var actions: Actions

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 16)
            if compact {
                titleText.lineLimit(1).layoutPriority(1)
                if let detail = bannerDetail(detail, unlike: title) {
                    Text(detail).font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary).lineLimit(1).help(detail)
                }
            } else {
                VStack(alignment: .leading, spacing: 1) {
                    titleText
                    if let detail {
                        if let onDetail {
                            Button(action: onDetail) { detailText(detail).contentShape(Rectangle()) }
                                .buttonStyle(.plain)
                                .help("Show the Full Text")
                                .accessibilityHint("Shows the full text")
                        } else {
                            detailText(detail)
                        }
                    }
                }
            }
            Spacer(minLength: 8)
            // The words get shorter in a narrow window, never the buttons of the slim row.
            if compact { actions.fixedSize() } else { actions }
        }
        .controlSize(.small)
        .modifier(BannerCard(tint: tint))
    }

    private var titleText: some View {
        Text(title).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
    }
}

/// The box around every banner.
struct BannerCard: ViewModifier {
    var tint: Color

    func body(content: Content) -> some View {
        content
            .padding(.leading, 10).padding(.trailing, 8)
            .padding(.vertical, 6)
            .frame(minHeight: 36)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(tint.opacity(0.10)))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(tint.opacity(0.28)))
    }
}

private extension Banner {
    func detailText(_ detail: String) -> some View {
        let text = Text(detail).font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary)
        return text.lineLimit(2)
            .background {
                if let onDetailCut {
                    // The same text at the same width without the limit: taller when lines are missing.
                    GeometryReader { shown in
                        text.fixedSize(horizontal: false, vertical: true).hidden()
                            .onGeometryChange(for: Bool.self) { $0.size.height > shown.size.height + 1 } action: { onDetailCut($0) }
                    }
                }
            }
    }
}

/// A banner's detail, unless it only repeats the title ("Claude Code isn't signed in" / "Claude Code is not signed in.").
func bannerDetail(_ detail: String?, unlike title: String) -> String? {
    guard let detail, !detail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    func key(_ s: String) -> String {
        s.lowercased().replacingOccurrences(of: "\u{2019}", with: "'").replacingOccurrences(of: "n't", with: " not")
            .filter { $0.isLetter || $0.isNumber }
    }
    return key(detail) == key(title) ? nil : detail
}

/// The main action: a white pill (red when destructive), like the official apps.
struct PrimaryButtonStyle: ButtonStyle {
    var destructive = false

    func makeBody(configuration: Configuration) -> some View {
        let red = destructive || configuration.role == .destructive
        PillButton(configuration: configuration, weight: .semibold,
                   text: red ? .ccxActionDestructiveFg : .ccxActionPrimaryFg,
                   fill: red ? .ccxActionDestructiveBg : .ccxActionPrimaryBg,
                   hoverFill: red ? .ccxActionDestructiveBgHover : .ccxActionPrimaryBgHover)
    }
}

/// The other choices next to it.
struct SecondaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        PillButton(configuration: configuration, weight: .medium, text: Chrome.textPrimary,
                   fill: .ccxFillSelected, hoverFill: Color.white.opacity(0.13), border: Color.white.opacity(0.08))
    }
}

/// 28 pt high in sheets and cards, 24 pt in banners and bars (`controlSize(.small)`).
private struct PillButton: View {
    var configuration: ButtonStyle.Configuration
    var weight: Font.Weight
    var text: Color
    var fill: Color
    var hoverFill: Color
    var border = Color.clear
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.controlSize) private var size
    @State private var hover = false

    var body: some View {
        let small = size == .small || size == .mini
        configuration.label
            .font(.system(size: small ? 12 : 12.5, weight: weight))
            .lineLimit(1)
            .foregroundStyle(text)
            .padding(.horizontal, small ? 10 : 14)
            .frame(height: small ? 24 : 28)
            .background(Capsule().fill(hover && isEnabled ? hoverFill : fill))
            .overlay(Capsule().strokeBorder(border))
            .contentShape(Capsule())
            .opacity(isEnabled ? configuration.isPressed ? 0.8 : 1 : 0.45)
            .onHover { hover = $0 }
    }
}

/// A button's title, or a small spinner in its place while its action runs.
struct BusyLabel: View {
    var title: String
    var busy: Bool

    init(_ title: String, busy: Bool) {
        self.title = title
        self.busy = busy
    }

    var body: some View {
        Text(title).opacity(busy ? 0 : 1).overlay { if busy { ProgressView().controlSize(.mini) } }
    }
}

/// × of a tab: a square to hit, lit under the pointer.
struct TabCloseButton: View {
    var help: String
    var label: String
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark").font(.system(size: 8.5, weight: .bold))
                .foregroundStyle(hover ? Chrome.textPrimary : Chrome.textSecondary)
                .frame(width: 22, height: 22)
                .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(Color.white.opacity(hover ? 0.12 : 0)))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(help)
        .accessibilityLabel(label)
    }
}

/// A shortcut as the keys to press: one cap per key.
struct Keycaps: View {
    var keys: String

    init(_ keys: String) { self.keys = keys }

    var body: some View {
        HStack(spacing: 2) {
            ForEach(Array(keys.enumerated()), id: \.offset) { _, key in
                Text(String(key)).font(.system(size: 11, weight: .medium))
                    .frame(minWidth: 18, minHeight: 18)
                    .background(RoundedRectangle(cornerRadius: 4, style: .continuous).fill(Color.white.opacity(0.08)))
            }
        }
        .foregroundStyle(Chrome.textSecondary)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(keys)
    }
}

enum Click {
    /// 2 for the second click of a double click; 1 for anything else (`clickCount` raises on a key event).
    @MainActor static var count: Int {
        guard let e = NSApp.currentEvent, e.type == .leftMouseDown || e.type == .leftMouseUp else { return 1 }
        return e.clickCount
    }
}
