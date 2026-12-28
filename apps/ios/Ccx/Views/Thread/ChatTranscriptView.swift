import SwiftUI

/// Normalized transcript for the main agent or one subagent (SPEC §0.3: a projection of the session `.jsonl`),
/// laid out like the official Claude app: prose at full width, your messages in a navy bubble, tool calls as one
/// muted line each ("Inspected the failing run ›") that opens a sheet, a finished turn's work behind one line, and
/// "Working for 3m 22s" at the end.
struct ChatTranscriptView: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.openChatSheet) private var openSheet
    let threadId: String
    let agentId: String?
    /// An earlier session of the thread, to read.
    var sessionId: String?
    /// A subagent row exists but its transcript does not yet (patterns §8 "pending").
    var pendingAgent = false
    /// Counts the prompts sent from here: each one brings the end, with the user's message, into view.
    var sends = 0

    @State private var position = SwiftUI.ScrollPosition(edge: .bottom)
    @State private var follower = EndFollower()
    /// The end is in sight, or on its way there.
    @State private var atBottom = true
    /// Only the latest rows are built at first (a 2k-message transcript opens instantly); reaching the top of
    /// what is shown adds earlier ones.
    @State private var window = 30
    static let page = 60
    /// Finished turns whose work the reader unfolded.
    @State private var folds = OpenFolds()
    @State private var running = RunningTurn()
    /// The last row when the reader left the end.
    @State private var lastSeen: String?

    private var key: TranscriptKey { TranscriptKey(threadId: threadId, agentId: agentId, sessionId: sessionId) }

    var body: some View {
        let key = key
        let feed = store.feed(key)
        let working = agentId != nil || (key.isMain && running.isOpen(store.isTurnOpen(threadId), atEnd: atBottom))
        let rows = TurnFold.rows(feed.rows, working: working, open: folds.ids)
        ScrollViewReader { proxy in
            ScrollView {
                // Not lazy: a lazy stack guesses the heights of rows it has not built, and with a few very long messages among
                // short ones the chat was at times in empty room behind its end.
                VStack(alignment: .leading, spacing: ChatStyle.rowSpacing) {
                    let shown = router.chatStartsAtTop ? rows[...]
                        : Self.latest(window, of: rows, folded: { TurnFold.rows(feed.rows, working: working) }, open: folds.ids)
                    if shown.count < rows.count {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .onReach(window) { addEarlier(above: shown.first?.id, proxy) }
                    } else if feed.hasOlder {
                        // Everything held is shown: fetch the page before it from the daemon.
                        EarlierMessages(feed: feed, key: key, isAtEnd: { follower.follows }) { wasAtEnd in
                            addEarlier(above: shown.first?.id, proxy)
                            if wasAtEnd, !router.chatStartsAtTop { goToEnd(animated: false) }
                        }
                    }
                    let lastId = rows.last?.id
                    let tight = ChatItem.tightRows(shown)
                    let limit = key.isMain && !working ? rows.last { $0.role != .other }.flatMap { $0.role == .error ? $0.id : nil } : nil
                    let unfinished = ChatItem.unfinished(rows, turnOpen: store.isTurnOpen(key))
                    ForEach(shown) { row in
                        ChatRow(row: row, key: key, isLast: row.id == lastId, isRunning: unfinished.contains(row.id), isLastWord: row.id == limit, folds: folds)
                            // Activity lines in a run read as one block, not as paragraphs.
                            .padding(.top, tight.contains(row.id) ? ChatStyle.activitySpacing - ChatStyle.rowSpacing : 0)
                    }
                    if key.isMain {
                        LiveReplyRow(feed: feed)
                        TranscriptTail(threadId: threadId)
                        QueuedPrompts(feed: feed, threadId: threadId)
                    }
                }
                .padding(.horizontal, ChatStyle.margin)
                .padding(.top, CCXSpace.s12)
                .padding(.bottom, CCXSpace.s8)
                // Under the rows' own taps: Copy, Show More and a code block's buttons keep the keyboard.
                .contentShape(.rect)
                .onTapGesture {
                    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .scrollPosition($position)
            .defaultScrollAnchor(.bottom)
            .defaultScrollAnchor(.bottom, for: .sizeChanges)
            .onScrollGeometryChange(for: EndFollower.Place.self) { EndFollower.Place($0) } action: { old, new in
                follower.moved(from: old, to: new)
                let near = follower.follows || new.distance <= EndFollower.near
                guard near != atBottom else { return }
                if !near { lastSeen = feed.rows.last?.id }
                atBottom = near
            }
            // Rows came, grew or were folded away, or the keyboard took some of the room.
            .onScrollGeometryChange(for: EndFollower.Shape.self) { EndFollower.Shape($0) } action: { old, new in
                if follower.follows { goToEnd(animated: old.content > 0 && new.content > old.content && new.box == old.box) }
            }
            .onScrollPhaseChange { _, phase in
                follower.changed(phase)
                atBottom = follower.follows || follower.distance <= EndFollower.near
            }
            // The message itself can arrive after this: it is followed like any other from the bottom.
            .onChange(of: sends) { goToEnd(animated: true) }
            .onAppear {
                folds.willToggle = { [follower] in follower.stay() }
                if router.chatStartsAtTop { follower.follows = false } else { goToEnd(animated: false) }
            }
            .task(id: feed.rows.count > 0) {
                // `-ccxAutoScroll YES` (perf checks): scroll to the top and back in steps, like a fast flick.
                guard UserDefaults.standard.bool(forKey: "ccxAutoScroll"), agentId == nil, !feed.rows.isEmpty else { return }
                try? await Task.sleep(for: .seconds(2))
                window = feed.rows.count
                try? await Task.sleep(for: .seconds(1))
                let ids = feed.rows.map(\.id)
                for pass in 0..<2 {
                    let order = pass.isMultiple(of: 2) ? Array(ids.reversed()) : ids
                    for id in stride(from: 0, to: order.count, by: 4).map({ order[$0] }) {
                        proxy.scrollTo(id, anchor: .center)
                        try? await Task.sleep(for: .milliseconds(16))
                    }
                }
            }
            .onChange(of: feed.rows.isEmpty) { _, empty in
                if empty { return }
                if router.chatStartsAtTop {
                    proxy.scrollTo(feed.rows.first?.id, anchor: .top)
                } else if follower.follows {
                    goToEnd(animated: false)
                }
                openDeepLinkedSheet(feed)
            }
            .overlay(alignment: .bottom) {
                if !atBottom && !feed.rows.isEmpty {
                    JumpButton(threadId: key.isMain ? threadId : nil, hasNew: feed.rows.last?.id != lastSeen,
                               queued: feed.queued.count) {
                        goToEnd(animated: true)
                    }
                    .padding(.bottom, CCXSpace.s12)
                    .transition(.scale(scale: 0.6).combined(with: .opacity))
                }
            }
            .animation(.snappy(duration: 0.2), value: atBottom)
        }
        .environment(\.mediaThread, key)
        // Without rows it is as narrow as nothing, and so would be what lies over it.
        .frame(maxWidth: .infinity)
        .overlay {
            if pendingAgent {
                ContentUnavailableView {
                    Label("Waiting for transcript…", systemImage: "hourglass")
                } description: {
                    Text("The subagent is starting.")
                }
            } else if feed.rows.isEmpty, feed.load != .loaded {
                if feed.load == .loading { SlowProgress() } else { loadFailed }
            } else if feed.rows.isEmpty, feed.outgoing.isEmpty, key.isMain, let thread = store.state.thread(threadId),
                      let handoff = thread.handoff, handoff.to == thread.agentId {
                HandedOver(thread: thread, handoff: handoff)
            } else if feed.rows.isEmpty, feed.outgoing.isEmpty, sessionId != nil {
                ContentUnavailableView("No messages", systemImage: "text.bubble")
            } else if feed.rows.isEmpty, feed.outgoing.isEmpty, store.hasLoaded {
                let program = agentId == nil ? store.state.thread(threadId).flatMap(ShellState.program) : nil
                let ended = agentId == nil && [.exited, .failed].contains(store.state.thread(threadId)?.status)
                let shell = agentId == nil && store.state.thread(threadId).map { $0.kind == .terminal && $0.claudeRunning != true } == true
                if agentId == nil, !shell, !ended, program == nil {
                    // Not over a first turn whose words are still to come.
                    if !store.isWorking(threadId) { NewChat(agent: store.state.thread(threadId)?.otherAgent) }
                } else { ContentUnavailableView(program ?? (shell ? "Just a shell so far" : "No messages yet"),
                                       systemImage: shell ? "apple.terminal" : "text.bubble",
                                       description: Text(ended ? "" : program != nil ? "Running in this terminal."
                                                         : shell ? "Start Claude below to chat with it here."
                                                         : agentId == nil ? "Send a prompt to start." : "This subagent has not written anything yet.")) }
            }
        }
        // Reload after every reconnect: transcript events may have been missed while offline.
        .opensLinks(threadId: threadId)
        .task(id: TranscriptLoad(key: key, epoch: store.connectionEpoch)) {
            guard !pendingAgent else { return }
            await store.loadTranscript(key)
        }
        .showsTranscript(key)
    }

    /// The last `count` rows counted as if every turn were folded, with the open ones unfolded: opening a turn's work does
    /// not push its fold line, or anything above it, out of what is built.
    static func latest(_ count: Int, of rows: [ChatRowBox], folded: () -> [ChatRowBox], open: Set<String>) -> ArraySlice<ChatRowBox> {
        guard !open.isEmpty, rows.count > count, let first = folded().suffix(count).first,
              let start = rows.lastIndex(where: { $0.id == first.id }) else { return rows.suffix(count) }
        return rows[start...]
    }

    /// More rows come in above `first`, which was at the top: it stays there instead of being pushed out of sight.
    private func addEarlier(above first: String?, _ proxy: ScrollViewProxy) {
        window += ChatTranscriptView.page
        guard !follower.follows, let first else { return }
        Task { @MainActor in proxy.scrollTo(first, anchor: .top) }
    }

    /// To the very end, and there again when rows still change their height on the way (pictures, a turn that folds).
    private func goToEnd(animated: Bool) {
        follower.follows = true
        atBottom = true
        if animated, follower.distance > 0 {
            follower.isMoving = true
            withAnimation(.snappy) { position.scrollTo(edge: .bottom) }
        } else {
            position.scrollTo(edge: .bottom)
        }
        follower.settle?.cancel()
        follower.settle = Task { @MainActor in
            for wait in [16, 120, 300, 400] {
                try? await Task.sleep(for: .milliseconds(wait))
                guard !Task.isCancelled, follower.follows else { return }
                if follower.isMoving, follower.distance > 0, wait < 300 { continue }
                follower.isMoving = false
                if abs(follower.distance) > 1 { position.scrollTo(edge: .bottom) }
            }
            follower.settle = nil
        }
    }

    private var loadFailed: some View {
        ContentUnavailableView {
            Label("Couldn't load the messages", systemImage: "wifi.exclamationmark")
        } actions: {
            Button("Try Again") { Task { await store.loadTranscript(key) } }
                .buttonStyle(.glass)
                .accessibilityIdentifier("chat.retry")
        }
    }

    /// `-ccxSheet tool|steps|agent|background|usage` (screenshots, UI tests).
    private func openDeepLinkedSheet(_ feed: TranscriptFeed) {
        guard key.isMain, let which = router.pendingSheet else { return }
        router.pendingSheet = nil
        let key = TranscriptKey(threadId: threadId, agentId: nil)
        // "tool", "tool2" (the second one), "steps", "agent", "background".
        let kind = which.prefix { $0.isLetter }
        var skip = (Int(which.dropFirst(kind.count)) ?? 1) - 1
        var candidates: [ChatSheet] = []
        for item in feed.items {
            switch (kind, item) {
            case ("tool", .activity(let id, let items)), ("steps", .activity(let id, let items)):
                if let sheet = ChatSheet.forGroup(key, id: id, items: items) {
                    if case .tool = sheet, kind == "tool" { candidates.append(sheet) }
                    if case .steps = sheet, kind == "steps" { candidates.append(sheet) }
                }
            case ("agent", .tool(let use, _)), ("agentsteps", .tool(let use, _)):
                if let id = use.toolUseID { candidates.append(.agent(threadId: threadId, toolUseId: id)) }
            default: continue
            }
        }
        if kind == "background" { return openSheet(.background(threadId: threadId)) }
        if kind == "usage" { return openSheet(.usage(threadId: threadId)) }
        if kind == "agentsteps", case .agent(_, let toolUseId)? = candidates.first,
           let agentId = store.state.agents.first(where: { $0.id == toolUseId })?.agentID {
            return openSheet(.steps(TranscriptKey(threadId: threadId, agentId: agentId), groupId: nil))
        }
        skip = min(skip, candidates.count - 1)
        if skip >= 0 { openSheet(candidates[skip]) }
    }

}

/// Keeps a chat at its end. Only the reader leaves it: a finger, or a tap on the status bar. What Claude writes never does,
/// however long it is. An object: it changes with every frame of a scroll, and no view depends on it.
@MainActor
final class EndFollower {
    var follows = true
    /// From the end of what is in sight to the end of the chat; negative behind the end.
    var distance: CGFloat = 0
    /// An animated way to the end that the chat began itself.
    var isMoving = false
    var settle: Task<Void, Never>?

    /// Closer than this counts as being at the end.
    static let near: CGFloat = 60

    struct Shape: Equatable {
        var content: CGFloat
        var box: CGFloat

        init(_ g: ScrollGeometry) {
            content = g.contentSize.height.rounded()
            box = (g.containerSize.height + g.contentInsets.bottom).rounded()
        }
    }

    struct Place: Equatable {
        var distance: CGFloat
        var top: CGFloat
        var content: CGFloat

        init(distance: CGFloat, top: CGFloat, content: CGFloat) {
            self.distance = distance
            self.top = top
            self.content = content
        }

        init(_ g: ScrollGeometry) {
            self.init(distance: EndFollower.distance(g), top: g.visibleRect.minY.rounded(), content: g.contentSize.height.rounded())
        }
    }

    private var isAnimating = false

    nonisolated static func distance(_ g: ScrollGeometry) -> CGFloat {
        // A chat shorter than the screen is always at its end.
        guard g.contentSize.height > g.containerSize.height else { return 0 }
        return (g.contentSize.height + g.contentInsets.bottom - g.visibleRect.maxY).rounded()
    }

    /// The chat itself only ever goes down, or back from behind its end: a move up and away is the status bar's.
    func moved(from old: Place, to new: Place) {
        distance = new.distance
        if isAnimating, follows, new.top < old.top, new.content >= old.content, new.distance > Self.near { leave() }
    }

    func changed(_ phase: ScrollPhase) {
        isAnimating = phase == .animating
        switch phase {
        case .tracking, .interacting:
            leave()
        case .animating:
            // While rows still settle the chat can begin its own way to the end a second time: `moved` tells that apart.
            if !isMoving, settle == nil { leave() }
        case .idle:
            isMoving = false
            if !follows, distance <= Self.near { follows = true }
        case .decelerating: break
        @unknown default: break
        }
    }

    /// What was tapped to open stays where it is, also at the end of the chat. From there the end is followed again when
    /// little or nothing was added below.
    func stay() {
        guard follows else { return }
        leave()
        settle = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(500))
            if !Task.isCancelled, distance <= Self.near { follows = true }
        }
    }

    private func leave() {
        settle?.cancel()
        settle = nil
        isMoving = false
        follows = false
    }
}

