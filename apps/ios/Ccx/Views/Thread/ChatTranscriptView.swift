import SwiftUI

/// Normalized transcript for the main agent or one subagent (SPEC §0.3: a projection of the session `.jsonl`),
/// laid out like the official Claude app: prose at full width, your messages in a navy bubble, tool calls as one
/// muted line each ("Inspected the failing run ›") that opens a sheet, the TUI's working line at the end.
struct ChatTranscriptView: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.openChatSheet) private var openSheet
    let threadId: String
    let agentId: String?
    /// A subagent row exists but its transcript does not yet (patterns §8 "pending").
    var pendingAgent = false
    /// Counts the prompts sent from here: each one brings the end, with the user's message, into view.
    var sends = 0

    @State private var atBottom = true
    /// Only the latest rows are built at first (a 2k-message transcript opens instantly); reaching the top of
    /// what is shown adds an earlier page.
    @State private var window = ChatTranscriptView.page
    static let page = 120
    /// Finished turns whose work the reader unfolded.
    @State private var folds = OpenFolds()

    var body: some View {
        let feed = store.feed(threadId: threadId, agentId: agentId)
        let rows = TurnFold.rows(feed.rows, working: agentId != nil || store.isTurnOpen(threadId), open: folds.ids)
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: ChatStyle.rowSpacing) {
                    let shown = router.chatStartsAtTop ? rows[...] : rows.suffix(window)
                    if shown.count < rows.count {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .onAppear { window += ChatTranscriptView.page * 2 }
                    } else if feed.hasOlder {
                        // Everything held is shown: fetch the page before it from the daemon.
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .accessibilityIdentifier("chat.loadingOlder")
                            .task(id: feed.olderCursor) {
                                await store.loadOlder(threadId: threadId, agentId: agentId)
                                window += ChatTranscriptView.page * 2
                            }
                    }
                    let lastId = rows.last?.id
                    let tight = ChatItem.tightRows(shown.map(\.item))
                    ForEach(shown) { row in
                        ChatRow(row: row, key: TranscriptKey(threadId: threadId, agentId: agentId),
                                isLast: row.id == lastId, folds: folds)
                            // Activity lines in a run read as one block, not as paragraphs.
                            .padding(.top, tight.contains(row.id) ? ChatStyle.activitySpacing - ChatStyle.rowSpacing : 0)
                    }
                    if agentId == nil {
                        LiveReplyRow(feed: feed)
                        TranscriptTail(threadId: threadId)
                        QueuedPrompts(feed: feed, threadId: threadId)
                    }
                    Color.clear.frame(height: 1).id(BottomAnchor.id)
                }
                .padding(.horizontal, ChatStyle.margin)
                .padding(.top, CCXSpace.s12)
                .padding(.bottom, CCXSpace.s8)
            }
            .scrollDismissesKeyboard(.interactively)
            .defaultScrollAnchor(.bottom)
            .defaultScrollAnchor(.bottom, for: .sizeChanges)
            .onScrollGeometryChange(for: Bool.self) { geo in
                geo.visibleRect.maxY >= geo.contentSize.height - 120
            } action: { _, isAtBottom in
                if isAtBottom != atBottom { atBottom = isAtBottom }
            }
            .onChange(of: feed.rows.last?.id) { _, _ in
                // Follow new messages only when already at the bottom (never yank the reader back down).
                if atBottom { withAnimation(.snappy) { proxy.scrollTo(BottomAnchor.id, anchor: .bottom) } }
            }
            .onChange(of: sends) {
                // The message itself can arrive after this: it is followed like any other from the bottom.
                atBottom = true
                withAnimation(.snappy) { proxy.scrollTo(BottomAnchor.id, anchor: .bottom) }
            }
            // Re-entering a long transcript: LazyVStack + defaultScrollAnchor(.bottom) can restore to the bottom
            // before any row is laid out and render blank until the next message arrives. Jump explicitly once
            // the view is on screen (and again on the next run loop, after lazy rows have measured).
            .onAppear {
                if router.chatStartsAtTop { return }
                proxy.scrollTo(BottomAnchor.id, anchor: .bottom)
                Task { @MainActor in
                    await Task.yield()
                    proxy.scrollTo(BottomAnchor.id, anchor: .bottom)
                }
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
                } else {
                    proxy.scrollTo(BottomAnchor.id, anchor: .bottom)
                }
                openDeepLinkedSheet(feed)
            }
            .overlay(alignment: .bottom) {
                if !atBottom && !feed.rows.isEmpty {
                    ScrollToBottomButton {
                        withAnimation(.snappy) { proxy.scrollTo(BottomAnchor.id, anchor: .bottom) }
                    }
                    .padding(.bottom, CCXSpace.s12)
                    .transition(.scale(scale: 0.6).combined(with: .opacity))
                }
            }
            .animation(.snappy(duration: 0.2), value: atBottom)
        }
        .environment(\.mediaThread, (threadId: threadId, agentId: agentId))
        .overlay {
            if pendingAgent {
                ContentUnavailableView {
                    Label("Waiting for transcript…", systemImage: "hourglass")
                } description: {
                    Text("The subagent is starting.")
                }
            } else if feed.rows.isEmpty && store.hasLoaded {
                let program = agentId == nil ? store.state.thread(threadId).flatMap(ShellState.program) : nil
                let shell = agentId == nil && store.state.thread(threadId).map { $0.kind == .terminal && $0.claudeRunning != true } == true
                ContentUnavailableView(program ?? (shell ? "Just a shell so far" : "No messages yet"),
                                       systemImage: shell ? "apple.terminal" : "text.bubble",
                                       description: Text(program != nil ? "Running in this terminal."
                                                         : shell ? "Start Claude below to chat with it here."
                                                         : agentId == nil ? "Send a prompt to start." : "This subagent has not written anything yet."))
            }
        }
        // Reload after every reconnect: transcript events may have been missed while offline.
        .task(id: LoadKey(key: TranscriptKey(threadId: threadId, agentId: agentId), epoch: store.connectionEpoch)) {
            guard !pendingAgent else { return }
            await store.loadTranscript(threadId: threadId, agentId: agentId)
        }
        .showsTranscript(TranscriptKey(threadId: threadId, agentId: agentId))
    }

    /// `-ccxSheet tool|steps|agent|background|usage` (screenshots, UI tests).
    private func openDeepLinkedSheet(_ feed: TranscriptFeed) {
        guard agentId == nil, let which = router.pendingSheet else { return }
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

    private enum BottomAnchor { static let id = "chat-bottom" }
    private struct LoadKey: Hashable { var key: TranscriptKey; var epoch: Int }
}

