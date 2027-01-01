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
            if agent == nil, earlier == nil {
                ChatWaits(threadId: thread.id).id(thread.id)
                ChatComposer(draft: model.chatDraft(for: thread.id))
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
    /// A turn that ended while the reader was further up in it folds when they are back at the end.
    var lastTurnOpen = false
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

private struct ChatMessages: View {
    @Environment(AppModel.self) private var model
    @Environment(TerminalSettings.self) private var settings
    let key: TranscriptKey
    @State private var attempt = 0
    @State private var end = ChatEnd()

    var body: some View {
        let store = model.store
        let feed = store.feed(key)
        GeometryReader { viewport in
            ChatScroll(model: model, settings: settings, key: key, end: end, opening: viewport.size) { scroll in
                ChatColumn(key: key, feed: feed, viewport: viewport.size.height, scroll: scroll, end: end)
            } tail: {
                ChatTail(key: key, feed: feed)
            }
        }
        .overlay(alignment: .bottom) { ChatEndPill(end: end) }
        .overlay {
            ChatEmpty(key: key, feed: feed) { attempt += 1 }
        }
        .task(id: [store.connectionEpoch, attempt]) {
            await store.loadTranscript(key)
        }
        .onAppear { store.transcriptShown(key) }
        .onDisappear { store.transcriptHidden(key) }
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
struct ChatColumn: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let key: TranscriptKey
    let feed: TranscriptFeed
    let viewport: CGFloat
    let scroll: ChatScrollState
    let end: ChatEnd
    @State private var firstShown: String?
    /// Rows the reader asked for (Load earlier messages): the chat never shows fewer.
    @State private var wanted = ChatPage.limit
    /// Load earlier messages is at work: it reveals rows already held, else a fetched page, once their long replies are parsed.
    @State private var loadingOlder = false
    /// Finished turns whose work the reader unfolded.
    @State private var folds = OpenFolds()

    private var isWorking: Bool { Self.isWorking(key, in: model.store) }

    /// An agent's transcript is one turn: it stays as it is.
    static func isWorking(_ key: TranscriptKey, in store: MacStore) -> Bool {
        guard key.sessionId == nil else { return false }
        let status = store.thread(key.threadId)?.status
        return key.agentId != nil || status == .working || status == .needsInput || store.state.activity(key.threadId)?.state == .working
    }

    private var rows: [ChatRowBox] { TurnFold.rows(feed.rows, working: isWorking || end.lastTurnOpen, open: folds.ids) }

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
            }
        }
        .padding(.top, 20)
        .padding(.bottom, ((feed.rows.isEmpty ? 0 : ChatPage.gap) + ChatPage.overhang) * k)
        .chatColumn()
        .onChange(of: key.isMain ? model.chatDraft(for: key.threadId).sent : 0) { scroll.goToEnd(gliding: true) }
        .onChange(of: end.requests) { scroll.goToEnd(gliding: true) }
        .onChange(of: key.agentId == nil && working, initial: true) { _, working in
            end.lastTurnOpen = working || (end.lastTurnOpen && scroll.position?.atBottom == false)
        }
        .onChange(of: shown.last?.id, initial: true) { _, new in
            if scroll.newest != nil, end.isAway { end.hasNews = true }
            scroll.newest = new
        }
        .onChange(of: shown.first?.id, initial: true) { _, new in firstShown = new }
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
            // All of it in one go: a scroll of the reader hardly falls in between.
            scroll.glide.add { firstShown = first }
            try? await Task.sleep(for: .milliseconds(24))
        }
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
        // The reader keeps their place, now with more above it.
        scroll.glide.add {
            firstShown = next.shown.first?.id
            loadingOlder = false
        }
    }
}