/// A chat nobody wrote in yet.
private struct NewChat: View {
    let agent: String?

    var body: some View {
        VStack(spacing: CCXSpace.s16) {
            WorkingMark(agent: agent, size: 44, relativeTo: .largeTitle)
            Text("What’s next?").font(.display).foregroundStyle(Color.ccxTextPrimary)
            Text("Send a prompt to start.").font(ChatStyle.activity).foregroundStyle(ChatStyle.muted)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("chat.new")
    }
}

/// A chat to load, and again after a reconnect.
struct TranscriptLoad: Hashable { var key: TranscriptKey; var epoch: Int }

/// Most chats are there before a spinner would be of use.
private struct SlowProgress: View {
    @State private var shows = false

    var body: some View {
        ProgressView().opacity(shows ? 1 : 0).task {
            try? await Task.sleep(for: .milliseconds(400))
            shows = true
        }
        .accessibilityIdentifier("chat.loading")
    }
}

/// Top of what is held: loads the page before it as it comes into view, and offers to try again when that fails.
private struct EarlierMessages: View {
    @Environment(AppStore.self) private var store
    let feed: TranscriptFeed
    let key: TranscriptKey
    let isAtEnd: () -> Bool
    /// With what `isAtEnd` said before.
    let loaded: (Bool) -> Void
    @State private var failed = false

