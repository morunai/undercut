import AppKit
import SwiftUI

/// "Claude wants to use Bash", with Deny and Allow. When its line does not say everything Claude asked for (the summary
/// left something out, or it is cut off here), Review… takes Allow's place: the whole command or path in a popover, with
/// Allow there. A click on the line opens the same popover. Give it the request's id as identity: the next request must
/// not take over an open popover.
struct PermissionBanner: View {
    @Environment(AppModel.self) private var model
    let request: PermissionRequest
    @State private var detail: PermissionDetail?
    /// Until it is measured, nothing says the line is whole.
    @State private var cut = true
    @State private var reviewing = false

    var body: some View {
        // A summary that is only the tool's name is the title again.
        let line = request.summary == request.toolName ? nil : request.summary
        let whole = detail?.omitted == false && (line == nil || !cut)
        Banner(symbol: "hand.raised", tint: .ccxStatusNeedsInputDot, title: "Claude wants to use \(request.toolName)",
               detail: line, onDetail: { reviewing = true }, onDetailCut: { cut = $0 }) {
            Text("or answer in the terminal").font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
            Button("Deny") { decide(allow: false) }.buttonStyle(SecondaryButtonStyle())
            Button { if whole { decide(allow: true) } else { reviewing = true } } label: {
                // One width for both titles: which one shows must not change whether the line fits.
                Text("Review…").hidden().overlay { Text(whole ? "Allow" : "Review…") }
            }
            .buttonStyle(PrimaryButtonStyle())
            .accessibilityLabel(whole ? "Allow" : "Review…")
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
        let p = request
        Task {
            await model.store.run(allow ? "Couldn't allow it" : "Couldn't deny it") {
                try await model.api.decidePermission(id: p.id, threadId: p.threadID, inputDigest: p.inputDigest, allow: allow)
            }
        }
    }
}

/// The popover: the complete text, selectable, then Deny and Allow.
private struct PermissionReview: View {
    var request: PermissionRequest
    var detail: PermissionDetail
    var decide: (Bool) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Claude wants to use \(request.toolName)")
                    .font(.system(size: 13, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
                if let note = detail.note, !note.isEmpty {
                    Text(note).font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary).lineLimit(3)
                }
            }
            if !detail.full.isEmpty {
                SelectableText(text: detail.full, maxHeight: 320)
                    .background(Color.ccxSurfaceSunken, in: .rect(cornerRadius: 8, style: .continuous))
            }
            HStack(spacing: 8) {
                Spacer()
                Button("Deny") { decide(false) }.buttonStyle(SecondaryButtonStyle())
                Button("Allow") { decide(true) }.buttonStyle(PrimaryButtonStyle())
            }
        }
        .padding(14)
        .frame(width: 480)
    }
}

/// Monospaced text to read, select and copy, as tall as it is up to `maxHeight`, then it scrolls. An `NSTextView`: a
/// command can carry a whole file, which it lays out as it scrolls (a SwiftUI `Text` of 170 KB takes seconds).
private struct SelectableText: NSViewRepresentable {
    var text: String
    var maxHeight: CGFloat
    private static let font = NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)
    private static let inset: CGFloat = 10

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        scroll.drawsBackground = false
        scroll.autohidesScrollers = true
        guard let view = scroll.documentView as? NSTextView else { return scroll }
        view.isEditable = false
        view.isRichText = false
        view.drawsBackground = false
        view.font = Self.font
        view.textColor = NSColor(Chrome.textPrimary)
        view.textContainerInset = NSSize(width: Self.inset, height: Self.inset)
        view.textContainer?.lineFragmentPadding = 0
        view.string = text
        // Says that there is more below.
        DispatchQueue.main.async { scroll.flashScrollers() }
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {}

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite else { return nil }
        // The start is enough to know that it is taller than the popover gets.
        let start = NSAttributedString(string: String(text.prefix(5000)), attributes: [.font: Self.font])
        let box = start.boundingRect(with: NSSize(width: width - 2 * Self.inset, height: .greatestFiniteMagnitude),
                                     options: [.usesLineFragmentOrigin, .usesFontLeading])
        return CGSize(width: width, height: min(maxHeight, box.height.rounded(.up) + 2 * Self.inset))
    }
}