/// Below the rows: what Claude does now, and what waits for it.
private struct ChatTail: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    let key: TranscriptKey
    let feed: TranscriptFeed

    var body: some View {
        VStack(alignment: .leading, spacing: ChatPage.gap * k) {
            if key.isMain {
                ChatLiveReply(feed: feed)
                ChatWorkingLine(threadId: key.threadId)
                ChatQueue(draft: model.chatDraft(for: key.threadId), feed: feed)
            }
            Color.clear.frame(height: 8)
        }
        .chatColumn()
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

/// "Waiting for 10 threads" over the composer: whose reports are still to come. It opens upwards, so what was clicked stays
/// under the pointer. Nothing in it moves by itself.
struct ChatWaits: View {
    @Environment(AppModel.self) private var model
    let threadId: String

    var body: some View {
        let asked = model.store.state.waits(threadId)
        // What it waits for next starts closed again.
        if !asked.isEmpty { ChatWaitsStrip(asked: asked, held: model.store.state.holdsReport(threadId)) }
    }
}

private struct ChatWaitsStrip: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    let asked: [AskedThread]
    /// All it waits for is there, but the terminal's box holds unsent text.
    var held = false
    @State private var isOpen = false
    @State private var hover = false

    var body: some View {
        let done = asked.count { $0.state == .stopped }
        let title = held ? "Report ready, waiting for the text typed in the terminal" : "Waiting for " + (asked.count == 1 ? asked[0].title : "\(asked.count) threads")
        VStack(alignment: .leading, spacing: 6) {
            if isOpen {
                Rectangle().fill(Chrome.hairline).frame(height: 1)
                // In a low pane it leaves room for the messages.
                ScrollView { list }.scrollBounceBehavior(.basedOnSize).frame(maxHeight: min(CGFloat(asked.count), 8.5) * 24 * k)
            }
            Button { isOpen.toggle() } label: {
                HStack(spacing: 10) {
                    Text(title).lineLimit(1).layoutPriority(1)
                    if asked.count > 1 {
                        // A narrow pane has room for the words only.
                        ViewThatFits(in: .horizontal) {
                            ProgressView(value: Double(done), total: Double(asked.count)).progressViewStyle(.linear).controlSize(.small)
                                .frame(width: 120 * k)
                            Color.clear.frame(width: 0, height: 0)
                        }
                        Text("\(done) of \(asked.count)").monospacedDigit().foregroundStyle(Chrome.textTertiary).fixedSize()
                    }
                    Image(systemName: "chevron.up").font(.system(size: 8.5 * k, weight: .semibold)).rotationEffect(.degrees(isOpen ? 180 : 0))
                        .foregroundStyle(Chrome.textTertiary)
                }
                .foregroundStyle(hover ? Chrome.textPrimary : Chrome.textSecondary)
                .frame(maxWidth: .infinity, minHeight: 24 * k, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { hover = $0 }
            .accessibilityElement(children: .ignore)
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel(title + (asked.count > 1 ? ", \(done) done" : ""))
            .accessibilityValue(isOpen ? "expanded" : "collapsed")
            .accessibilityAction { isOpen.toggle() }
            .accessibilityIdentifier("chat.waits")
        }
        .font(.system(size: 12 * k))
        .padding(.horizontal, 14)
        .chatColumn()
        .padding(.top, 6)
    }

    private var list: some View {
        VStack(spacing: 0) {
            ForEach(asked, id: \.threadID) { thread in
                Button { model.goToThread(thread.threadID) } label: {
                    HStack(spacing: 12) {
                        Text(thread.title).lineLimit(1).foregroundStyle(Chrome.textPrimary)
                        Spacer(minLength: 0)
                        Text(Self.says(thread.state)).fixedSize()
                            .foregroundStyle(thread.state == .needsUser ? CCXStatus.needsInput.fg : Chrome.textTertiary)
                    }
                    .frame(minHeight: 24 * k).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Open \(thread.title)")
                .accessibilityIdentifier("chat.waits.thread")
            }
        }
    }

    private static func says(_ state: AskedThreadState) -> String {
        switch state {
        case .working: "working"
        case .needsUser: "waiting for you"
        case .stopped: "done"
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
                ForEach(feed.queued) { prompt in
                    if let report = ChatReport(prompt.text) {
                        Text(report.title).font(.system(size: 13 * k)).foregroundStyle(Chrome.textTertiary).lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .trailing).padding(.trailing, 4)
                    } else {
                        UserBubble(text: prompt.text).opacity(0.55)
                    }
                }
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
        switch item {
        case .assistant(let m): 24 + CGFloat(Self.leastLines(m.text ?? "")) * 22
        case .user(let m) where ChatReport.isReport(m.text ?? ""): 24
        // A long one shows its start only.
        case .user(let m): 24 + CGFloat((m.text?.prefix(800).utf8.count ?? 0) / 130) * 22
        default: 24
        }
    }

    /// The lines Markdown keeps (of a list, a table, code) and those a paragraph runs over.
    private static func leastLines(_ text: String) -> Int {
        var lines = 0, prose = 0, inCode = false
        for line in text.utf8.split(separator: UInt8(ascii: "\n")) {
            if line.starts(with: "```".utf8) {
                inCode.toggle()
            } else if inCode || line.first.map("-*#|".utf8.contains) == true {
                lines += 1
            } else {
                prose += line.count
            }
        }
        return lines + prose / 130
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
    /// How far that goes on over what comes next.
    static let overhang: CGFloat = 4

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

/// The reply Claude is writing, laid out like the finished one that takes its place. It alone reads the live text.
private struct ChatLiveReply: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let feed: TranscriptFeed
    @State private var markdown = LiveMarkdown()

    var body: some View {
        if let reply = feed.live {
            MarkdownBlocksView(blocks: markdown.blocks, settled: false, fadesIn: !reduceMotion)
                .onChange(of: reply.text, initial: true) { _, text in markdown.show(text) }
                .accessibilityIdentifier("chat.live")
        }
    }
}