    private struct Page: Hashable { var cursor: String?; var epoch: Int }

    var body: some View {
        let page = Page(cursor: feed.olderCursor, epoch: store.connectionEpoch)
        Group {
            if failed {
                Button("Load Earlier Messages") { failed = false }
                    .buttonStyle(.plain)
                    .font(ChatStyle.meta.weight(.medium))
                    .foregroundStyle(Color.ccxTextLink)
                    .frame(minHeight: Metrics.minTap)
                    .contentShape(.rect)
                    .accessibilityIdentifier("chat.loadOlder")
            } else {
                ProgressView()
                    .accessibilityIdentifier("chat.loadingOlder")
                    .onReach(page) {
                        let wasAtEnd = isAtEnd()
                        await store.loadOlder(key)
                        if feed.olderCursor != page.cursor { loaded(wasAtEnd) } else if !Task.isCancelled { failed = true }
                    }
            }
        }
        .frame(maxWidth: .infinity)
        .onChange(of: page) { failed = false }
    }
}

private extension View {
    /// Runs `action` while this is in sight, and again for each new `id`.
    func onReach(_ id: some Hashable, _ action: @escaping @MainActor () async -> Void) -> some View {
        modifier(Reached(id: AnyHashable(id), action: action))
    }
}

private struct Reached: ViewModifier {
    let id: AnyHashable
    let action: @MainActor () async -> Void
    @State private var inSight = false

    func body(content: Content) -> some View {
        content
            .onScrollVisibilityChange(threshold: 0.01) { inSight = $0 }
            .task(id: inSight ? id : nil) { if inSight { await action() } }
    }
}

/// Back to the end, and what goes on there: Claude works, or wrote something new.
private struct JumpButton: View {
    @Environment(AppStore.self) private var store
    let threadId: String?
    let hasNew: Bool
    let queued: Int
    let action: () -> Void
    @State private var taps = 0

    var body: some View {
        // Something that waits for an answer is on the card already.
        let waits = threadId.map { store.state.thread($0)?.status == .needsInput } ?? false
        let works = threadId.map { store.isWorking($0) && !store.isOffline && !waits } ?? false
        Button {
            taps += 1
            action()
        } label: {
            HStack(spacing: CCXSpace.s8) {
                if works, let threadId {
                    WorkingLine(startedAt: store.turnStarted(threadId), agent: store.state.thread(threadId)?.otherAgent, font: ChatStyle.meta.weight(.medium))
                    if queued > 0 {
                        Text("\(queued) queued").font(ChatStyle.meta).foregroundStyle(ChatStyle.muted).lineLimit(1)
                    }
                } else if hasNew, !waits {
                    Text("New messages").font(ChatStyle.meta.weight(.medium))
                }
                Image(systemName: "arrow.down").font(.system(size: works || (hasNew && !waits) ? 14 : 17, weight: .medium))
            }
            .foregroundStyle(Color.ccxTextPrimary)
            .padding(.horizontal, works || (hasNew && !waits) ? 14 : 0)
            .frame(minWidth: 40, minHeight: 40)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .capsule)
        .animation(.snappy, value: works)
        .animation(.snappy, value: hasNew)
        .sensoryFeedback(.impact(weight: .light), trigger: taps)
        .accessibilityElement(children: .ignore)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel("Scroll to bottom")
        .accessibilityValue(works ? "\(threadId.flatMap(store.state.thread)?.agentName ?? CodingAgent.name(nil)) is working" + (queued > 0 ? ", \(queued) queued" : "") : hasNew ? "New messages" : "")
        .accessibilityIdentifier("chat.scrollToBottom")
    }
}

// MARK: - Rows

/// One transcript row. Rows take their immutable box, so a streamed message re-renders just the rows that changed.
private struct ChatRow: View {
    @Environment(AppStore.self) private var store
    let row: ChatRowBox
    let key: TranscriptKey
    var isLast = false
    /// Its last call has no result yet and can still get one.
    var isRunning = false
    /// The conversation ended with it.
    var isLastWord = false
    let folds: OpenFolds

