import AppKit
import SwiftUI

/// "Allow Bash?", with Deny and Allow Once. When its line does not say everything Claude asked for (the summary
/// left something out, or it is cut off here), Review… takes Allow's place: the whole command or path in a popover, with
/// Allow Once there. A click on the line opens the same popover. Give it the request's id as identity: the next request must
/// not take over an open popover.
struct PermissionBanner: View {
    @Environment(AppModel.self) private var model
    let request: PermissionRequest
    @State private var detail: PermissionDetail?
    /// Until it is measured, nothing says the line is whole.
    @State private var cut = true
    @State private var reviewing = false
    /// What was answered, while it is on its way.
    @State private var sending: Bool?

    var body: some View {
        // Without the tool's name ("Bash: bun run deploy"): the title has it.
        let line = request.summary == request.toolName ? nil : request.summary.map { String($0.trimmingPrefix("\(request.toolName): ")) }
        let whole = detail?.omitted == false && (line == nil || !cut)
        Banner(symbol: "shield.lefthalf.filled", tint: .ccxStatusNeedsInputDot, title: "Allow \(request.toolName)?",
               detail: line, onDetail: { reviewing = true }, onDetailCut: { cut = $0 }) {
            Button { decide(allow: false) } label: { BusyLabel("Deny", busy: sending == false) }
                .buttonStyle(SecondaryButtonStyle())
                .disabled(sending != nil)
                .help("You can also answer in the terminal")
            Button { if whole { decide(allow: true) } else { reviewing = true } } label: {
                // One width for both titles: which one shows must not change whether the line fits.
                BusyLabel(whole ? "Allow Once" : "Review…", busy: sending == true).frame(minWidth: 66)
            }
            .buttonStyle(PrimaryButtonStyle())
            .disabled(sending != nil)
            .help(whole ? "You can also answer in the terminal" : "Show the full request")
            .accessibilityLabel(whole ? "Allow Once" : "Review…")
            .popover(isPresented: $reviewing, arrowEdge: .bottom) {
                PermissionReview(request: request, detail: detail ?? PermissionDetail(request)) { allow in
                    reviewing = false
                    decide(allow: allow)
                }
            }
        }
        .onAppear { detail = PermissionDetail(request) }
        .onChange(of: model.automationReview) { reviewing = true }
        .accessibilityIdentifier("banner.permission")
    }

    private func decide(allow: Bool) {
        guard sending == nil else { return }
        let p = request
        sending = allow
        Task {
            // Answered: the banner goes when the daemon says so. Failed: it can be answered again.
            let ok = await model.store.run(allow ? "Couldn't allow it" : "Couldn't deny it") {
                try await model.api.decidePermission(id: p.id, threadId: p.threadID, inputDigest: p.inputDigest, allow: allow)
            }
            if ok { try? await Task.sleep(for: .seconds(10)) }
            sending = nil
        }
    }
}

/// The popover: the complete text, selectable, then Deny and Allow.
private struct PermissionReview: View {
    var request: PermissionRequest
    var detail: PermissionDetail
    var decide: (Bool) -> Void
    private static let width: CGFloat = 480
    private static let padding: CGFloat = 14
    private static let maxHeight: CGFloat = 320

    var body: some View {
        let text = PermissionText.styled(detail)
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Allow \(request.toolName)?")
                    .font(.system(size: 13, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
                if let note = detail.note, !note.isEmpty {
                    Text(note).font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary).lineLimit(3)
                }
            }
            if !detail.full.isEmpty {
                SelectableText(text: text, maxHeight: Self.maxHeight)
                    .background(Color.ccxSurfaceSunken)
                    .clipShape(.rect(cornerRadius: 8, style: .continuous))
            }
            HStack(spacing: 8) {
                if PermissionText.height(text, width: Self.width - 2 * Self.padding) > Self.maxHeight {
                    // Stays while the text does not fit: Allow is for all of it.
                    let lines = PermissionText.lineCount(text)
                    Text(lines > 1 ? "Scroll to read all \(lines) lines" : "Scroll to read all of it")
                        .font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                }
                Spacer()
                Button("Deny") { decide(false) }.buttonStyle(SecondaryButtonStyle())
                Button("Allow Once") { decide(true) }.buttonStyle(PrimaryButtonStyle())
            }
        }
        .padding(Self.padding)
        .frame(width: Self.width)
    }
}

/// How the popover sets its text.
enum PermissionText {
    static let inset: CGFloat = 10
    private static var font: NSFont { .monospacedSystemFont(ofSize: 12, weight: .regular) }

    /// The command or path, then its other inputs, dimmer: nothing in a command can pass for one. A line too long for the
    /// popover goes on indented, and real line breaks stand further apart: two commands cannot read as one, nor one as two.
    static func styled(_ detail: PermissionDetail) -> NSAttributedString {
        let char = ("0" as NSString).size(withAttributes: [.font: font]).width
        let style = NSMutableParagraphStyle()
        style.headIndent = 4 * char
        style.paragraphSpacing = 5
        style.tabStops = []
        style.defaultTabInterval = 4 * char
        func set(_ text: String, _ color: Color) -> NSAttributedString {
            NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: NSColor(color), .paragraphStyle: style])
        }
        let out = NSMutableAttributedString(attributedString: set(detail.full, Chrome.textPrimary))
        if let rest = detail.rest { out.append(set("\n\n" + rest, Chrome.textSecondary)) }
        return out
    }

    /// The height it needs. The start is enough to know that it is taller than the popover gets.
    static func height(_ text: NSAttributedString, width: CGFloat) -> CGFloat {
        let start = text.attributedSubstring(from: NSRange(location: 0, length: min(text.length, 5000)))
        let box = start.boundingRect(with: NSSize(width: width - 2 * inset, height: .greatestFiniteMagnitude),
                                     options: [.usesLineFragmentOrigin, .usesFontLeading])
        return box.height.rounded(.up) + 2 * inset
    }

    static func lineCount(_ text: NSAttributedString) -> Int {
        text.string.split(separator: "\n", omittingEmptySubsequences: false).count
    }
}

/// Monospaced text to read, select and copy, as tall as it is up to `maxHeight`, then it scrolls. An `NSTextView`: a
/// command can carry a whole file, which it lays out as it scrolls (a SwiftUI `Text` of 170 KB takes seconds).
private struct SelectableText: NSViewRepresentable {
    var text: NSAttributedString
    var maxHeight: CGFloat

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        scroll.drawsBackground = false
        // The scroller stays in view while there is more to read, whatever System Settings says.
        scroll.scrollerStyle = .legacy
        scroll.autohidesScrollers = true
        guard let view = scroll.documentView as? NSTextView else { return scroll }
        view.isEditable = false
        view.isRichText = false
        view.drawsBackground = false
        view.textContainerInset = NSSize(width: PermissionText.inset, height: PermissionText.inset)
        view.textContainer?.lineFragmentPadding = 0
        view.textStorage?.setAttributedString(text)
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {}

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite else { return nil }
        return CGSize(width: width, height: min(maxHeight, PermissionText.height(text, width: width)))
    }
}
