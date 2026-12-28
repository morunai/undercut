import AppKit
import SwiftUI

/// A Markdown file, opened by ⌘-clicking its path in a terminal (AppModel.openTerminalLink): in the peek card over
/// the terminal, or full size in its own tab. Read-only, drawn like a chat reply, and kept up to date: when Claude
/// rewrites a plan, the view follows.
struct MarkdownFileView: View {
    @Environment(AppModel.self) private var model
    @Environment(TerminalSettings.self) private var settings
    let url: URL
    /// In the peek card: Open as Tab and Close in the header, links open in the card.
    var peek = false
    @State private var content: MarkdownFileContent?
    @State private var stamp: String?
    /// Loading takes long enough to say so.
    @State private var slow = false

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
                if peek {
                    BarButton(symbol: "arrow.up.left.and.arrow.down.right", help: "Open as Tab") { model.expandPeek() }
                        .accessibilityIdentifier("peek.expand")
                    BarButton(symbol: "xmark", help: "Close") { model.closePeek() }
                        .accessibilityIdentifier("peek.close")
                }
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
                            .padding(.horizontal, peek ? 20 : 28)
                            .padding(.vertical, peek ? 16 : 22)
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
                    if slow { ProgressView().controlSize(.small) } else { Color.clear }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(peek ? Color.clear : Color.ccxSurfaceTerminal, in: .rect(cornerRadius: 10))
            .padding(.horizontal, peek ? 0 : 6).padding(.top, peek ? 0 : 2).padding(.bottom, peek ? 0 : 6)
        }
        .accessibilityIdentifier(peek ? "markdown-peek" : "markdown-file")
        .task(id: url) { await follow() }
        .task(id: url) {
            try? await Task.sleep(for: .milliseconds(200))
            if !Task.isCancelled, content == nil { slow = true }
        }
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
                content = await Task.detached { MarkdownFileContent.loadReady(file) }.value
            }
            try? await Task.sleep(for: .seconds(1))
        }
    }

    /// A link in the document: another Markdown file (relative to this one) opens in the card, or in its own tab from a
    /// tab; web and mail links open; another app's address is shown first; other files go to their app, or to Finder
    /// when opening one would run it.
    private func open(_ link: URL) -> OpenURLAction.Result {
        if model.openThreadLink(link) { return .handled }
        guard link.scheme == nil || link.isFileURL else {
            if LinkRule.opens(link) { return .systemAction }
            model.store.toast = LinkRule.asks(link)
            return .handled
        }
        let path = link.isFileURL ? link.path : link.path.removingPercentEncoding ?? link.path
        guard !path.isEmpty else { return .discarded }
        if let file = MarkdownLink.file(for: path, in: [url.deletingLastPathComponent().path]) {
            if peek { model.peek(file.path) } else { model.open(.file(file.path)) }
            return .handled
        }
        let other = URL(fileURLWithPath: path, relativeTo: url.deletingLastPathComponent())
        if FileManager.default.fileExists(atPath: other.path) {
            LinkRule.show(other)
        } else {
            model.store.toast = Toast(message: "File not found: \(path)")
        }
        return .handled
    }
}

/// The peek card: a Markdown file floating over the right of the selected tab, as wide as the user dragged it (never
/// wider than most of the window), with a shadow so the terminal under it reads as behind. A click in the terminal
/// sends it behind (Stage Manager style): it slides off to the right, leaving a handle that brings it back. It stays
/// in the hierarchy meanwhile, so it comes back where it was scrolled to.
struct MarkdownPeek: View {
    @Environment(AppModel.self) private var model
    let path: String

    var body: some View {
        @Bindable var model = model
        let behind = model.peekBehind
        GeometryReader { geo in
            let width = min(model.peekWidth, max(geo.size.width - 60, 280))
            ZStack(alignment: .trailing) {
                MarkdownFileView(url: URL(fileURLWithPath: path), peek: true)
                    .id(path)
                    .background(Color.ccxSurfaceTerminal)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.white.opacity(0.1)))
                    .shadow(color: .black.opacity(0.45), radius: 24, x: -6, y: 8)
                    .frame(width: width)
                    .overlay(alignment: .leading) { DrawerWidthHandle(width: $model.peekWidth).offset(x: -4) }
                    .padding(.vertical, 12)
                    .padding(.trailing, 12)
                    .offset(x: behind ? width + 40 : 0)
                    .opacity(behind ? 0 : 1)
                    .allowsHitTesting(!behind)
                    .accessibilityHidden(behind)
                if behind {
                    PeekHandle(name: (path as NSString).lastPathComponent) { model.bringPeekForward() }
                        .transition(.move(edge: .trailing).combined(with: .opacity))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .trailing)
            .animation(.snappy(duration: 0.25), value: behind)
        }
    }
}

/// What is left of a card sent behind the terminal: a small tab at the right edge; a click brings the card back.
private struct PeekHandle: View {
    let name: String
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            VStack(spacing: 7) {
                Image(systemName: "doc.richtext").font(.system(size: 12, weight: .medium))
                Image(systemName: "chevron.left").font(.system(size: 8.5, weight: .bold))
            }
            .foregroundStyle(hover ? Chrome.textPrimary : Chrome.textSecondary)
            .frame(width: 26, height: 70)
            .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(Color.ccxSurfaceTerminal))
            .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(Color.white.opacity(hover ? 0.2 : 0.1)))
            .shadow(color: .black.opacity(0.4), radius: 10, x: -3, y: 3)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help("Show \(name)")
        .accessibilityLabel("Show \(name)")
        .accessibilityIdentifier("peek.handle")
        .padding(.trailing, 6)
    }
}