    var body: some View {
        switch row.item {
        case .user(let m) where m.handoff != nil:
            if let handoff = m.handoff { HandoffRow(key: key, message: m, handoff: handoff) }
        case .user(let m): UserBubble(message: m, folds: folds)
        case .assistant(let m): AssistantText(message: m)
        case .thinking(let m): ActivityLine(title: ChatItem.thoughtTitle([row.item]) ?? "Thought", symbol: "lightbulb", running: false,
                                                sheet: m.hasThought ? .thinking(key, uuid: m.uuid) : nil)
        case .tool(let use, let result): AgentCallRow(key: key, use: use, result: result, isRunning: isRunning)
        case .orphanResult(let m):
            Text(m.content ?? "")
                .font(ChatStyle.code)
                .foregroundStyle(ChatStyle.muted)
                .lineLimit(6)
        case .boundary(let m):
            BoundaryDivider(label: m.compactionText, sheet: m.summary?.isEmpty == false ? .summary(key, uuid: m.uuid) : nil)
        case .activity(let id, let items):
            ActivityLine(title: ChatItem.activityTitle(items, isOver: !isRunning), symbol: ChatItem.activitySymbol(items, isOver: !isRunning),
                         running: isRunning, failed: ChatItem.failures(items, isOver: !isRunning),
                         sheet: ChatSheet.forGroup(key, id: id, items: items))
                .contextMenu { StepCopyItems(items: items) }
                .accessibilityIdentifier("chat.activity")
        case .sentFiles(let m): SentFilesView(use: m)
        case .plan(let use, let result): PlanCard(plan: ChatPlan(use: use, result: result), id: row.id, folds: folds)
        case .error(let m):
            if let error = m.chatError { ChatErrorCard(error: error, session: m.sessionID, key: key, isLastWord: isLastWord) }
        case .fold(let fold): FoldRow(fold: fold) { withAnimation(.snappy) { folds.toggle(fold) } }
        case .timestamp(_, let date): TimestampRow(date: date)
        case .turnActions(_, let text, let date):
            // The turn still running has no actions yet.
            if !(isLast && key.isMain && store.state.thread(key.threadId)?.status == .working) {
                TurnActions(text: text, date: date)
            }
        case .note(let m):
            if let printed = m.printedLines {
                CodeBlock(code: printed, language: m.command ?? "Output", header: true)
            } else {
                Text(m.noteText)
                    .font(ChatStyle.meta)
                    .foregroundStyle(ChatStyle.muted)
            }
        }
    }
}

private struct UserBubble: View {
    let message: TranscriptMessage
    let folds: OpenFolds

    var body: some View {
        if message.agentID != nil {
            // Subagent transcripts: the first user message is the prompt main gave it.
            VStack(alignment: .leading, spacing: CCXSpace.s4) {
                Text("Prompt from main")
                    .font(ChatStyle.meta)
                    .foregroundStyle(ChatStyle.muted)
                Text(LinkText.attributed(message.text ?? "")).chatBody()
            }
        } else {
            VStack(alignment: .trailing, spacing: CCXSpace.s8) {
                let sent = SentAttachments(message.text ?? "")
                // The picture is shown above: not Claude Code's "[Image #1]" for it too.
                let shown = message.images?.isEmpty == false ? SentAttachments.withoutImageMarks(sent.text) : sent.text
                MessageImages(message: message, alignment: .trailing)
                SentFileChips(files: sent.files)
                if !shown.isEmpty {
                    Clamped(height: 176, foldFrom: 352, isLong: shown.count > 600, more: "Show Full Message", button: .trailing,
                            isOpen: folds.ids.contains(message.uuid), toggle: { folds.toggle(message.uuid) }) {
                        Text(LinkText.attributed(shown))
                            .font(ChatStyle.body)
                            .foregroundStyle(Color.ccxTextPrimary)
                            .tint(Color.ccxTextLink)
                            .lineSpacing(ChatStyle.lineSpacing)
                            .accessibilityIdentifier("chat.user")
                    }
                    .padding(.horizontal, CCXSpace.s16)
                    .padding(.vertical, CCXSpace.s12)
                    .background(LinearGradient(colors: [CCXStatus.working.dot.opacity(0.20), CCXStatus.working.dot.opacity(0.07)],
                                               startPoint: .topTrailing, endPoint: .bottomLeading),
                                in: .rect(cornerRadius: ChatStyle.bubbleRadius, style: .continuous))
                    .background(Color.ccxChatUserBubble, in: .rect(cornerRadius: ChatStyle.bubbleRadius, style: .continuous))
                    .contentShape(.contextMenuPreview, .rect(cornerRadius: ChatStyle.bubbleRadius, style: .continuous))
                    // Not .textSelection: it takes the long press for itself.
                    .contextMenu {
                        Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = message.text ?? "" }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.leading, CCXSpace.s40)
        }
    }
}

/// Your messages that wait in Claude Code's queue, until they are in the transcript themselves. Stopping the reply makes
/// Claude read them at once.
private struct QueuedPrompts: View {
    @Environment(AppStore.self) private var store
    let feed: TranscriptFeed
    let threadId: String