private struct ScrollToBottomButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "arrow.down")
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(Color.ccxTextPrimary)
                .frame(width: 40, height: 40)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .circle)
        .accessibilityLabel("Scroll to bottom")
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
    let folds: OpenFolds

    var body: some View {
        switch row.item {
        case .user(let m): UserBubble(message: m)
        case .assistant(let m): AssistantText(message: m)
        case .thinking(let m): ActivityLine(title: ChatItem.thoughtTitle([row.item]) ?? "Thought", running: false,
                                                sheet: m.hasThought ? .thinking(key, uuid: m.uuid) : nil)
        case .tool(let use, let result): AgentCallRow(key: key, use: use, result: result)
        case .orphanResult(let m):
            Text(m.content ?? "")
                .font(ChatStyle.code)
                .foregroundStyle(ChatStyle.muted)
                .lineLimit(6)
        case .boundary(let m): BoundaryDivider(label: m.compactionText)
        case .activity(let id, let items):
            ActivityLine(title: ChatItem.activityTitle(items), running: ChatItem.activityRunning(items), failed: ChatItem.failures(items),
                         sheet: ChatSheet.forGroup(key, id: id, items: items))
                .accessibilityIdentifier("chat.activity")
        case .sentFiles(let m): SentFilesView(use: m)
        case .plan(let use, let result): PlanCard(plan: ChatPlan(use: use, result: result))
        case .error(let m):
            if let error = m.chatError { ChatErrorCard(error: error) }
        case .fold(let fold): FoldRow(fold: fold) { withAnimation(.snappy) { folds.toggle(fold) } }
        case .timestamp(_, let date): TimestampRow(date: date)
        case .turnActions(_, let text):
            // The turn still running has no actions yet.
            if !(isLast && key.agentId == nil && store.state.thread(key.threadId)?.status == .working) {
                TurnActions(text: text)
            }
        case .note(let m):
            Text(m.noteText)
                .font(ChatStyle.meta)
                .foregroundStyle(ChatStyle.muted)
        }
    }
}

