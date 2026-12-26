import SwiftUI

/// A thread as a conversation: Main, where you answer, or one of its agents, to read. Questions other than permissions
/// and trust still belong to the terminal.
struct ThreadChat: View {
    @Environment(AppModel.self) private var model
    @Environment(TerminalSettings.self) private var settings
    let thread: CcxThread

    var body: some View {
        let store = model.store
        let k = settings.chatScale
        let agent = model.chatAgent(for: thread)
        let earlier = model.earlierSession(for: thread)
        VStack(spacing: 0) {
            if let agent {
                bar(back: "Back to Main", title: "Agent: \(agent.label)", scale: k)
            } else if let earlier {
                bar(back: "Back to \(thread.agentName)",
                    title: "Earlier conversation with \(CodingAgent.name(store.state.session(earlier)?.agent))", scale: k)
            }
            if let earlier, agent == nil {
                let key = TranscriptKey(threadId: thread.id, agentId: nil, sessionId: earlier)
                ChatMessages(key: key).id(key)
            } else if let key = TranscriptKey(thread: thread, agent: agent) {
                ChatMessages(key: key).id(key)
            } else {
                Text("Waiting for the agent’s transcript…")
                    .foregroundStyle(Chrome.textTertiary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            VStack(spacing: 0) {
                ThreadBanners(thread: thread)
                if thread.waitsInTerminal(hasPermission: store.state.pendingPermission(forThread: thread.id) != nil) {
                    Banner(symbol: "hand.raised", tint: .ccxStatusNeedsInputDot, title: "\(thread.agentName) is waiting for you") {
                        Button("Show Terminal") { model.showTerminal(thread.id) }.buttonStyle(SecondaryButtonStyle())
                    }
                    .padding(.horizontal, 10).padding(.top, 8)
                }
            }
            // The banners' own margin is inside the column's.
            .padding(.horizontal, -10)
            .chatColumn()
            if agent == nil, earlier == nil { ChatComposer(draft: model.chatDraft(for: thread.id)) }
        }
        .font(.system(size: 14 * k))
        .environment(\.chatScale, k)
        .foregroundStyle(Chrome.textPrimary)
        .background(Color.ccxSurfaceTerminal, in: .rect(cornerRadius: 10))
        .clipShape(.rect(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Chrome.hairline))
        .padding(.horizontal, 6).padding(.top, 2).padding(.bottom, 6)
    }

    /// Over a chat that is only to read: the way back, and what it is.
    private func bar(back: String, title: String, scale k: CGFloat) -> some View {
        HStack(spacing: 10) {
            Button { model.showChat(thread) } label: { Label(back, systemImage: "chevron.left") }
                .buttonStyle(.plain).foregroundStyle(Color.ccxTextLink).fixedSize()
                .accessibilityIdentifier("chat.back")
            Divider().frame(height: 14)
            Text(title).fontWeight(.medium).lineLimit(1).help(title)
            Spacer(minLength: 0)
        }
        .font(.system(size: 12 * k)).padding(.horizontal, 14).frame(minHeight: 34)
        .background(Chrome.tabHover)
    }
}

extension EnvironmentValues {
    /// The chat's text size over its 14 pt design size (⌘+ / ⌘− while a chat shows).
    @Entry var chatScale: CGFloat = 1
}

extension View {
    /// The one centred column of the messages and the composer: about 100 characters a line at 14 pt. It grows with the
    /// text size, so ⌘+ keeps them; what is wider (a table) scrolls sideways.
    func chatColumn() -> some View { modifier(ChatColumnWidth()) }
}

private struct ChatColumnWidth: ViewModifier {
    @Environment(\.chatScale) private var k

    func body(content: Content) -> some View {
        content.frame(maxWidth: 760 * k).padding(.horizontal, 24).frame(maxWidth: .infinity)
    }
}

/// Where the reader is, for the button that leads back to the end and the rows that open.
@MainActor
@Observable
final class ChatEnd {
    /// Scrolled up, away from the end.
    var isAway = false
    /// Something arrived there meanwhile.
    var hasNews = false
    /// Requests to go there.
    var requests = 0
    @ObservationIgnored private var opened = Date.distantPast

    /// A row is opening under the pointer: the chat grows without following its end.
    func rowOpens() { opened = .now }
    var isOpening: Bool { Date.now.timeIntervalSince(opened) < 0.4 }
}

extension TranscriptKey {
    /// A pending subagent has a tool call id but no transcript id yet. Never fetch Main on its behalf.
    init?(thread: CcxThread, agent: Agent?) {
        if let agent, agent.agentID?.isEmpty ?? true { return nil }
        self.init(threadId: thread.id, agentId: agent?.agentID)
    }
}

/// Which keys go from the messages to the composer: the ones that write something. Space scrolls.
enum ChatTyping {
    static func redirects(characters: String, modifiers: EventModifiers) -> Bool {
        guard modifiers.isSubset(of: [.shift, .capsLock]), characters.count == 1, let c = characters.first else { return false }
        return c.isLetter || c.isNumber || c.isPunctuation || c.isSymbol
    }
}

/// The scrolling chat. Its body reads nothing that a message changes: it would hand the rows a new environment each time, and
/// every selectable text on screen then updates (`ChatColumn` changes instead).
private struct ChatMessages: View {
    @Environment(AppModel.self) private var model
    let key: TranscriptKey
    @State private var attempt = 0
    @State private var end = ChatEnd()
    @FocusState private var focused: Bool

    var body: some View {
        let store = model.store
        let feed = store.feed(key)
        GeometryReader { viewport in
            ScrollViewReader { proxy in
                ScrollView {
                    ChatColumn(key: key, feed: feed, viewport: viewport.size.height, proxy: proxy, end: end)
                        .textSelection(.enabled)
                }
                .environment(end)
                .environment(\.openURL, OpenURLAction { [model] in model.openChatLink($0, threadId: key.threadId) })
                .overlay(alignment: .bottom) { ChatEndPill(end: end) }
                .overlay {
                    ChatEmpty(key: key, feed: feed) { attempt += 1 }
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
                .onKeyPress(.escape, phases: .down) { _ in
                    key.isMain && model.chatDraft(for: key.threadId).escape(in: model) ? .handled : .ignored
                }
                .onKeyPress(phases: .down) { press in
                    guard key.isMain, ChatTyping.redirects(characters: press.characters, modifiers: press.modifiers),
                          !InputCapture.shared.isCaptured(in: model.window), let event = NSApp.currentEvent, event.type == .keyDown,
                          model.chatDraft(for: key.threadId).type(event) else { return .ignored }
                    return .handled
                }
                .onAppear {
                    // Main's composer takes the keyboard; a chat that is only to read has none.
                    if !key.isMain && model.activeThread?.id == key.threadId && !InputCapture.shared.isCaptured(in: model.window) { focused = true }
                    proxy.scrollTo("chat-end", anchor: .bottom)
                }
            }
        }
        .task(id: [store.connectionEpoch, attempt]) {
            await store.loadTranscript(key)
        }
        .onAppear { store.transcriptShown(key) }
        .onDisappear { store.transcriptHidden(key) }
    }
}

/// Hands the chat's scroll view to its glide. A scroll bar with a track of its own (a mouse is connected) would push the
/// messages out of line with the composer: this one lies over them.
private struct ScrollProbe: NSViewRepresentable {
    let glide: ChatGlide

    final class Probe: NSView {
        var glide: ChatGlide?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            enclosingScrollView?.scrollerStyle = .overlay
            glide?.view = enclosingScrollView
        }
    }

    func makeNSView(context: Context) -> Probe {
        let view = Probe()
        view.glide = glide
        return view
    }

    func updateNSView(_ view: Probe, context: Context) { view.enclosingScrollView?.scrollerStyle = .overlay }
}

/// A short glide to the end. The end moves while messages arrive and rows above are let go; SwiftUI's animated `scrollTo`
/// goes to where it was, and pulls back a reader who scrolls up meanwhile.
@MainActor
final class ChatGlide {
    weak var view: NSScrollView?
    private var task: Task<Void, Never>?
    var isRunning: Bool { task != nil }
    /// Sent to the end, and not seen there yet: what arrives meanwhile is followed too.
    var isHeading = false
    /// Now, also when the reader scrolled since the last layout.
    var isAtEnd: Bool {
        guard let view, let document = view.documentView else { return false }
        return document.frame.height - view.contentView.bounds.maxY <= 24
    }

    func stop() {
        task?.cancel()
        task = nil
    }

    /// Rows are being added above.
    private(set) var isAdding = false

    /// Adds rows above and lays them out; when this returns the reader, or the end, is where it was in the window. Moved here
    /// and not by SwiftUI: a scroll it is asked for can come late, over one of the reader's own.
    func add(_ rows: () -> Void) {
        guard let view, let document = view.documentView else { return rows() }
        let before = document.frame.height, top = top
        isAdding = true
        rows()
        for _ in 0..<6 where document.frame.height == before { view.window?.contentView?.layoutSubtreeIfNeeded() }
        view.contentView.scroll(to: NSPoint(x: 0, y: top + document.frame.height - before))
        view.reflectScrolledClipView(view.contentView)
        isAdding = false
        isHeading = false
    }

    var height: CGFloat { view?.documentView?.frame.height ?? 0 }
    var top: CGFloat { view?.contentView.bounds.minY ?? 0 }

    /// False: there is no scroll view to move.
    func start() -> Bool {
        guard let view, let document = view.documentView else { return false }
        stop()
        let clip = view.contentView, begin = Date.now
        func end() -> CGFloat { max(0, document.frame.height - clip.bounds.height) }
        let distance = end() - clip.bounds.minY
        var last = clip.bounds.minY, height = document.frame.height
        task = Task { [weak self] in
            var t = 0.0
            while t < 1 {
                try? await Task.sleep(for: .milliseconds(8))
                if Task.isCancelled { return }
                // Higher than it was put: the reader takes over. Not when the rows changed: letting old ones go moves it too.
                if document.frame.height == height, clip.bounds.minY < min(last, end()) - 0.5 {
                    self?.isHeading = false
                    break
                }
                height = document.frame.height
                t = min(1, Date.now.timeIntervalSince(begin) / 0.25)
                last = max(0, end() - distance * pow(1 - t, 3))
                clip.scroll(to: NSPoint(x: 0, y: last))
                view.reflectScrolledClipView(clip)
            }
            self?.task = nil
        }
        return true
    }
}

private struct ChatEndPill: View {
    @Environment(\.chatScale) private var k
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let end: ChatEnd

    var body: some View {
        ZStack {
            if end.isAway {
                Button { end.requests += 1 } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.down").font(.system(size: 10 * k, weight: .semibold))
                        Text(end.hasNews ? "New messages" : "Scroll to end").font(.system(size: 12 * k, weight: .medium))
                    }
                    .foregroundStyle(end.hasNews ? Color.ccxTextLink : Chrome.textSecondary)
                    .padding(.horizontal, 12).frame(height: 28 * k)
                    .background(Color.ccxSurfaceRaised, in: Capsule())
                    .overlay(Capsule().strokeBorder(Chrome.hairline))
                    .shadow(color: .black.opacity(0.3), radius: 8, y: 2)
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .help("Go to the latest message (End)")
                .accessibilityIdentifier("chat.scrollToBottom")
                .transition(.opacity)
            }
        }
        .padding(.bottom, 6)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: end.isAway)
    }
}