    var body: some View {
        let outgoing = feed.outgoing
        if !feed.queued.isEmpty || !outgoing.isEmpty {
            VStack(alignment: .trailing, spacing: CCXSpace.s12) {
                ForEach(feed.queued + outgoing.filter { o in !feed.queued.contains { $0.id == o.id } }) { prompt in
                    let isOutgoing = !feed.queued.contains { $0.id == prompt.id }
                    VStack(alignment: .trailing, spacing: CCXSpace.s4) {
                        let sent = SentAttachments(prompt.text)
                        SentFileChips(files: sent.files).opacity(0.55)
                        if !sent.text.isEmpty {
                            Text(sent.text)
                                .font(ChatStyle.body)
                                .foregroundStyle(Color.ccxTextSecondary)
                                .lineSpacing(ChatStyle.lineSpacing)
                                .lineLimit(8)
                                .padding(.horizontal, CCXSpace.s16)
                                .padding(.vertical, CCXSpace.s12)
                                .background(Color.ccxChatUserBubble.opacity(0.55),
                                            in: .rect(cornerRadius: ChatStyle.bubbleRadius, style: .continuous))
                                .accessibilityIdentifier(isOutgoing ? "chat.sending" : "chat.queued")
                        }
                        HStack(spacing: CCXSpace.s12) {
                            Label(isOutgoing ? "Sending…" : "Queued", systemImage: isOutgoing ? "arrow.up" : "clock")
                                .labelIconToTitleSpacing(CCXSpace.s4)
                                .foregroundStyle(ChatStyle.muted)
                            // One for all: Claude reads the whole queue.
                            if prompt.id == feed.queued.last?.id, canSendNow {
                                Button(feed.queued.count > 1 ? "Send all now" : "Send now") {
                                    Task { await store.interrupt(threadId) }
                                }
                                .buttonStyle(.plain)
                                .foregroundStyle(Color.ccxTextLink)
                                .contentShape(.rect.inset(by: -CCXSpace.s12))
                                .disabled(store.stopping.contains(threadId))
                                .accessibilityHint("Stops the current reply")
                                .accessibilityIdentifier("chat.sendNow")
                            }
                        }
                        .font(ChatStyle.meta)
                        .padding(.trailing, CCXSpace.s8)
                    }
                    .transition(.opacity)
                }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.leading, CCXSpace.s40)
            .animation(.smooth, value: feed.queued)
            .animation(.smooth, value: outgoing)
        }
    }

    private var canSendNow: Bool {
        store.isWorking(threadId) && !store.isOffline && store.state.pendingPermission(forThread: threadId) == nil
    }
}

/// The reply Claude is writing, laid out like the finished one that takes its place. It alone reads the live text.
private struct LiveReplyRow: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let feed: TranscriptFeed
    @State private var markdown = LiveMarkdown()

    var body: some View {
        if let reply = feed.live {
            MarkdownBlocksView(blocks: markdown.blocks, isGrowing: true)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: markdown.blocks.count)
                .onChange(of: reply.text, initial: true) { _, text in markdown.show(text) }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("chat.live")
        }
    }
}

private struct AssistantText: View {
    let message: TranscriptMessage

    var body: some View {
        VStack(alignment: .leading, spacing: CCXSpace.s4) {
            // No .textSelection: it would switch off the inline-code renderer. Long press copies instead.
            MarkdownText(text: message.text ?? "")
                .contextMenu {
                    Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = message.text ?? "" }
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("chat.assistant")
            if message.truncated == true { ShownInPart() }
        }
    }
}

/// Under a text your Mac cut short (over 32,768 characters): it does not just end there.
struct ShownInPart: View {
    var what = "message"

    var body: some View {
        Text("Long \(what), shown in part")
            .font(ChatStyle.meta)
            .foregroundStyle(ChatStyle.muted)
            .accessibilityIdentifier("chat.shownInPart")
    }
}

/// "Inspected the failing run and job ›": one small line with its tool's icon for a run of tool calls; opens its sheet.
struct ActivityLine: View {
    @Environment(\.openChatSheet) private var open
    let title: String
    let symbol: String
    let running: Bool
    var failed = 0
    /// Nil: nothing to open.
    let sheet: ChatSheet?
    @State private var taps = 0

    var body: some View {
        Button {
            taps += 1
            if let sheet { open(sheet) }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s8) {
                Image(systemName: failed > 0 ? "exclamationmark.circle" : symbol)
                    .font(.footnote)
                    .foregroundStyle(failed > 0 ? CCXStatus.failed.fg : running ? Color.ccxChatWorking : Color.ccxTextTertiary)
                    .frame(width: ChatStyle.activityIcon)
                // Agent and task names can be long and meaningful: two lines before truncating (QA P2).
                Text(title)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .foregroundStyle(Color.ccxTextSecondary)
                    .shimmering(running)
                    .contentTransition(.opacity)
                    .animation(.smooth(duration: 0.2), value: title)
                if failed > 0 {
                    Text("· \(failed) failed").foregroundStyle(CCXStatus.failed.fg).fixedSize()
                }
                if sheet != nil { Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)) }
            }
        }
        .buttonStyle(ActivityButtonStyle())
        .allowsHitTesting(sheet != nil)
        .accessibilityRemoveTraits(sheet == nil ? .isButton : [])
        .sensoryFeedback(.selection, trigger: taps)
    }
}

/// A muted line that is easy to hit: the target reaches halfway to its neighbours, and shows the touch.
private struct ActivityButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(ChatStyle.activity)
            .foregroundStyle(ChatStyle.muted)
            .padding(.vertical, ChatStyle.activityReach)
            .background {
                if configuration.isPressed {
                    RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.ccxFillHover).padding(.horizontal, -CCXSpace.s8)
                }
            }
            .contentShape(.rect)
            .padding(.vertical, -ChatStyle.activityReach)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Long press on a line that stands for one call: its command or path, and what came out.
private struct StepCopyItems: View {
    let items: [ChatItem]

    var body: some View {
        let calls = items.compactMap { if case .tool(let use, let result) = $0 { (use, result) } else { nil } }
        if calls.count == 1, let (use, result) = calls.first {
            if let command = use.inputValue?["command"]?.stringValue {
                Button("Copy Command", systemImage: "doc.on.doc") { UIPasteboard.general.string = command }
            } else if let path = use.inputValue?["file_path"]?.stringValue {
                Button("Copy Path", systemImage: "doc.on.doc") { UIPasteboard.general.string = path }
            }
            if let output = result?.content, !output.isEmpty {
                Button("Copy Output", systemImage: "text.alignleft") { UIPasteboard.general.string = output }
            }
        }
    }
}

/// "Worked for 4m 12s ›": the work of a finished turn, shown or hidden in place.
private struct FoldRow: View {
    let fold: TurnFold
    let toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: CCXSpace.s8) {
                Text(fold.title).fixedSize()
                Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).rotationEffect(.degrees(fold.isOpen ? 90 : 0))
                Rectangle().fill(Color.ccxBorderSubtle).frame(height: Metrics.hairline)
            }
        }
        .buttonStyle(ActivityButtonStyle())
        .sensoryFeedback(.selection, trigger: fold.isOpen)
        .accessibilityValue(fold.isOpen ? "expanded" : "collapsed")
        .accessibilityIdentifier("chat.fold")
    }
}

