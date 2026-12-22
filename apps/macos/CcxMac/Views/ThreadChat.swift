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

/// The scrolling chat. Its body reads nothing that a message changes: it would hand the rows a new environment each time, and
/// every selectable text on screen then updates (`ChatColumn` changes instead).
private struct ChatMessages: View {
    @Environment(AppModel.self) private var model
    let key: TranscriptKey
    /// The newest page was asked for (it may have failed): only now can "No messages yet." be true.
    @State private var loaded = false
    @FocusState private var focused: Bool

    var body: some View {
        let store = model.store
        let feed = store.feed(key)
        GeometryReader { viewport in
            ScrollViewReader { proxy in
                ScrollView {
                    ChatColumn(key: key, feed: feed, viewport: viewport.size.height, proxy: proxy)
                        .textSelection(.enabled)
                }
                .overlay { if loaded { ChatEmpty(feed: feed) } }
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
            }
        }
        .task(id: store.connectionEpoch) {
            await store.loadTranscript(threadId: key.threadId, agentId: key.agentId)
            loaded = true
        }
        .onAppear { store.transcriptShown(key) }
        .onDisappear { store.transcriptHidden(key) }
    }
}

private struct ChatEmpty: View {
    let feed: TranscriptFeed

    var body: some View {
        if feed.rows.isEmpty {
            Text("No messages yet.").foregroundStyle(Chrome.textTertiary)
        }
    }
}

/// The rows on show, and which: the newest ones until the reader asks for more. Follows the end while the reader is there.
private struct ChatColumn: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let key: TranscriptKey
    let feed: TranscriptFeed
    let viewport: CGFloat
    let proxy: ScrollViewProxy
    @State private var firstShown: String?
    /// Rows the reader asked for (Load earlier messages): the chat never shows fewer.
    @State private var wanted = ChatPage.limit
    /// Load earlier messages is at work: it reveals rows already held, else a fetched page, once their long replies are parsed.
    @State private var loadingOlder = false
    @State private var scroll = ScrollState()

    /// Where the reader is. Not observed: it changes with every row's height, and nothing is drawn from it.
    @MainActor private final class ScrollState {
        var position: ChatPosition?
        /// The glide to the end now running (they are counted: a newer one takes over).
        var glide: Int?
        var glides = 0
        /// The newest row drawn so far: rows behind it have just arrived.
        var newest: String?
    }

    var body: some View {
        let page = ChatPage(rows: feed.rows, firstShown: firstShown, wanted: wanted, following: scroll.position?.atBottom == true || scroll.glide != nil)
        let shown = page.shown
        let arrived = ChatPage.arrived(shown, after: scroll.newest)
        // Measure this page exactly. Lazy height estimates can put the end of a long
        // reply offscreen even when the reader is at the bottom.
        VStack(alignment: .leading, spacing: 18) {
            if page.earlier != nil || feed.hasOlder {
                Button("Load earlier messages") { loadingOlder = true }
                    .buttonStyle(.plain).foregroundStyle(Color.ccxTextLink)
                    .frame(maxWidth: .infinity)
                    .disabled(loadingOlder)
                    .task(id: loadingOlder) {
                        if loadingOlder { await showEarlier() }
                    }
            }
            ForEach(shown) { row in
                ChatRow(row: row)
                    .modifier(FadeIn(isOn: arrived.contains(row.id) && !reduceMotion))
                    .id(row.id)
            }
            if key.agentId == nil {
                ChatWorkingLine(threadId: key.threadId)
            }
            Color.clear.frame(height: 1).id("chat-end")
        }
        .id("chat-start")
        .frame(maxWidth: ChatLayout.maxWidth * k, alignment: .leading)
        .padding(.horizontal, 24).padding(.top, 20)
        .frame(maxWidth: .infinity)
        .onGeometryChange(for: ChatPosition.self) { [viewport] content in
            ChatPosition(content: content.frame(in: .scrollView), viewport: viewport)
        } action: { new in
            let old = scroll.position
            scroll.position = new
            // Scrolled up while the chat glides down: the reader takes over.
            if let old, new.isScrolledUp(from: old) { scroll.glide = nil }
            guard new.shouldFollow(from: old, gliding: scroll.glide != nil) else { return }
            if old != nil, !reduceMotion, new.isNearEnd { glideToEnd() } else {
                scroll.glide = nil
                proxy.scrollTo("chat-end", anchor: .bottom)
            }
        }
        .onChange(of: shown.last?.id, initial: true) { _, new in scroll.newest = new }
        .onChange(of: shown.first?.id, initial: true) { old, new in
            firstShown = new
            if let old, shown.contains(where: { $0.id == old }) {
                proxy.scrollTo(old, anchor: .top)
            }
        }
    }

    private func glideToEnd() {
        scroll.glides += 1
        let id = scroll.glides
        scroll.glide = id
        withAnimation(.smooth(duration: 0.25)) {
            proxy.scrollTo("chat-end", anchor: .bottom)
        } completion: {
            if scroll.glide == id { scroll.glide = nil }
        }
    }

    private func showEarlier() async {
        let before = ChatPage(rows: feed.rows, firstShown: firstShown)
        if before.earlier == nil {
            await model.store.loadOlderTranscript(threadId: key.threadId, agentId: key.agentId)
            // A page in front can take the first row away (its timestamp, the group it began).
            firstShown = before.shown.first { row in feed.rows.contains { $0.id == row.id } }?.id
        }
        let updated = ChatPage(rows: feed.rows, firstShown: firstShown)
        let next = ChatPage(rows: feed.rows, firstShown: updated.earlier ?? updated.shown.first?.id)
        await next.prepare()
        wanted = max(wanted, next.shown.count)
        firstShown = next.shown.first?.id
        loadingOlder = false
    }
}

