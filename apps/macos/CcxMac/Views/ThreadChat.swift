import SwiftUI

/// Only Main accepts replies. Questions and permission decisions still belong to the terminal.
struct ThreadChat: View {
    @Environment(AppModel.self) private var model
    @Environment(TerminalSettings.self) private var settings
    let thread: CcxThread

    var body: some View {
        let store = model.store
        let k = settings.chatScale
        let agent = model.chatAgent(for: thread)
        VStack(spacing: 0) {
            if let agent {
                HStack(spacing: 10) {
                    Button { model.showChat(thread) } label: {
                        Label("Back to Main", systemImage: "chevron.left")
                    }
                    .buttonStyle(.plain).foregroundStyle(Color.ccxTextLink)
                    Divider().frame(height: 14)
                    Text("Agent: \(agent.label)").fontWeight(.medium).lineLimit(1).help(agent.label)
                    Spacer(minLength: 0)
                }
                .font(.system(size: 12 * k)).padding(.horizontal, 14).frame(minHeight: 34)
                .background(Chrome.tabHover)
            }
            if let key = TranscriptKey(thread: thread, agent: agent) {
                ChatMessages(key: key).id(key)
            } else {
                Text("Waiting for the agent’s transcript…")
                    .foregroundStyle(Chrome.textTertiary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            let hasPermission = store.state.pendingPermission(forThread: thread.id) != nil
            if agent == nil {
                ChatComposer(draft: model.chatDraft(for: thread.id))
            }
            if let message = thread.chatWaitingMessage(hasPermission: hasPermission) {
                HStack(spacing: 8) {
                    Image(systemName: "hand.raised").foregroundStyle(Color.ccxStatusNeedsInputDot)
                    Text(message).font(.system(size: 12 * k, weight: .medium))
                    Spacer()
                    Button("Show Terminal") { model.toggleChat(thread) }.buttonStyle(SecondaryButtonStyle())
                }
                .padding(.horizontal, 14).padding(.vertical, 6)
                .background(Color.ccxStatusNeedsInputTint)
            }
        }
        .font(.system(size: 14 * k))
        .environment(\.chatScale, k)
        .foregroundStyle(Chrome.textPrimary)
        .background(Color.ccxSurfaceTerminal, in: .rect(cornerRadius: 10))
        .clipShape(.rect(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Chrome.hairline))
        .padding(.horizontal, 6).padding(.top, 2).padding(.bottom, 6)
    }
}

extension EnvironmentValues {
    /// The chat's text size over its 14 pt design size (⌘+ / ⌘− while a chat shows).
    @Entry var chatScale: CGFloat = 1
}

enum ChatLayout {
    /// The widest the messages and the composer get, at 14 pt: about 150 characters a line, room for tables and
    /// code. It grows with the text size, so ⌘+ keeps the same characters per line.
    static let maxWidth: CGFloat = 1100
}

extension TranscriptKey {
    /// A pending subagent has a tool call id but no transcript id yet. Never fetch Main on its behalf.
    init?(thread: CcxThread, agent: Agent?) {
        if let agent, agent.agentID?.isEmpty ?? true { return nil }
        self.init(threadId: thread.id, agentId: agent?.agentID)
    }
}

private struct ChatMessages: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    let key: TranscriptKey
    @State private var position: ChatPosition?
    @State private var firstShown: String?
    @State private var loadingOlder = false
    @FocusState private var focused: Bool

    var body: some View {
        let store = model.store
        let messages = store.transcript(threadId: key.threadId, agentId: key.agentId)
        let page = ChatPage(messages: messages, firstShown: firstShown)
        let shown = page.shown
        GeometryReader { viewport in
            let height = viewport.size.height
            ScrollViewReader { proxy in
                ScrollView {
                    // Measure this page exactly. Lazy height estimates can put the end of a long
                    // reply offscreen even when the reader is at the bottom.
                    VStack(alignment: .leading, spacing: 18) {
                        if page.earlier != nil || store.hasOlderTranscript(threadId: key.threadId, agentId: key.agentId) {
                            Button("Load earlier messages") {
                                if let earlier = page.earlier {
                                    firstShown = earlier
                                } else {
                                    loadingOlder = true
                                }
                            }
                            .buttonStyle(.plain).foregroundStyle(Color.ccxTextLink)
                            .frame(maxWidth: .infinity)
                            .disabled(loadingOlder)
                            .task(id: loadingOlder) {
                                guard loadingOlder else { return }
                                await store.loadOlderTranscript(threadId: key.threadId, agentId: key.agentId)
                                let loaded = store.transcript(threadId: key.threadId, agentId: key.agentId)
                                let updated = ChatPage(messages: loaded, firstShown: firstShown)
                                firstShown = updated.earlier ?? updated.shown.first?.id
                                loadingOlder = false
                            }
                        }
                        ForEach(shown) { item in
                            ChatRow(item: item).id(item.id)
                        }
                        if key.agentId == nil {
                            ChatWorkingLine(threadId: key.threadId)
                        }
                        Color.clear.frame(height: 1).id("chat-end")
                    }
                    .id("chat-start")
                    .textSelection(.enabled)
                    .frame(maxWidth: ChatLayout.maxWidth * k, alignment: .leading)
                    .padding(.horizontal, 24).padding(.top, 20)
                    .frame(maxWidth: .infinity)
                    .onGeometryChange(for: ChatPosition.self) { content in
                        ChatPosition(content: content.frame(in: .scrollView), viewport: height)
                    } action: { position = $0 }
                }
                .overlay {
                    if shown.isEmpty {
                        Text("No messages yet.").foregroundStyle(Chrome.textTertiary)
                    }
                }
                .focusable()
                .focusEffectDisabled()
                .focused($focused)
                .onKeyPress(.home) {
                    proxy.scrollTo("chat-start", anchor: .top)
                    return .handled
                }
                .onKeyPress(.end) {
                    proxy.scrollTo("chat-end", anchor: .bottom)
                    return .handled
                }
                .onAppear {
                    if model.activeThread?.id == key.threadId && !InputCapture.shared.isCaptured(in: model.window) { focused = true }
                    proxy.scrollTo("chat-end", anchor: .bottom)
                }
                .onChange(of: shown.first?.id, initial: true) { old, new in
                    firstShown = new
                    if let old, shown.contains(where: { $0.id == old }) {
                        proxy.scrollTo(old, anchor: .top)
                    }
                }
                .onChange(of: position) { old, new in
                    if let new, new.shouldFollow(from: old) {
                        proxy.scrollTo("chat-end", anchor: .bottom)
                    }
                }
            }
        }
        .task(id: store.connectionEpoch) {
            await store.loadTranscript(threadId: key.threadId, agentId: key.agentId)
        }
    }
}

/// The end of Main, as in the TUI: "✶ Ideating… 17s · ↓ 1.5k tokens" while Claude works, "✻ Brewed for 36s" after.
/// Not "Waiting for you": the bar under the chat already says when Claude needs the terminal.
private struct ChatWorkingLine: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    let threadId: String

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            if let thread = model.store.thread(threadId),
               let indicator = model.store.indicator(for: thread, now: ctx.date), indicator.phase != .waiting {
                WorkingLine(indicator: indicator, font: .system(size: 13 * k))
                    .accessibilityIdentifier("chat.working")
            }
        }
    }
}