private struct SentFileChips: View {
    @Environment(\.openMacFile) private var openFile
    let files: [SentAttachments.File]
    @State private var showsAll = false

    var body: some View {
        ForEach(showsAll || files.count <= 4 ? files : Array(files.prefix(3))) { file in
            Menu {
                Button("Copy Path", systemImage: "doc.on.doc") { UIPasteboard.general.string = file.path }
            } label: {
                chip { Label(file.name, systemImage: file.symbol).lineLimit(1).truncationMode(.middle) }
            } primaryAction: {
                openFile(file.path)
            }
                .accessibilityElement(children: .combine)
                .accessibilityHint("Shows the file")
                .accessibilityIdentifier("chat.sentFile")
        }
        if !showsAll, files.count > 4 {
            Button { withAnimation(.snappy) { showsAll = true } } label: { chip { Text("+\(files.count - 3)") } }
                .buttonStyle(.plain)
                .accessibilityLabel("Show \(files.count - 3) more files")
                .accessibilityIdentifier("chat.moreFiles")
        }
    }

    private func chip(_ label: () -> some View) -> some View {
        label()
            .font(ChatStyle.meta)
            .foregroundStyle(Color.ccxTextPrimary)
            .padding(.horizontal, CCXSpace.s12)
            .frame(minHeight: 36)
            .background(Color.ccxChatUserBubble, in: .rect(cornerRadius: 12, style: .continuous))
    }
}

private struct ChatErrorCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openChatSheet) private var open
    @Environment(\.openHandoff) private var openHandoff
    let error: ChatError
    let session: String
    let key: TranscriptKey
    let isLastWord: Bool
    private var threadId: String { key.threadId }

    var body: some View {
        let thread = store.state.thread(threadId)
        // An earlier conversation can be another agent's.
        let agent = store.state.session(session).map { CodingAgent.name($0.agent) } ?? thread?.agentName ?? CodingAgent.name(nil)
        // Out of usage, and nothing said since: another agent can go on.
        let others = error.isUsageLimit && isLastWord ? thread.map(store.handoffTargets)?.filter(\.ready) ?? [] : []
        let tint = error.isUsageLimit ? CCXStatus.needsInput.fg : CCXStatus.failed.fg
        VStack(alignment: .leading, spacing: CCXSpace.s4) {
            Label(error.title(agent: agent), systemImage: "exclamationmark.triangle").fontWeight(.medium).foregroundStyle(tint)
            SelfClamped(height: 132, isLong: error.text.count > 600) {
                Text(error.text).foregroundStyle(Color.ccxTextSecondary).frame(maxWidth: .infinity, alignment: .leading)
            }
            if !others.isEmpty {
                // Beside each other where they fit whole.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: CCXSpace.s8) { goOn(others) }
                    VStack(alignment: .leading, spacing: CCXSpace.s8) { goOn(others) }
                }
                .padding(.top, CCXSpace.s8)
            } else if error.isUsageLimit, key.sessionId == nil {
                Button("Show Usage") { open(.usage(threadId: threadId)) }
                    .buttonStyle(.bordered)
                    .tint(Color.ccxTextPrimary)
                    .padding(.top, CCXSpace.s4)
                    .accessibilityIdentifier("chat.usage")
            }
        }
        .font(ChatStyle.activity)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(CCXSpace.s12)
        .background(tint.opacity(0.1), in: .rect(cornerRadius: 16, style: .continuous))
        .contextMenu {
            Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = error.text }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.error")
    }

    @ViewBuilder private func goOn(_ others: [AgentInfo]) -> some View {
        ForEach(others, id: \.id) { agent in
            Button("Continue in \(agent.name)…") { openHandoff(HandoffTarget(threadId: threadId, to: agent.id)) }
                .buttonStyle(.primaryAction)
                .disabled(store.isOffline)
                .accessibilityIdentifier("chat.handoff.\(agent.id)")
        }
        Button("Show Usage") { open(.usage(threadId: threadId)) }
            .buttonStyle(.quietAction)
            .accessibilityIdentifier("chat.usage")
    }
}

private struct PlanCard: View {
    let plan: ChatPlan
    let id: String
    let folds: OpenFolds

