import AppKit
import SwiftUI

/// A Markdown file in its own tab, opened by ⌘-clicking its path in a terminal (AppModel.openTerminalLink).
/// Read-only, drawn like a chat reply, and kept up to date: when Claude rewrites a plan, the tab follows.
struct MarkdownFileView: View {
    @Environment(AppModel.self) private var model
    @Environment(TerminalSettings.self) private var settings
    let url: URL
    @State private var content: MarkdownFileContent?
    @State private var stamp: String?

    var body: some View {
        let k = settings.chatScale
        VStack(spacing: 0) {
            PaneHeader {
                Image(systemName: "doc.richtext").font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                Text(url.lastPathComponent)
                    .font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
                    .lineLimit(1).layoutPriority(1)
                Text(Format.shortPath(url.deletingLastPathComponent().path))
                    .font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary)
                    .lineLimit(1).truncationMode(.middle)
            } trailing: {
                BarButton(symbol: "folder", help: "Show in Finder") {
                    NSWorkspace.shared.activateFileViewerSelecting([url])
                }
                BarButton(symbol: "arrow.up.forward.app", help: "Open in Default App") { NSWorkspace.shared.open(url) }
            }

            Group {
                switch content {
                case .text(let text):
                    ScrollView {
                        MarkdownBody(markdown: text)
                            .font(.system(size: 14 * k))
                            .environment(\.chatScale, k)
                            .textSelection(.enabled)
                            .frame(maxWidth: 820 * k, alignment: .leading)
                            .padding(.horizontal, 28)
                            .padding(.vertical, 22)
                            .frame(maxWidth: .infinity)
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
            .background(Color.ccxSurfaceTerminal, in: .rect(cornerRadius: 10))
            .padding(.horizontal, 6).padding(.top, 2).padding(.bottom, 6)
        }
        .accessibilityIdentifier("markdown-file")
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

    /// A link in the document: another Markdown file (relative to this one) opens in its own tab; web links go to the
    /// browser; other files to their app.
    private func open(_ link: URL) -> OpenURLAction.Result {
        guard link.scheme == nil || link.isFileURL else { return .systemAction }
        let path = link.isFileURL ? link.path : link.path.removingPercentEncoding ?? link.path
        guard !path.isEmpty else { return .discarded }
        if let file = MarkdownLink.file(for: path, in: [url.deletingLastPathComponent().path]) {
            model.open(.file(file.path))
            return .handled
        }
        let other = URL(fileURLWithPath: path, relativeTo: url.deletingLastPathComponent())
        if FileManager.default.fileExists(atPath: other.path) { NSWorkspace.shared.open(other) }
        return .handled
    }
}
