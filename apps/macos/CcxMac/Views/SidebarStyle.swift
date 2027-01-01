import AppKit
import SwiftUI

/// The large backgrounds: the dark greys of the design tokens, or black (Settings › Terminal › App background). The black
/// ones are T3 Code's: the page black, what stands on it a shade lighter.
@MainActor
enum Surface {
    private static var black: Bool { TerminalSettings.shared.black }
    /// Around the panes: tab bar, landing pages, the usage page.
    static var base: Color { black ? .black : .ccxSurfaceBase }
    /// A chat or a Markdown file.
    static var page: Color { black ? .black : .ccxSurfaceTerminal }
    /// Cards over a page.
    static var card: Color { black ? Color(sbHex: 0x111111) : .ccxSurfacePanel }
    /// Over the sidebar's translucent material. The material itself is grey, so black takes a little more.
    static var sidebarTint: Color { black ? .black.opacity(0.7) : SB.background.opacity(SB.materialTint) }
}

/// Colours and metrics of the sidebar (docs/design/sidebar/b.html).
enum SB {
    static let background = Color(sbHex: 0x131315)
    /// How much of `background` lies over the translucent sidebar material: enough that faint text keeps its contrast
    /// over a bright wallpaper, little enough that the desktop still shows through.
    static let materialTint = 0.62
    static let edge = Color(sbHex: 0x262629)
    // Fills are white over whatever lies behind (the same colours over `background`), so they still show when the
    // translucent material is lighter: over a bright wallpaper, in an inactive window, with Reduce Transparency.
    static let field = Color.white.opacity(0.038)
    static let fieldStroke = Color(sbHex: 0x2a2a2e)
    static let kbd = Color(sbHex: 0x26262a)
    static let text = Color(sbHex: 0xdedee3)
    static let textStrong = Color(sbHex: 0xf2f2f5)
    static let muted = Color(sbHex: 0x8b8b94)
    static let faint = Color(sbHex: 0x8b8b94)
    static let faint2 = Color(sbHex: 0x8b8b94)
    static let guide = Color(sbHex: 0x28282c)
    static let nest = Color(sbHex: 0x333338)
    static let hover = Color.white.opacity(0.038)
    static let boxFill = Color.white.opacity(0.042)
    static let boxStroke = Color(sbHex: 0x2c2c31)
    static let selFill = Color.white.opacity(0.08)
    static let working = Color(sbHex: 0x5b94ff)
    static let workingText = Color(sbHex: 0x8fb4ff)
    static let workingFg = Color(sbHex: 0x9cc0ff)
    static let waiting = Color(sbHex: 0xf5a524)
    static let waitingText = Color(sbHex: 0xfcc96a)
    static let waitingLine = Color(sbHex: 0xd8b06a)
    static let waitingInk = Color(sbHex: 0x1d1200)
    static let failed = Color(sbHex: 0xf0524f)
    static let failedText = Color(sbHex: 0xf58784)
    static let done = Color(sbHex: 0x2fbf7f)
    static let doneText = Color(sbHex: 0x71dcaa)
    static let idle = Color(sbHex: 0x6c6c76)
    static let exited = Color(sbHex: 0x8a8072)
    static let verb = Color(sbHex: 0xe09a7e)
    static let mono = Font.system(size: 10.5, design: .monospaced)
    static let rowHeight: CGFloat = 26
    /// Indent of an expanded group's body; its guide line runs at `guideX`.
    static let groupIndent: CGFloat = 20
    static let guideX: CGFloat = 9
    static let nestIndent: CGFloat = 20
}

/// Group shades from the shared design tokens (`color.group.*`, packages/design/tokens.json; same as iOS).
extension GroupColor {
    var base: Color {
        switch self {
        case .violet: .ccxGroupVioletSwatch
        case .pink: .ccxGroupPinkSwatch
        case .teal: .ccxGroupTealSwatch
        case .blue: .ccxGroupBlueSwatch
        case .orange: .ccxGroupOrangeSwatch
        case .green: .ccxGroupGreenSwatch
        case .yellow: .ccxGroupYellowSwatch
        case .gray: .ccxGroupGraySwatch
        }
    }

    var text: Color {
        switch self {
        case .violet: .ccxGroupVioletText
        case .pink: .ccxGroupPinkText
        case .teal: .ccxGroupTealText
        case .blue: .ccxGroupBlueText
        case .orange: .ccxGroupOrangeText
        case .green: .ccxGroupGreenText
        case .yellow: .ccxGroupYellowText
        case .gray: .ccxGroupGrayText
        }
    }

    var chipFill: Color { self == .gray ? .clear : base.opacity(0.15) }

    /// A coloured dot for menus (template images would be drawn monochrome).
    var menuImage: NSImage {
        let img = NSImage(size: NSSize(width: 12, height: 12), flipped: false) { r in
            NSColor(self.base).setFill()
            NSBezierPath(roundedRect: r.insetBy(dx: 1.5, dy: 1.5), xRadius: 2.5, yRadius: 2.5).fill()
            return true
        }
        img.isTemplate = false
        return img
    }
}

/// Compact times for the sidebar's mono column.
enum SidebarTime {
    /// "48s", "2m14s", "1h05m".
    static func elapsed(_ seconds: Int) -> String {
        let s = max(0, seconds)
        if s < 60 { return "\(s)s" }
        if s < 3600 { return String(format: "%dm%02ds", s / 60, s % 60) }
        return String(format: "%dh%02dm", s / 3600, (s % 3600) / 60)
    }

    /// "Working", "Working 3m", "Working 1h 5m".
    static func working(_ seconds: Int?) -> String {
        guard let m = seconds.map({ $0 / 60 }), m > 0 else { return "Working" }
        return m < 60 ? "Working \(m)m" : "Working \(m / 60)h \(m % 60)m"
    }