    var body: some View {
        VStack(alignment: .leading, spacing: CCXSpace.s12) {
            HStack(spacing: 0) {
                Label(plan.title, systemImage: "list.bullet.clipboard").font(ChatStyle.activity.weight(.medium)).lineLimit(2)
                Spacer(minLength: CCXSpace.s8)
                CopyButton(text: plan.markdown).padding(-(Metrics.minTap - 20) / 2)
            }
            if !plan.body.isEmpty {
                Clamped(height: 240, isLong: plan.body.count > 600, more: "Show Full Plan", isOpen: folds.ids.contains(id),
                        toggle: { folds.toggle(id) }) {
                    MarkdownText(text: plan.body)
                }
            }
            if let footnote = plan.footnote {
                Text(footnote).font(ChatStyle.meta).foregroundStyle(ChatStyle.muted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(CCXSpace.s16)
        .well(radius: 16)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.plan")
    }
}

/// A Task / Agent call: "Running agent Fix emulation tests ›" while it runs.
private struct AgentCallRow: View {
    @Environment(AppStore.self) private var store
    let key: TranscriptKey
    let use: TranscriptMessage
    let result: TranscriptMessage?
    let isRunning: Bool

    var body: some View {
        let name = ToolSummary.title(toolName: use.name ?? "Agent", input: use.inputValue)
        let agent = use.toolUseID.flatMap { store.state.agent($0, forThread: key.threadId) }
        let live = agent?.isLive ?? isRunning
        let failed = result?.isError == true || agent?.status == .failed
        let title = live ? "Running agent \(name)" : failed ? "Agent failed: \(name)" : "Ran agent \(name)"
        ActivityLine(title: title, symbol: "arrow.triangle.branch", running: live,
                     sheet: use.toolUseID.map { .agent(threadId: key.threadId, toolUseId: $0) })
            .accessibilityIdentifier("chat.agent")
    }
}

private struct TimestampRow: View {
    let date: Date

    var body: some View {
        Text(Self.label(date))
            .font(ChatStyle.meta)
            .foregroundStyle(ChatStyle.muted)
            .frame(maxWidth: .infinity)
            .padding(.top, CCXSpace.s16)
    }

    /// "22:52 Today", "09:10 Yesterday", "14:02 Mon", "14:02 3 Dec".
    static func label(_ date: Date, now: Date = .now) -> String {
        let time = date.formatted(date: .omitted, time: .shortened)
        let cal = Calendar.current
        if cal.isDateInToday(date) { return "\(time) Today" }
        if cal.isDateInYesterday(date) { return "\(time) Yesterday" }
        if let days = cal.dateComponents([.day], from: date, to: now).day, days < 7 {
            return "\(time) \(date.formatted(.dateTime.weekday(.abbreviated)))"
        }
        return "\(time) \(date.formatted(.dateTime.day().month(.abbreviated)))"
    }
}

/// Copy and read-aloud under the last message of a turn, and when it came.
private struct TurnActions: View {
    let text: String
    let date: Date
    @State private var copied = false
    @State private var speech = Speech.shared

    var body: some View {
        HStack(spacing: 0) {
            Button {
                UIPasteboard.general.string = text
                copied = true
                Task {
                    try? await Task.sleep(for: .seconds(1.5))
                    copied = false
                }
            } label: {
                Image(systemName: copied ? "checkmark" : "square.on.square")
                    .contentTransition(.symbolEffect(.replace))
                    .frame(width: Metrics.minTap, height: Metrics.minTap)
                    .contentShape(.rect)
            }
            .accessibilityLabel("Copy")
            .sensoryFeedback(.success, trigger: copied) { _, new in new }

            Button {
                speech.toggle(text)
            } label: {
                Image(systemName: speech.speaking == text ? "stop" : "play")
                    .contentTransition(.symbolEffect(.replace))
                    .frame(width: Metrics.minTap, height: Metrics.minTap)
                    .contentShape(.rect)
            }
            .accessibilityLabel(speech.speaking == text ? "Stop reading" : "Read aloud")

            Text(date, format: .dateTime.hour().minute())
                .font(ChatStyle.meta)
                .monospacedDigit()
                .padding(.leading, CCXSpace.s8)
                .accessibilityLabel(date.formatted(date: .long, time: .shortened))
        }
        .font(.system(size: 15))
        .foregroundStyle(ChatStyle.muted)
        .buttonStyle(.plain)
        // 44 pt targets around 15 pt glyphs: the first glyph stays on the text's edge, the row keeps its height.
        .padding(.horizontal, -(Metrics.minTap - 15) / 2)
        .padding(.vertical, -(Metrics.minTap - 15) / 2)
        .padding(.top, -CCXSpace.s6)
    }
}

private struct BoundaryDivider: View {
    @Environment(\.openChatSheet) private var open
    let label: String
    let sheet: ChatSheet?

    var body: some View {
        HStack(spacing: CCXSpace.s8) {
            Rectangle().fill(Color.ccxBorderSubtle).frame(height: Metrics.hairline)
            Button { if let sheet { open(sheet) } } label: {
                HStack(spacing: CCXSpace.s4) {
                    Text(label)
                    if sheet != nil { Image(systemName: "chevron.right").imageScale(.small) }
                }
                .font(ChatStyle.meta)
                .foregroundStyle(ChatStyle.muted)
                .padding(.vertical, 12)
                .contentShape(.rect)
                .padding(.vertical, -12)
            }
            .buttonStyle(.plain)
            .allowsHitTesting(sheet != nil)
            .accessibilityRemoveTraits(sheet == nil ? .isButton : [])
            .accessibilityIdentifier("chat.compacted")
            .layoutPriority(1)
            Rectangle().fill(Color.ccxBorderSubtle).frame(height: Metrics.hairline)
        }
    }
}

// MARK: - Handoff

extension EnvironmentValues {
    /// Opens the sheet that asks about giving a thread to another agent.
    @Entry var openHandoff: (HandoffTarget) -> Void = { _ in }
}

/// "Show earlier conversation with Claude": opens the session before a handoff in a sheet.
private struct EarlierLink: View {
    @Environment(\.openChatSheet) private var open
    let threadId: String
    let session: String
    let agent: String

    var body: some View {
        Button("Show earlier conversation with \(agent)") { open(.earlier(threadId: threadId, sessionId: session, agent: agent)) }
            .buttonStyle(.plain)
            .font(ChatStyle.meta.weight(.medium))
            .foregroundStyle(Color.ccxTextLink)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity, minHeight: Metrics.minTap)
            .contentShape(.rect)
            .accessibilityIdentifier("chat.earlier")
    }
}

/// "Claude → Codex": another agent took over here. Below the line what it was given, a tap away.
private struct HandoffRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openChatSheet) private var open
    let key: TranscriptKey
    let message: TranscriptMessage
    let handoff: ChatHandoff

    var body: some View {
        let session = store.state.session(message.sessionID), thread = store.state.thread(key.threadId)
        let to = CodingAgent.name(session == nil ? thread?.agent : session?.agent)
        // The daemon names the session before it; a new session may not have arrived yet.
        let before = session?.handoffFrom ?? (thread?.handoff?.to == thread?.agentId ? thread?.handoff?.sessionID : nil)
        VStack(spacing: CCXSpace.s12) {
            if let before, before != message.sessionID { EarlierLink(threadId: key.threadId, session: before, agent: handoff.from) }
            HStack(spacing: CCXSpace.s10) {
                Rectangle().fill(Color.ccxBorderSubtle).frame(height: Metrics.hairline)
                HStack(spacing: CCXSpace.s6) {
                    Text(handoff.from)
                    Image(systemName: "arrow.right").imageScale(.small).foregroundStyle(ChatStyle.muted)
                    Text(to)
                }
                .font(ChatStyle.meta.weight(.medium))
                .foregroundStyle(Color.ccxTextSecondary)
                .layoutPriority(1)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(handoff.from) handed over to \(to)")
                .accessibilityIdentifier("chat.handoff")
                Rectangle().fill(Color.ccxBorderSubtle).frame(height: Metrics.hairline)
            }
            Button { open(.handoff(key, uuid: message.uuid, to: to)) } label: {
                HStack(spacing: CCXSpace.s10) {
                    Image(systemName: "doc.text").foregroundStyle(ChatStyle.muted)
                    Text("What \(to) was given").foregroundStyle(Color.ccxTextSecondary).multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(ChatStyle.muted)
                }
                .font(ChatStyle.activity)
                .padding(.horizontal, CCXSpace.s16)
                .padding(.vertical, CCXSpace.s8)
                .frame(minHeight: Metrics.minTap)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .well()
            .accessibilityIdentifier("chat.handoffText")
        }
    }
}

/// The agent that took over has said nothing yet; what came before is one tap away.
private struct HandedOver: View {
    let thread: CcxThread
    let handoff: ThreadHandoff