private struct UserBubble: View {
    let message: TranscriptMessage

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
                MessageImages(message: message, alignment: .trailing)
                SentFileChips(files: sent.files)
                if !sent.text.isEmpty {
                    Text(LinkText.attributed(sent.text))
                        .font(ChatStyle.body)
                        .foregroundStyle(Color.ccxTextPrimary)
                        .tint(Color.ccxTextLink)
                        .lineSpacing(ChatStyle.lineSpacing)
                        .textSelection(.enabled)
                        .padding(.horizontal, CCXSpace.s16)
                        .padding(.vertical, CCXSpace.s12)
                        .background(Color.ccxChatUserBubble,
                                    in: .rect(cornerRadius: ChatStyle.bubbleRadius, style: .continuous))
                        .accessibilityIdentifier("chat.user")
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
        if !feed.queued.isEmpty {
            VStack(alignment: .trailing, spacing: CCXSpace.s12) {
                ForEach(feed.queued) { prompt in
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
                                .accessibilityIdentifier("chat.queued")
                        }
                        HStack(spacing: CCXSpace.s12) {
                            Label("Queued", systemImage: "clock")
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
            MarkdownBlocksView(blocks: markdown.blocks)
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
        // No .textSelection: it would switch off the inline-code renderer. Long press copies instead.
        MarkdownText(text: message.text ?? "")
            .contextMenu {
                Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = message.text ?? "" }
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("chat.assistant")
    }
}

/// "Inspected the failing run and job ›": one muted line for a run of tool calls; opens its sheet.
struct ActivityLine: View {
    @Environment(\.openChatSheet) private var open
    let title: String
    let running: Bool
    var failed = 0
    /// Nil: nothing to open.
    let sheet: ChatSheet?

    var body: some View {
        Button {
            if let sheet { open(sheet) }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s8) {
                if failed > 0 {
                    Image(systemName: "exclamationmark.circle").font(.system(size: 13)).foregroundStyle(CCXStatus.failed.fg)
                }
                // Agent and task names can be long and meaningful: two lines before truncating (QA P2).
                Text(title)
                    .font(ChatStyle.activity)
                    .foregroundStyle(ChatStyle.muted)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .shimmering(running)
                if failed > 0 {
                    Text("· \(failed) failed").font(ChatStyle.activity).foregroundStyle(CCXStatus.failed.fg).fixedSize()
                }
                if sheet != nil {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 14, weight: .regular))
                        .foregroundStyle(ChatStyle.muted)
                }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .allowsHitTesting(sheet != nil)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// "Worked for 4m 12s ›": the work of a finished turn, shown or hidden in place.
private struct FoldRow: View {
    let fold: TurnFold
    let toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: CCXSpace.s8) {
                Text(fold.title).font(ChatStyle.activity)
                Image(systemName: "chevron.right").font(.system(size: 14)).rotationEffect(.degrees(fold.isOpen ? 90 : 0))
            }
            .foregroundStyle(ChatStyle.muted)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityValue(fold.isOpen ? "expanded" : "collapsed")
        .accessibilityIdentifier("chat.fold")
    }
}

private struct SentFileChips: View {
    let files: [SentAttachments.File]

    var body: some View {
        ForEach(files) { file in
            Label(file.name, systemImage: file.symbol)
                .font(ChatStyle.meta)
                .foregroundStyle(Color.ccxTextPrimary)
                .lineLimit(1)
                .truncationMode(.middle)
                .padding(.horizontal, CCXSpace.s12)
                .frame(height: 36)
                .background(Color.ccxChatUserBubble, in: .rect(cornerRadius: 12, style: .continuous))
                .accessibilityIdentifier("chat.sentFile")
        }
    }
}

private struct ChatErrorCard: View {
    let error: ChatError

    var body: some View {
        let tint = error.isUsageLimit ? CCXStatus.needsInput.fg : CCXStatus.failed.fg
        VStack(alignment: .leading, spacing: CCXSpace.s4) {
            Label(error.title, systemImage: "exclamationmark.triangle").fontWeight(.medium).foregroundStyle(tint)
            Text(error.text).foregroundStyle(Color.ccxTextSecondary).textSelection(.enabled)
        }
        .font(ChatStyle.activity)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(CCXSpace.s12)
        .background(tint.opacity(0.1), in: .rect(cornerRadius: 16, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("chat.error")
    }
}

private struct PlanCard: View {
    let plan: ChatPlan

    var body: some View {
        VStack(alignment: .leading, spacing: CCXSpace.s12) {
            Label(plan.title, systemImage: "list.bullet.clipboard").font(ChatStyle.activity.weight(.medium))
            if !plan.body.isEmpty { MarkdownText(text: plan.body) }
            if let footnote = plan.footnote {
                Text(footnote).font(ChatStyle.meta).foregroundStyle(ChatStyle.muted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(CCXSpace.s16)
        .background(Color.ccxChatWell, in: .rect(cornerRadius: 16, style: .continuous))
        .contextMenu {
            Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = plan.markdown }
        }
        .accessibilityIdentifier("chat.plan")
    }
}

/// A Task / Agent call: "Running agent Fix emulation tests ›" while it runs.
private struct AgentCallRow: View {
    @Environment(AppStore.self) private var store
    let key: TranscriptKey
    let use: TranscriptMessage
    let result: TranscriptMessage?

    var body: some View {
        let name = ToolSummary.title(toolName: use.name ?? "Agent", input: use.inputValue)
        let agent = use.toolUseID.flatMap { store.state.agent($0, forThread: key.threadId) }
        let live = agent?.isLive ?? (result == nil)
        let failed = result?.isError == true || agent?.status == .failed
        let title = live ? "Running agent \(name)" : failed ? "Agent failed: \(name)" : "Ran agent \(name)"
        ActivityLine(title: title, running: live,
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

/// Copy and read-aloud under the last message of a turn.
private struct TurnActions: View {
    let text: String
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
    let label: String

    var body: some View {
        HStack(spacing: CCXSpace.s8) {
            Rectangle().fill(Color.ccxBorderSubtle).frame(height: Metrics.hairline)
            Text(label).font(ChatStyle.meta).foregroundStyle(ChatStyle.muted).fixedSize()
            Rectangle().fill(Color.ccxBorderSubtle).frame(height: Metrics.hairline)
        }
    }
}

// MARK: - Tail: working indicator + background tasks

/// The end of the main transcript: the TUI's working / done line ("✶ Ideating… (17s · ↓ 1.5k tokens)",
/// "✻ Brewed for 36s") and "1 task running ›".
private struct TranscriptTail: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openChatSheet) private var open
    let threadId: String

    var body: some View {
        let thread = store.state.thread(threadId)
        let activity = store.activity(threadId: threadId)
        let running = store.runningAgents(threadId: threadId).count
        let working = store.isWorking(threadId)
        VStack(alignment: .leading, spacing: ChatStyle.rowSpacing) {
            if store.stopping.contains(threadId) {
                WorkingLine(verb: "Stopping", startedAt: nil, tokens: nil, up: false)
            } else if let activity, activity.state == .working || working {
                WorkingLine(verb: activity.state == .working ? activity.verb : "Working",
                            startedAt: activity.state == .working ? activity.startedDate : nil,
                            tokens: activity.state == .working ? activity.tokens : nil,
                            up: activity.tokensDirection == .up)
            } else if working {
                WorkingLine(verb: "Working", startedAt: lastUserDate, tokens: nil, up: false)
            } else if let activity, activity.state == .done {
                Text("\((activity.glyph ?? "✻").asTextGlyph) \(activity.verb) for \(Format.duration(Double(activity.elapsedSEC ?? 0)))")
                    .font(ChatStyle.activity)
                    .foregroundStyle(ChatStyle.muted)
                    .accessibilityIdentifier("chat.doneLine")
            }
            if running > 0 {
                ActivityLine(title: running == 1 ? "1 task running" : "\(running) tasks running", running: false,
                             sheet: .background(threadId: threadId))
                    .accessibilityIdentifier("chat.tasksRunning")
            }
        }
        .animation(.smooth, value: working)
    }

    private var lastUserDate: Date? {
        store.feed(threadId: threadId, agentId: nil).messages.last { $0.kind == .user }?.date
    }
}

/// "✶ Ideating… (17s · ↓ 1.5k tokens)": spinner glyph cycling like the TUI, verb shimmering, timer ticking locally.
struct WorkingLine: View {
    let verb: String
    let startedAt: Date?
    let tokens: Int?
    let up: Bool

    private static let frames = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"].map(\.asTextGlyph)

    var body: some View {
        TimelineView(.aligned(every: 0.12)) { ctx in
            let tick = Int(ctx.date.timeIntervalSinceReferenceDate / 0.12)
            HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s8) {
                Text(Self.frames[tick % Self.frames.count])
                    .font(ChatStyle.activity.weight(.semibold))
                    .foregroundStyle(Color.ccxChatWorking)
                    .frame(width: 14)
                HStack(alignment: .firstTextBaseline, spacing: 0) {
                    Text("\(verb)…")
                        .foregroundStyle(Color.ccxChatWorking)
                        .shimmering(true)
                    Text(detail(now: ctx.date))
                        .foregroundStyle(ChatStyle.muted)
                }
                .font(ChatStyle.activity)
                .lineLimit(1)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(verb)…\(detail(now: .now))")
        .accessibilityIdentifier("chat.working")
    }

    private func detail(now: Date) -> String {
        var parts: [String] = []
        if let startedAt { parts.append(Format.duration(now.timeIntervalSince(startedAt))) }
        if let tokens { parts.append("\(up ? "↑" : "↓") \(Format.tokens(tokens)) tokens") }
        return parts.isEmpty ? "" : " (\(parts.joined(separator: " · ")))"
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
    nonisolated(unsafe) private static let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)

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
    let active: Bool
    @State private var phase: CGFloat = -1

    func body(content: Content) -> some View {
        if active {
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