    /// "", "3m", "1h 5m": how long an agent runs, by the minute as `working`.
    static func running(_ seconds: Int) -> String {
        let m = seconds / 60
        return m < 1 ? "" : m < 60 ? "\(m)m" : "\(m / 60)h \(m % 60)m"
    }

    /// "now", "8m", "2h", "3d", "5w".
    static func ago(_ epochMs: Int, now: Date) -> String {
        let s = Int(now.timeIntervalSince1970) - epochMs / 1000
        if s < 60 { return "now" }
        if s < 3600 { return "\(s / 60)m" }
        if s < 86_400 { return "\(s / 3600)h" }
        if s < 86_400 * 14 { return "\(s / 86_400)d" }
        return "\(s / (86_400 * 7))w"
    }
}

/// The working mark of a group's count: a ring with a pie in it.
struct WorkingGlyph: View {
    var size: CGFloat

    var body: some View {
        let line: CGFloat = 1.35
        ZStack {
            Circle().strokeBorder(SB.working, lineWidth: line)
            Pie(fraction: 0.4).fill(SB.working).padding(line * 2)
        }
        .frame(width: size, height: size)
    }
}

extension ThreadIconPalette {
    static let mac = ThreadIconPalette(
        working: SB.working, workingInk: Color(sbHex: 0xb4d0ff), waiting: SB.waiting, waitingInk: SB.waitingInk,
        failed: Color(sbHex: 0xd63f3c), failedInk: Color(sbHex: 0xffe9e8), done: SB.done, doneInk: Color(sbHex: 0x06190f),
        exited: Color(sbHex: 0xa2978a), quiet: Color(sbHex: 0x74747e))
}

extension SidebarGlyph {
    /// `progress`: how much of the working outline is drawn (nil: all of it).
    func iconState(progress: Double? = nil) -> ThreadIconState {
        switch self {
        case .working: .working(progress: progress)
        case .waiting: .waiting
        case .failed: .failed
        case .done: .done
        case .exited: .exited
        case .dormant: .dormant
        case .idle, .shell: .idle
        }
    }
}

/// A thread's icon with its status, for the places outside its row that name it (tabs, palette, pickers).
struct ThreadMarkView: View {
    @Environment(AppModel.self) private var model
    var threadId: String
    var size: CGFloat = 18

    var body: some View {
        if let mark = model.store.marks[threadId] {
            let status = SidebarA11y.status(mark.glyph)
            ThreadIconTile(icon: mark.icon, state: mark.glyph.iconState(), palette: .mac, size: size,
                           live: model.store.isConnected, label: status)
                .help(status.prefix(1).uppercased() + status.dropFirst())
        }
    }
}

/// A pie slice from 12 o'clock, clockwise.
struct Pie: Shape {
    var fraction: Double

    func path(in rect: CGRect) -> Path {
        var p = Path()
        let c = CGPoint(x: rect.midX, y: rect.midY)
        let f = min(max(fraction, 0.04), 1)
        p.move(to: c)
        p.addArc(center: c, radius: min(rect.width, rect.height) / 2, startAngle: .degrees(-90),
                 endAngle: .degrees(-90 + 360 * f), clockwise: false)
        p.closeSubpath()
        return p
    }
}

/// The group's chip: coloured square + name on a tinted pill.
struct GroupChipLabel: View {
    var name: String
    var color: GroupColor

    var body: some View {
        HStack(spacing: 6) {
            RoundedRectangle(cornerRadius: 2, style: .continuous).fill(color.base).frame(width: 7, height: 7)
            Text(name).font(.system(size: 11.5, weight: .semibold)).foregroundStyle(color.text).lineLimit(1)
                .truncationMode(.tail)
        }
        .frame(maxWidth: 170, alignment: .leading)
        .fixedSize(horizontal: true, vertical: false)
        .padding(.leading, 7)
        .padding(.trailing, 8)
        .frame(height: 20)
        .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(color.chipFill))
        .overlay {
            if color == .gray { RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(Color(sbHex: 0x2e2e33)) }
        }
    }
}

/// ":5173" — opens http://localhost:5173.
struct PortChip: View {
    @Environment(AppModel.self) private var model
    var ports: [Int]
    @State private var hover = false

    var body: some View {
        if let first = ports.first {
            Button { model.openPort(first) } label: {
                HStack(spacing: 2) {
                    Text(":\(String(first))")
                    if ports.count > 1 { Text("+\(ports.count - 1)").foregroundStyle(SB.faint) }
                }
                .font(SB.mono)
                .fixedSize()
                .foregroundStyle(hover ? SB.workingFg : SB.muted)
                .padding(.horizontal, 3)
                .frame(height: 16)
                .background(RoundedRectangle(cornerRadius: 4).fill(Color.white.opacity(hover ? 0.08 : 0)))
                .underline(hover, color: SB.workingFg.opacity(0.6))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { hover = $0 }
            .help(ports.map { "http://localhost:\($0)" }.joined(separator: "\n"))
            .contextMenu {
                ForEach(ports, id: \.self) { p in
                    Button("Open localhost:\(String(p))") { model.openPort(p) }
                }
                Button("Copy URL") { copy("http://localhost:\(String(first))") }
            }
        }
    }
}

extension Color {
    /// `0xRRGGBB` (the design tokens' own initializer is file-private to the shared file).
    init(sbHex hex: UInt32, opacity: Double = 1) {
        self.init(.sRGB, red: Double((hex >> 16) & 0xff) / 255, green: Double((hex >> 8) & 0xff) / 255,
                  blue: Double(hex & 0xff) / 255, opacity: opacity)
    }
}