    var body: some View {
        VStack(spacing: CCXSpace.s8) {
            HStack(spacing: CCXSpace.s8) {
                if thread.isHandingOver { ProgressView().controlSize(.small) }
                Text(thread.isHandingOver ? "Handing over to \(thread.agentName)…" : "No messages yet.")
                    .font(ChatStyle.activity)
                    .foregroundStyle(Color.ccxTextSecondary)
            }
            EarlierLink(threadId: thread.id, session: handoff.sessionID, agent: CodingAgent.name(handoff.from))
        }
        .padding(ChatStyle.margin)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.handedOver")
    }
}

// MARK: - Tail: working indicator + background tasks

/// The end of the main transcript: "✻ Working for 3m 22s" and "1 task running ›". What a turn took is on its fold.
private struct TranscriptTail: View {
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    let threadId: String
    @State private var workingSince: Date?
    @State private var stopped = false
    @State private var haptic: TurnHaptic?
    @State private var haptics = 0

    var body: some View {
        let status = store.state.thread(threadId)?.status
        let stopping = store.stopping.contains(threadId)
        let working = store.isWorking(threadId)
        let running = store.runningAgents(threadId: threadId).count
        VStack(alignment: .leading, spacing: ChatStyle.rowSpacing) {
            if working, store.isOffline {
                Text("Was working when the connection dropped")
                    .font(ChatStyle.activity)
                    .foregroundStyle(ChatStyle.muted)
                    .accessibilityIdentifier("chat.wasWorking")
            } else if working {
                WorkingLine(startedAt: store.turnStarted(threadId), agent: store.state.thread(threadId)?.otherAgent, stopping: stopping)
            }
            if running > 0 {
                ActivityLine(title: running == 1 ? "1 task running" : "\(running) tasks running", symbol: "square.stack.3d.up", running: false,
                             sheet: .background(threadId: threadId))
                    .accessibilityIdentifier("chat.tasksRunning")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .animation(.smooth, value: working)
        .onChange(of: stopping) { if stopping { stopped = true } }
        .onChange(of: status, initial: true) { old, new in
            haptic = TurnHaptic.of(from: old, to: new, worked: workingSince.map { Date.now.timeIntervalSince($0) }, stopped: stopped)
            if haptic != nil, scenePhase == .active { haptics += 1 }
            if new == .working, old != .needsInput || workingSince == nil {
                workingSince = .now
                stopped = false
            }
        }
        .sensoryFeedback(trigger: haptics) { haptic == .needsYou ? .warning : .success }
    }
}

extension AppStore {
    /// Whether the last turn of a transcript goes on. A subagent works as long as it lives.
    func isTurnOpen(_ key: TranscriptKey) -> Bool {
        guard key.sessionId == nil else { return false }
        guard let agentId = key.agentId else { return isTurnOpen(key.threadId) }
        let runs = state.agents(forThread: key.threadId).filter { $0.agentID == agentId }
        return runs.isEmpty ? isTurnOpen(key.threadId) : runs.contains(where: \.isLive)
    }

    /// When the running turn began: as the terminal says, else your last message.
    func turnStarted(_ threadId: String) -> Date? {
        if let activity = activity(threadId: threadId), activity.state == .working, let started = activity.startedDate { return started }
        return feed(threadId: threadId, agentId: nil).messages.last { $0.kind == .user }?.date
    }
}

/// "✻ Working for 3m 22s", the glyph turning like the TUI's.
struct WorkingLine: View {
    let startedAt: Date?
    /// `CcxThread.otherAgent`.
    var agent: String?
    var stopping = false
    var font = ChatStyle.activity

    var body: some View {
        HStack(spacing: CCXSpace.s8) {
            WorkingMark(agent: agent, size: 16, relativeTo: .subheadline).frame(width: ChatStyle.activityIcon)
            TimelineView(.aligned(every: 1)) { ctx in
                Text(text(now: ctx.date)).font(font).monospacedDigit().foregroundStyle(ChatStyle.muted).lineLimit(1)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(text(now: .now))
        .accessibilityIdentifier("chat.working")
    }

    private func text(now: Date) -> String {
        if stopping { return "Stopping…" }
        guard let startedAt else { return "Working…" }
        return "Working for " + Format.elapsed(now.timeIntervalSince(startedAt))
    }
}

extension String {
    /// The glyph drawn as text: iOS shows a bare "✳" as its green emoji.
    var asTextGlyph: String { self + "\u{FE0E}" }
}

extension ThreadActivity {
    var startedDate: Date? { startedAt.map(Date.init(epochMs:)) }
}

// MARK: - Helpers

enum LinkText {
    private static let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)

    /// Plain text with URLs turned into underlined links (your messages are not markdown).
    static func attributed(_ text: String) -> AttributedString {
        var s = AttributedString(text)
        guard let detector, text.contains("://") || text.contains("www.") else { return s }
        let ns = text as NSString
        for match in detector.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            guard let url = match.url, let range = Range(match.range, in: text),
                  let lower = AttributedString.Index(range.lowerBound, within: s),
                  let upper = AttributedString.Index(range.upperBound, within: s) else { continue }
            s[lower..<upper].link = url
            s[lower..<upper].foregroundColor = Color.ccxTextLink
            s[lower..<upper].underlineStyle = .single
        }
        return s
    }
}

/// Moving highlight across muted text, for rows that are still running.
private struct Shimmer: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let active: Bool
    @State private var phase: CGFloat = -1

    func body(content: Content) -> some View {
        if active, !reduceMotion {
            content
                .overlay {
                    GeometryReader { geo in
                        LinearGradient(colors: [.clear, .white.opacity(0.55), .clear], startPoint: .leading,
                                       endPoint: .trailing)
                            .frame(width: geo.size.width * 0.5)
                            .offset(x: phase * geo.size.width * 1.5)
                    }
                    .mask(content)
                    .allowsHitTesting(false)
                }
                .onAppear {
                    withAnimation(.linear(duration: 1.6).repeatForever(autoreverses: false)) { phase = 1 }
                }
        } else {
            content
        }
    }
}

extension View {
    func shimmering(_ active: Bool) -> some View { modifier(Shimmer(active: active)) }
}

extension View {
    /// While this view is on screen the transcript takes streamed messages (`AppStore.feedShown`); off screen its
    /// feed is only marked stale, and reloads when shown again.
    func showsTranscript(_ key: TranscriptKey?) -> some View {
        modifier(ShowsTranscript(key: key))
    }
}

private struct ShowsTranscript: ViewModifier {
    @Environment(AppStore.self) private var store
    let key: TranscriptKey?

    func body(content: Content) -> some View {
        content.task(id: key) {
            guard let key else { return }
            store.feedShown(key)
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3600))
            }
            store.feedHidden(key)
            // Missed messages while hidden: the next appearance fetches the newest page again.
        }
    }
}