/// Keep the first row stable as messages arrive. Reveal held rows before asking the store for another page.
struct ChatPage {
    let shown: ArraySlice<ChatItem>
    let earlier: String?

    init(messages: [TranscriptMessage], firstShown: String?) {
        let items = ChatItem.grouped(from: messages).filter {
            if case .turnActions = $0 { return false }
            return true
        }
        let limit = 60
        let start = firstShown.flatMap { id in items.firstIndex { $0.id == id } } ?? max(0, items.count - limit)
        shown = items[start...]
        earlier = start > 0 ? items[max(0, start - limit)].id : nil
    }
}

/// After an append or resize the bottom may already be offscreen. Use the position before layout
/// changed to decide whether to follow. Ordinary scrolling only changes the proximity to the end.
struct ChatPosition: Equatable {
    let contentHeight: CGFloat
    let viewport: CGFloat
    let atBottom: Bool

    init(content: CGRect, viewport: CGFloat) {
        contentHeight = content.height
        self.viewport = viewport
        atBottom = content.maxY <= viewport + 24
    }

    func shouldFollow(from previous: ChatPosition?) -> Bool {
        guard !atBottom else { return false }
        guard let previous else { return true }
        return previous.atBottom && (previous.contentHeight != contentHeight || previous.viewport != viewport)
    }
}

private struct ChatRow: View {
    @Environment(\.chatScale) private var k
    let item: ChatItem

