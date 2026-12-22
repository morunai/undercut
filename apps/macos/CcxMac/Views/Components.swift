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
                Text(indicator.text)
                    .foregroundStyle(Chrome.textSecondary)
                    .lineLimit(1)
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

/// Re-evaluates the working indicator every second (elapsed time) while a turn runs.
struct LiveWorkingLine: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    var size: CGFloat = 11.5

    var body: some View {
        TimelineView(.aligned(every: 1)) { ctx in
            if let ind = model.store.indicator(for: thread, now: ctx.date) {
                WorkingLine(indicator: ind, size: size)
            }
        }
    }
}

/// Lets the user drag the window by an empty area (the title bar is hidden; the tab bar is the title bar).
struct WindowDragArea: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { DragView() }
    func updateNSView(_ nsView: NSView, context: Context) {}

    final class DragView: NSView {
        override var mouseDownCanMoveWindow: Bool { true }
        override func mouseDown(with event: NSEvent) {
            if event.clickCount == 2 {
                window?.performZoom(nil)
            } else {
                window?.performDrag(with: event)
            }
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

    var body: some View {
        HStack(spacing: 4) {
            if let symbol { Image(systemName: symbol).font(.system(size: 9.5, weight: .semibold)) }
            Text(text).lineLimit(1)
        }
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(tint)
        .padding(.horizontal, 7)
        .padding(.vertical, 2.5)
        .background(Capsule().fill(Color.white.opacity(0.06)))
        .overlay(Capsule().strokeBorder(Color.white.opacity(0.07)))
    }
}

/// Coloured banner above the terminal (trust, take over, permission, exited).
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
        if compact { compactBody } else { fullBody }
    }

    private var compactBody: some View {
        HStack(spacing: 8) {
            Image(systemName: symbol)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(tint)
            Text(title).font(.system(size: 12, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
                .lineLimit(1).layoutPriority(1)
            if let detail = bannerDetail(detail, unlike: title) {
                Text(detail).font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary).lineLimit(1)
                    .truncationMode(.tail)
                    .help(detail)
            }
            Spacer(minLength: 8)
            actions.controlSize(.small)
        }
        .padding(.leading, 10).padding(.trailing, 4)
        .padding(.vertical, 3)
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(tint.opacity(0.10)))
        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(tint.opacity(0.28)))
    }

    private var fullBody: some View {
        HStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(tint)
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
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
            Spacer(minLength: 8)
            actions
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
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

/// Prominent pill button (white on dark, like the official apps).
struct PrimaryButtonStyle: ButtonStyle {
    var destructive = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(destructive ? Color.white : Color.ccxActionPrimaryFg)
            .padding(.horizontal, 12)
            .padding(.vertical, 5)
            .background(Capsule().fill(destructive ? Color.ccxActionDestructiveBg : Color.ccxActionPrimaryBg)
                .opacity(configuration.isPressed ? 0.8 : 1))
            .modifier(DimmedWhenDisabled())
    }
}

struct SecondaryButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(Chrome.textPrimary)
            .padding(.horizontal, 12)
            .padding(.vertical, 5)
            .background(Capsule().fill(Color.white.opacity(configuration.isPressed ? 0.14 : 0.08)))
            .overlay(Capsule().strokeBorder(Color.white.opacity(0.08)))
            .modifier(DimmedWhenDisabled())
    }
}

/// A custom button style is not dimmed by the system.
private struct DimmedWhenDisabled: ViewModifier {
    @Environment(\.isEnabled) private var isEnabled

    func body(content: Content) -> some View {
        content.opacity(isEnabled ? 1 : 0.45)
    }
}
