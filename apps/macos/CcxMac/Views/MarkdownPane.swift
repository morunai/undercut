import AppKit
import SwiftUI

/// A Markdown file beside a terminal, opened by ⌘-clicking its path (AppModel.openTerminalLink). Read-only, drawn
/// like a chat reply, and kept up to date: when Claude rewrites a plan, the pane follows.
struct MarkdownPane: View {
    @Environment(AppModel.self) private var model
    @Environment(TerminalSettings.self) private var settings
    let owner: String
    let url: URL
    @State private var content: MarkdownFileContent?
    @State private var stamp: String?

    var body: some View {
        let k = settings.chatScale
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "doc.richtext").font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                Text(url.lastPathComponent)
                    .font(.system(size: 12, weight: .medium)).foregroundStyle(Chrome.textPrimary)
                    .lineLimit(1).layoutPriority(1)
                Text(Format.shortPath(url.deletingLastPathComponent().path))
                    .font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                    .lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 4)
                BarButton(symbol: "arrow.up.forward.app", help: "Open in Default App") { NSWorkspace.shared.open(url) }
                BarButton(symbol: "xmark", help: "Close") { model.closeMarkdown(owner) }
                    .accessibilityIdentifier("markdown.close")
            }
            .padding(.leading, 10)
            .padding(.trailing, 4)
            .frame(height: 30)
            .background(Color.white.opacity(0.025))
            .overlay(alignment: .bottom) { Rectangle().fill(Color.white.opacity(0.06)).frame(height: 1) }

            switch content {
            case .text(let text):
                ScrollView {
                    MarkdownBody(markdown: text)
                        .font(.system(size: 14 * k))
                        .environment(\.chatScale, k)
                        .textSelection(.enabled)
                        .padding(.horizontal, 18)
                        .padding(.vertical, 14)
                }
                .environment(\.openURL, OpenURLAction { open($0) })
            case .missing:
                notice("This file is gone. It shows again if it comes back.")
            case .tooLarge:
                notice("Too large to show here (over 2 MB). Open it in its app instead.")
            case .unreadable:
                notice("Couldn't read this file.")
            case nil:
                Color.clear
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.ccxSurfaceTerminal)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color.white.opacity(0.07)))
        .padding(8)
        .accessibilityIdentifier("markdown-pane")
        .task(id: url) { await follow() }
    }

    private func notice(_ text: String) -> some View {
        Text(text).font(.system(size: 12.5)).foregroundStyle(Chrome.textTertiary)
            .multilineTextAlignment(.center).padding(20)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// Reads the file, then again whenever its date or size changes (checked every second while shown).
    private func follow() async {
        let file = url
        while !Task.isCancelled {
            let now = await Task.detached { MarkdownFileContent.stamp(file) }.value
            if content == nil || now != stamp {
                stamp = now
                content = await Task.detached { MarkdownFileContent.load(file) }.value
            }
            try? await Task.sleep(for: .seconds(1))
        }
    }

    /// A link in the document: another Markdown file (relative to this one) opens here; web links go to the browser.
    private func open(_ link: URL) -> OpenURLAction.Result {
        guard link.scheme == nil || link.isFileURL else { return .systemAction }
        let path = link.isFileURL ? link.path : link.path.removingPercentEncoding ?? link.path
        guard !path.isEmpty else { return .discarded }
        if let file = MarkdownLink.file(for: path, in: [url.deletingLastPathComponent().path]) {
            model.markdownFiles[owner] = file
            return .handled
        }
        let other = URL(fileURLWithPath: path, relativeTo: url.deletingLastPathComponent())
        if FileManager.default.fileExists(atPath: other.path) { NSWorkspace.shared.open(other) }
        return .handled
    }
}

/// A terminal area with its owner's Markdown pane on the right, when one is open.
struct WithMarkdownPane<Content: View>: View {
    @Environment(AppModel.self) private var model
    let owner: String
    @ViewBuilder var content: Content

    var body: some View {
        @Bindable var model = model
        if let file = model.markdownFiles[owner] {
            HStack(spacing: 0) {
                content
                    .padding(.trailing, -8)
                MarkdownPane(owner: owner, url: file)
                    .id(file)
                    .frame(width: model.markdownWidth)
                    .overlay(alignment: .leading) { DrawerWidthHandle(width: $model.markdownWidth) }
            }
        } else {
            content
        }
    }
}