    var body: some View {
        switch item {
        case .user(let m):
            Text(m.text ?? ((m.imageCount ?? 0) > 0 ? "Image" : ""))
                .lineSpacing(3)
                .padding(.horizontal, 14).padding(.vertical, 10)
                .background(Color.ccxChatUserBubble, in: .rect(cornerRadius: 16))
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.leading, 36)
        case .assistant(let m):
            ChatReply(message: m)
        case .activity(_, let items):
            Label(ChatItem.activityTitle(items), systemImage: "wrench.and.screwdriver")
                .font(.system(size: 12 * k)).foregroundStyle(Chrome.textTertiary).lineLimit(1)
        case .tool(let m, _), .sentFiles(let m):
            Label(ToolSummary.title(toolName: m.name ?? "Tool", input: m.inputValue), systemImage: "sparkle")
                .font(.system(size: 12 * k)).foregroundStyle(Chrome.textTertiary).lineLimit(1)
        case .boundary:
            HStack {
                Rectangle().fill(Chrome.hairline).frame(height: 1)
                Text("Context compacted").font(.system(size: 11 * k)).foregroundStyle(Chrome.textTertiary)
                Rectangle().fill(Chrome.hairline).frame(height: 1)
            }
        case .timestamp(_, let date):
            Text(date.formatted(date: .abbreviated, time: .shortened))
                .font(.system(size: 11 * k)).foregroundStyle(Chrome.textTertiary).frame(maxWidth: .infinity)
        case .note(let m):
            Text(m.noteText).font(.system(size: 12 * k)).foregroundStyle(Chrome.textTertiary)
        case .thinking, .orphanResult, .turnActions:
            // Grouped into activity, or replaced by a copy action per reply.
            EmptyView()
        }
    }
}

struct ChatReply: View {
    let message: TranscriptMessage
    var markdown: String { message.text ?? "" }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            MarkdownBody(markdown: markdown)
            ChatCopy(text: markdown, help: "Copy reply as Markdown")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Markdown drawn as in a chat reply (also the Markdown pane beside a terminal). Sized by `chatScale` around a
/// 14 pt body font set by the caller.
struct MarkdownBody: View {
    @Environment(\.chatScale) private var k
    let markdown: String

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(MarkdownCache.blocks(for: markdown)) { block in
                render(block.kind)
            }
        }
        .lineSpacing(3)
        .tint(Color.ccxTextLink)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func render(_ kind: MarkdownBlock.Kind) -> some View {
        switch kind {
        case .paragraph(let text):
            Text(text)
        case .heading(let level, let text):
            Text(text).font(.system(size: (level == 1 ? 21 : level == 2 ? 18 : 15) * k, weight: .semibold))
        case .list(let items):
            VStack(alignment: .leading, spacing: 5) {
                ForEach(items) { item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(item.marker).monospacedDigit().frame(minWidth: 14, alignment: .trailing)
                        Text(item.text)
                    }
                    .padding(.leading, CGFloat(item.depth) * 18)
                }
            }
        case .table(let table):
            MarkdownTableView(table: table)
        case .quote(let text, let source):
            HStack(alignment: .top) {
                Text(text).foregroundStyle(Chrome.textSecondary).frame(maxWidth: .infinity, alignment: .leading)
                ChatCopy(text: source, help: "Copy quote")
            }
            .padding(.leading, 12).padding(.vertical, 4)
            .overlay(alignment: .leading) { Capsule().fill(Color.ccxBorderStrong).frame(width: 3) }
        case .code(let language, let code):
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(language ?? "Code").font(.system(size: 11 * k)).foregroundStyle(Chrome.textTertiary)
                    Spacer()
                    ChatCopy(text: code, help: "Copy code")
                }
                Text(verbatim: code).font(.system(size: 13 * k, design: .monospaced))
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(Color.ccxChatWell, in: .rect(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Chrome.hairline))
        case .rule:
            Divider()
        }
    }
}

private struct ChatCopy: View {
    @Environment(\.chatScale) private var k
    let text: String
    let help: String
    @State private var copied = false

    var body: some View {
        Button {
            copy(text)
            copied = true
        } label: {
            Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                .font(.system(size: 11 * k, weight: .medium))
                .foregroundStyle(copied ? Color.ccxStatusDoneDot : Chrome.textSecondary)
                .frame(width: 62 * k, height: 18 * k, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(help)
        .accessibilityLabel(copied ? "Copied" : help)
        .task(id: copied) {
            guard copied else { return }
            try? await Task.sleep(for: .seconds(1.5))
            copied = false
        }
    }
}