/// What a chat without rows shows.
private struct ChatEmpty: View {
    @Environment(AppModel.self) private var model
    let key: TranscriptKey
    let feed: TranscriptFeed
    let retry: () -> Void
    @State private var slow = false

    var body: some View {
        if feed.rows.isEmpty, feed.queued.isEmpty, feed.load == .loaded, key.isMain, let thread = model.store.thread(key.threadId),
           let handoff = thread.handoff, handoff.to == thread.agentId {
            // The agent that took over has said nothing yet; what came before is one click away.
            VStack(spacing: 14) {
                HStack(spacing: 8) {
                    if thread.isHandingOver { ProgressView().controlSize(.small) }
                    Text(thread.isHandingOver ? "Handing over to \(thread.agentName)…" : "No messages yet.").foregroundStyle(Chrome.textTertiary)
                }
                EarlierLink(threadId: thread.id, session: handoff.sessionID, agent: CodingAgent.name(handoff.from))
            }
            .accessibilityIdentifier("chat.handedOver")
        } else if feed.rows.isEmpty, feed.queued.isEmpty {
            switch feed.load {
            case .loading:
                // Most pages arrive at once: no flash of a spinner.
                ProgressView().controlSize(.small).opacity(slow ? 1 : 0)
                    .task {
                        slow = false
                        try? await Task.sleep(for: .milliseconds(400))
                        if !Task.isCancelled { slow = true }
                    }
            case .loaded:
                Text("No messages yet.").foregroundStyle(Chrome.textTertiary)
            case .failed:
                VStack(spacing: 10) {
                    Text("Couldn't load the messages.").foregroundStyle(Chrome.textTertiary)
                    Button("Try Again", action: retry).buttonStyle(SecondaryButtonStyle())
                }
            }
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
    let end: ChatEnd
    @State private var firstShown: String?
    /// Rows the reader asked for (Load earlier messages): the chat never shows fewer.
    @State private var wanted = ChatPage.limit
    /// Load earlier messages is at work: it reveals rows already held, else a fetched page, once their long replies are parsed.
    @State private var loadingOlder = false
    /// Finished turns whose work the reader unfolded.
    @State private var folds = OpenFolds()
    /// A turn that ended while the reader was further up in it folds when they are back at the end.
    @State private var lastTurnOpen = false
    @State private var scroll = ScrollState()

    /// Where the reader is. Not observed: it changes with every row's height, and nothing is drawn from it.
    @MainActor private final class ScrollState {
        var position: ChatPosition?
        let glide = ChatGlide()
        /// The newest row drawn so far: rows behind it have just arrived.
        var newest: String?
        /// Rows added above the ones it opened with: the first one, and the height with them. SwiftUI may tell of them only
        /// after the reader has scrolled on.
        var added: (first: String, height: CGFloat, isSeen: Bool)?
    }

    /// An agent's transcript is one turn: it stays as it is.
    private var isWorking: Bool {
        guard key.sessionId == nil else { return false }
        let store = model.store, status = store.thread(key.threadId)?.status
        return key.agentId != nil || status == .working || status == .needsInput || store.state.activity(key.threadId)?.state == .working
    }

    private var rows: [ChatRowBox] { TurnFold.rows(feed.rows, working: isWorking || lastTurnOpen, open: folds.ids) }

    var body: some View {
        let working = isWorking
        let page = ChatPage(rows: rows, firstShown: firstShown, wanted: wanted, following: scroll.position?.atBottom == true || scroll.glide.isRunning,
                            height: viewport / k)
        let shown = page.shown
        let arrived = ChatPage.arrived(shown, after: scroll.newest)
        let answers = ChatPage.answers(shown, working: working)
        let gaps = ChatPage.gaps(shown, answers: answers)
        let limit = key.isMain && !working ? ChatPage.endingError(shown) : nil
        // Measure this page exactly. Lazy height estimates can put the end of a long
        // reply offscreen even when the reader is at the bottom.
        VStack(alignment: .leading, spacing: ChatPage.gap * k) {
            if page.earlier != nil || feed.hasOlder {
                Button("Load earlier messages") { loadingOlder = true }
                    .buttonStyle(.plain).foregroundStyle(Color.ccxTextLink).font(.system(size: 12 * k))
                    .frame(maxWidth: .infinity)
                    .disabled(loadingOlder)
                    .task(id: loadingOlder) {
                        if loadingOlder { await showEarlier() }
                    }
            }
            ForEach(shown) { row in
                ChatRow(row: row, key: key, folds: folds, isAnswer: answers.contains(row.id), isLastWord: row.id == limit)
                    .modifier(FadeIn(isOn: arrived.contains(row.id) && !feed.isSettledLive(row) && !reduceMotion))
                    .padding(.top, (gaps[row.id] ?? 0) * k)
                    .id(row.id)
            }
            if key.isMain {
                ChatLiveReply(feed: feed)
                ChatWorkingLine(threadId: key.threadId)
                ChatQueue(draft: model.chatDraft(for: key.threadId), feed: feed)
            }
            Color.clear.frame(height: 8).id("chat-end")
        }
        .id("chat-start")
        .padding(.top, 20)
        .chatColumn()
        .background(ScrollProbe(glide: scroll.glide))
        .onGeometryChange(for: ChatPosition.self) { [viewport, k] content in
            ChatPosition(content: content.frame(in: .scrollView), viewport: viewport, scale: k)
        } action: { new in
            let old = scroll.position
            scroll.position = new
            if new.atBottom {
                if end.isAway { end.isAway = false }
                if lastTurnOpen, !isWorking { lastTurnOpen = false }
            }
            let heading = scroll.glide.isRunning || scroll.glide.isHeading
            if !scroll.glide.isRunning { scroll.glide.isHeading = false }
            let isAdded = new.contentHeight == scroll.added?.height && new.viewport == old?.viewport
            // Once told of, the same height later on comes from something else (the pane got narrower again). Not before: heights
            // from on the way there may be told of first.
            if isAdded { scroll.added?.isSeen = true } else if scroll.added?.isSeen == true { scroll.added = nil }
            guard !end.isOpening, !isAdded, !scroll.glide.isAdding, new.shouldFollow(from: old, gliding: heading) else {
                if new.isFarFromEnd, !scroll.glide.isRunning, !end.isAway {
                    end.hasNews = false
                    end.isAway = true
                }
                return
            }
            // A chat just opened is at its end at once.
            goToEnd(gliding: scroll.newest != nil && old.map(new.hasNewContent) == true)
        }
        .onChange(of: key.isMain ? model.chatDraft(for: key.threadId).sent : 0) { goToEnd(gliding: true) }
        .onChange(of: end.requests) { goToEnd(gliding: true) }
        .onChange(of: key.agentId == nil && working, initial: true) { _, working in
            lastTurnOpen = working || (lastTurnOpen && scroll.position?.atBottom == false)
        }
        .onChange(of: shown.last?.id, initial: true) { _, new in
            if scroll.newest != nil, end.isAway { end.hasNews = true }
            scroll.newest = new
        }
        .onChange(of: shown.first?.id, initial: true) { old, new in
            firstShown = new
            if scroll.added?.first != new, let old, shown.contains(where: { $0.id == old }) {
                proxy.scrollTo(old, anchor: .top)
            }
        }
        .task(id: page.earlier != nil && shown.count < ChatPage.limit) { await fill() }
    }

    /// Building a whole page of rows at once held up every switch between chats: it opens with what fills the window and
    /// gets the rest a few rows at a time, out of sight above. What the reader looks at stays where it is.
    private func fill() async {
        try? await Task.sleep(for: .milliseconds(150))
        while !Task.isCancelled, !loadingOlder, scroll.glide.view != nil {
            let rows = rows
            let page = ChatPage(rows: rows, firstShown: firstShown)
            guard page.earlier != nil, page.shown.count < ChatPage.limit else { return }
            if !scroll.glide.isAtEnd {
                let top = scroll.glide.top
                // Never under a hand that scrolls.
                try? await Task.sleep(for: .milliseconds(200))
                if Task.isCancelled { return }
                if scroll.glide.top != top { continue }
            }
            let first = rows[max(0, page.shown.startIndex - ChatPage.step)].id
            scroll.added = (first, .nan, false)
            // All of it in one go: a scroll of the reader hardly falls in between.
            scroll.glide.add { firstShown = first }
            scroll.added?.height = scroll.glide.height
            try? await Task.sleep(for: .milliseconds(24))
        }
    }

    /// Glides only a short way and never under Reduce Motion; otherwise it is there at once.
    private func goToEnd(gliding: Bool) {
        scroll.glide.isHeading = true
        if gliding, !reduceMotion, scroll.glide.isRunning || scroll.position?.isNearEnd == true, scroll.glide.start() { return }
        scroll.glide.stop()
        proxy.scrollTo("chat-end", anchor: .bottom)
    }

    private func showEarlier() async {
        let before = ChatPage(rows: rows, firstShown: firstShown)
        if before.earlier == nil {
            // A page can vanish whole into the fold at the top: on to one that shows.
            var cursor: String?
            repeat {
                cursor = feed.olderCursor
                await model.store.loadOlderTranscript(key)
            } while feed.hasOlder && feed.olderCursor != cursor && rows.first?.id == before.shown.first?.id
            // A page in front can take the first row away (its timestamp, the group it began).
            firstShown = before.shown.first { [rows] row in rows.contains { $0.id == row.id } }?.id
        }
        let updated = ChatPage(rows: rows, firstShown: firstShown)
        let next = ChatPage(rows: rows, firstShown: updated.earlier ?? updated.shown.first?.id)
        await next.prepare()
        wanted = max(wanted, next.shown.count)
        firstShown = next.shown.first?.id
        loadingOlder = false
    }
}

/// "Working for 3m 22s" at the end of Main while Claude works. Not "Waiting for you": the banner under the chat says that.
private struct ChatWorkingLine: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    let threadId: String

    private func indicator(_ now: Date) -> WorkingIndicator? {
        model.store.thread(threadId).flatMap { model.store.indicator(for: $0, now: now) }.flatMap { $0.phase == .working ? $0 : nil }
    }

    var body: some View {
        // No clock runs in a chat at rest.
        if indicator(.now) != nil {
            TimelineView(.aligned(every: 1)) { ctx in
                if let now = indicator(ctx.date) {
                    HStack(spacing: 7) {
                        SpinnerGlyph(size: 13 * k).frame(width: 15 * k)
                        Text((now.verb.hasPrefix("Compacting") ? "Compacting" : "Working") + " for " + Format.elapsed(now.elapsed))
                            .font(.system(size: 13 * k)).monospacedDigit().foregroundStyle(Color.ccxChatWorking)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("chat.working")
                }
            }
        }
    }
}

/// What was sent while Claude works and waits in Claude Code's queue. One action for all: a stopped turn reads the whole queue.
private struct ChatQueue: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    let draft: ChatDraft
    let feed: TranscriptFeed

    var body: some View {
        if !feed.queued.isEmpty {
            VStack(alignment: .trailing, spacing: 8) {
                ForEach(feed.queued) { UserBubble(text: $0.text).opacity(0.55) }
                HStack(spacing: 10) {
                    Label(feed.queued.count == 1 ? "Queued" : "\(feed.queued.count) queued", systemImage: "clock")
                        .foregroundStyle(Chrome.textTertiary)
                    if draft.canStop(in: model) {
                        Button("Send now") { draft.stop(in: model) }
                            .buttonStyle(.plain).foregroundStyle(Color.ccxTextLink)
                            .disabled(draft.stopping)
                            .help("Stop what \(model.store.thread(draft.threadId)?.agentName ?? CodingAgent.name(nil)) is doing, so it reads this now")
                            .accessibilityIdentifier("chat.sendNow")
                    }
                }
                .font(.system(size: 12 * k)).padding(.trailing, 4)
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("chat.queued")
        }
    }
}

private extension ChatRowBox {
    /// About how high it is at least, at the 14 pt design size. Not measured: that is what takes the time.
    var leastHeight: CGFloat {
        let text: String? = switch item {
        case .assistant(let m): m.text
        // A long one shows its start only.
        case .user(let m): m.text.map { String($0.prefix(800)) }
        default: nil
        }
        return 24 + CGFloat((text?.utf8.count ?? 0) / 130) * 22
    }
}

/// Keep the first row stable as messages arrive. Reveal held rows before asking the store for another page.
struct ChatPage {
    static let limit = 60
    /// How many rows more than wanted a followed chat grows by before it lets the oldest go.
    static let slack = 20
    /// How many rows a chat that just opened gets at a time.
    static let step = 4
    let shown: ArraySlice<ChatRowBox>
    let earlier: String?

    /// `following`: the reader is at the end, where rows far above are out of sight. They are let go once `slack` more than
    /// `wanted` are shown, so a chat left open does not grow (and lay out) for hours.
    /// `height`: what a chat that just opened has to fill, at the 14 pt design size.
    init(rows: [ChatRowBox], firstShown: String?, wanted: Int = limit, following: Bool = false, height: CGFloat = .infinity) {
        // From the end: the first shown row is near it, not near the start of a long transcript.
        var start = firstShown.flatMap { id in rows.lastIndex { $0.id == id } } ?? Self.opening(rows, height: height)
        if following, rows.count - start > wanted + Self.slack { start = rows.count - wanted }
        shown = rows[start...]
        earlier = start > 0 ? rows[max(0, start - Self.limit)].id : nil
    }

    /// The first row a chat opens with: enough for a window and a half, by a low guess of their heights.
    static func opening(_ rows: [ChatRowBox], height: CGFloat) -> Int {
        let first = max(0, rows.count - limit)
        var start = rows.count, filled: CGFloat = 0
        while start > first, filled < height * 1.5 || rows.count - start < 8 {
            start -= 1
            filled += rows[start].leastHeight
        }
        return start
    }

    /// The rows behind `newest`, the last one drawn so far. None when it is gone (another session) or nothing was drawn yet.
    static func arrived(_ shown: ArraySlice<ChatRowBox>, after newest: String?) -> Set<String> {
        guard let newest, newest != shown.last?.id, let i = shown.lastIndex(where: { $0.id == newest }) else { return [] }
        return Set(shown[(i + 1)...].map(\.id))
    }

    /// The space between rows. A reply's Copy lies in it.
    static let gap: CGFloat = 20

    /// Your messages begin something: more space above them. Lines of work that follow each other stay together.
    static func gaps(_ shown: ArraySlice<ChatRowBox>, answers: Set<String> = []) -> [String: CGFloat] {
        var out: [String: CGFloat] = [:]
        for (above, row) in zip(shown, shown.dropFirst()) {
            if case .timestamp = above.item { continue }
            if case .timestamp = row.item { out[row.id] = 16 }
            if row.role == .user { out[row.id] = 16 }
            if above.item.isActivityLine, row.item.isActivityLine { out[row.id] = -12 }
            // Its Copy stays in view.
            if answers.contains(above.id), row.item.isActivityLine { out[row.id] = 12 }
        }
        return out
    }

    /// The error the conversation ended with, if nothing came after it.
    static func endingError(_ shown: ArraySlice<ChatRowBox>) -> String? {
        shown.last { $0.role != .other }.flatMap { $0.role == .error ? $0.id : nil }
    }

    /// The last reply of each finished turn: the ones to copy.
    static func answers(_ shown: ArraySlice<ChatRowBox>, working: Bool) -> Set<String> {
        var out: Set<String> = [], open = !working
        for row in shown.reversed() {
            switch row.role {
            case .user: open = true
            case .reply where open:
                out.insert(row.id)
                open = false
            default: break
            }
        }
        return out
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
    let width: CGFloat
    let viewport: CGFloat
    /// The text size: it changes the height too.
    let scale: CGFloat
    /// How much of the content is below the viewport.
    let below: CGFloat
    var atBottom: Bool { below <= 24 }
    /// Far enough to need a way back.
    var isFarFromEnd: Bool { below > 160 }
    /// Close enough to glide to the end; from further away (a page was loaded) the chat jumps.
    var isNearEnd: Bool { below <= viewport }

    init(content: CGRect, viewport: CGFloat, scale: CGFloat = 1) {
        contentHeight = content.height
        width = content.width
        self.viewport = viewport
        self.scale = scale
        below = content.maxY - viewport
    }

    /// `gliding`: the chat is on its way to the end, so it counts as there.
    func shouldFollow(from previous: ChatPosition?, gliding: Bool = false) -> Bool {
        guard !atBottom else { return false }
        guard let previous else { return true }
        return (previous.atBottom || gliding) && isResized(from: previous)
    }

    /// Taller because something arrived, not because the same rows wrap in another width or text size. Only that glides:
    /// while the window or the composer is resized the end stays pinned.
    func hasNewContent(since previous: ChatPosition) -> Bool {
        contentHeight > previous.contentHeight && width == previous.width && viewport == previous.viewport && scale == previous.scale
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

/// The reply Claude is writing, laid out like the finished one that takes its place. It alone reads the live text.
private struct ChatLiveReply: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let feed: TranscriptFeed
    @State private var markdown = LiveMarkdown()

    var body: some View {
        if let reply = feed.live {
            MarkdownBlocksView(blocks: markdown.blocks, settled: false)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: markdown.blocks.count)
                .onChange(of: reply.text, initial: true) { _, text in markdown.show(text) }
                .accessibilityIdentifier("chat.live")
        }
    }
}