/// The end of Main, as in the TUI: "✶ Ideating… 17s · ↓ 1.5k tokens" while Claude works, "✻ Brewed for 36s" after.
/// Not "Waiting for you": the bar under the chat already says when Claude needs the terminal.
private struct ChatWorkingLine: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    let threadId: String

    var body: some View {
        TimelineView(.aligned(every: 1)) { ctx in
            if let thread = model.store.thread(threadId),
               let indicator = model.store.indicator(for: thread, now: ctx.date), indicator.phase != .waiting {
                WorkingLine(indicator: indicator, size: 13 * k)
                    .accessibilityIdentifier("chat.working")
            }
        }
    }
}

/// Keep the first row stable as messages arrive. Reveal held rows before asking the store for another page.
struct ChatPage {
    static let limit = 60
    /// How many rows more than wanted a followed chat grows by before it lets the oldest go.
    static let slack = 20
    let shown: ArraySlice<ChatRowBox>
    let earlier: String?

    /// `following`: the reader is at the end, where rows far above are out of sight. They are let go once `slack` more than
    /// `wanted` are shown, so a chat left open does not grow (and lay out) for hours.
    init(rows: [ChatRowBox], firstShown: String?, wanted: Int = limit, following: Bool = false) {
        // From the end: the first shown row is near it, not near the start of a long transcript.
        var start = firstShown.flatMap { id in rows.lastIndex { $0.id == id } } ?? max(0, rows.count - Self.limit)
        if following, rows.count - start > wanted + Self.slack { start = rows.count - wanted }
        shown = rows[start...]
        earlier = start > 0 ? rows[max(0, start - Self.limit)].id : nil
    }

    /// The rows behind `newest`, the last one drawn so far. None when it is gone (another session) or nothing was drawn yet.
    static func arrived(_ shown: ArraySlice<ChatRowBox>, after newest: String?) -> Set<String> {
        guard let newest, newest != shown.last?.id, let i = shown.lastIndex(where: { $0.id == newest }) else { return [] }
        return Set(shown[(i + 1)...].map(\.id))
    }

    /// Parses the long replies shown first, off the main actor.
    func prepare() async {
        await MarkdownCache.prepareOffMain(shown.prefix(Self.limit).compactMap { if case .assistant(let m) = $0.item { m } else { nil } })
    }
}

/// After an append or resize the bottom may already be offscreen. Use the position before layout
/// changed to decide whether to follow. Ordinary scrolling only changes the proximity to the end.
struct ChatPosition: Equatable {
    let contentHeight: CGFloat
    let viewport: CGFloat
    /// How much of the content is below the viewport.
    let below: CGFloat
    var atBottom: Bool { below <= 24 }
    /// Close enough to glide to the end; from further away (a page was loaded) the chat jumps.
    var isNearEnd: Bool { below <= viewport }

    init(content: CGRect, viewport: CGFloat) {
        contentHeight = content.height
        self.viewport = viewport
        below = content.maxY - viewport
    }

    /// `gliding`: the chat is on its way to the end, so it counts as there.
    func shouldFollow(from previous: ChatPosition?, gliding: Bool = false) -> Bool {
        guard !atBottom else { return false }
        guard let previous else { return true }
        return (previous.atBottom || gliding) && isResized(from: previous)
    }

    func isScrolledUp(from previous: ChatPosition) -> Bool {
        !isResized(from: previous) && below > previous.below + 0.5
    }

    private func isResized(from previous: ChatPosition) -> Bool {
        previous.contentHeight != contentHeight || previous.viewport != viewport
    }
}

/// A row that arrives while the chat is open fades in. Decided when the row first appears.
private struct FadeIn: ViewModifier {
    @State private var opacity: Double

    init(isOn: Bool) { _opacity = State(initialValue: isOn ? 0 : 1) }

    func body(content: Content) -> some View {
        content.opacity(opacity).onAppear {
            if opacity < 1 { withAnimation(.easeOut(duration: 0.2)) { opacity = 1 } }
        }
    }
}

private struct ChatRow: View {
    @Environment(\.chatScale) private var k
    /// A box: SwiftUI skips a row whose box is the same one.
    let row: ChatRowBox

    var body: some View {
        switch row.item {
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
