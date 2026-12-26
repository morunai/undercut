import AVFoundation
import SwiftUI

/// What a chat row opens: a bottom sheet with its own navigation (tool → Command / Output, a run of steps, an
/// agent's prompt and steps, the background tasks). Rows only carry ids; the sheet looks the data up live, so a
/// running tool fills in while the sheet is open.
enum ChatSheet: Hashable, Identifiable {
    /// One tool call: `useId` is the uuid of its `tool_use` message.
    case tool(TranscriptKey, useId: String)
    /// The steps of an activity group (`groupId`), or every tool call of that transcript (`nil`).
    case steps(TranscriptKey, groupId: String?)
    /// A Task / Agent call (`Agent.id` is its tool_use id).
    case agent(threadId: String, toolUseId: String)
    case thinking(TranscriptKey, uuid: String)
    /// What Claude Code kept of the conversation when it compacted it.
    case summary(TranscriptKey, uuid: String)
    /// The text another agent was given to go on with the work.
    case handoff(TranscriptKey, uuid: String, to: String)
    /// The conversation before a handoff, to read.
    case earlier(threadId: String, sessionId: String, agent: String)
    case background(threadId: String)
    /// Context window and plan limits ("Usage"), from the statuslines.
    case usage(threadId: String)

    var id: Self { self }

    var threadId: String {
        switch self {
        case .tool(let key, _), .steps(let key, _), .thinking(let key, _), .summary(let key, _), .handoff(let key, _, _): key.threadId
        case .earlier(let id, _, _), .agent(let id, _), .background(let id), .usage(let id): id
        }
    }

    /// One call opens its own sheet; several open the list of steps.
    /// Nil when there is nothing to see (thoughts Claude Code left without text).
    static func forGroup(_ key: TranscriptKey, id: String, items: [ChatItem]) -> ChatSheet? {
        guard ChatItem.hasSteps(items) else { return nil }
        let tools = items.compactMap { item -> TranscriptMessage? in
            if case .tool(let use, _) = item { return use }
            return nil
        }
        if tools.count == 1, let use = tools.first { return .tool(key, useId: use.uuid) }
        if items.count == 1, case .thinking(let m) = items[0] { return .thinking(key, uuid: m.uuid) }
        return .steps(key, groupId: "activity-\(id)")
    }
}

extension EnvironmentValues {
    @Entry var openChatSheet: (ChatSheet) -> Void = { _ in }
}

// MARK: - Host

/// The sheet: a navigation stack (back button on pushed pages, close on the root), the app's surface colour.
struct ChatSheetHost: View {
    @Environment(\.dismiss) private var dismiss
    let root: ChatSheet
    @State private var path: [ChatSheet] = []
    @State private var detent: PresentationDetent

    init(root: ChatSheet) {
        self.root = root
        // Every sheet opens at half height (short lists leave no empty screen); drag up for more.
        // A whole conversation is read, not looked up.
        let isConversation = if case .earlier = root { true } else { false }
        _detent = State(initialValue: isConversation ? .large : .medium)
    }

    var body: some View {
        NavigationStack(path: $path) {
            ChatSheetPage(sheet: root)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button(role: .close) { dismiss() }
                            .tint(Color.ccxTextPrimary)
                            .accessibilityIdentifier("sheet.close")
                    }
                }
                .navigationDestination(for: ChatSheet.self) { ChatSheetPage(sheet: $0) }
        }
        .environment(\.openChatSheet, { path.append($0) })
        .environment(\.wellFill, .ccxFillHover)
        .opensLinks(threadId: root.threadId)
        .tint(Color.ccxTextPrimary)
        .presentationDetents([.medium, .large], selection: $detent)
        .sheetSurface()
    }
}

private struct ChatSheetPage: View {
    let sheet: ChatSheet

    var body: some View {
        Group {
            switch sheet {
            case .tool(let key, let useId): ToolDetailPage(key: key, useId: useId)
            case .steps(let key, let groupId): StepsPage(key: key, groupId: groupId)
            case .agent(let threadId, let toolUseId): AgentPage(threadId: threadId, toolUseId: toolUseId)
            case .thinking(let key, let uuid): MessagePage(title: "Thinking", key: key, uuid: uuid) { $0.text }
            case .summary(let key, let uuid): MessagePage(title: "Summary", key: key, uuid: uuid) { $0.summary }
            case .handoff(let key, let uuid, let to): HandoffTextPage(key: key, uuid: uuid, to: to)
            case .earlier(let threadId, let sessionId, let agent):
                ChatTranscriptView(threadId: threadId, agentId: nil, sessionId: sessionId)
                    // As in the chat it was, not raised like the rest of a sheet: a message bubble is lost there.
                    .environment(\.wellFill, .ccxChatWell)
                    .background(Color.ccxSurfaceBase)
                    .toolbarBackground(Color.ccxSurfaceBase, for: .navigationBar)
                    .toolbarBackgroundVisibility(.visible, for: .navigationBar)
                    .navigationTitle("Earlier Conversation with \(agent)")
                    .accessibilityIdentifier("sheet.earlier")
            case .background(let threadId): BackgroundTasksPage(threadId: threadId)
            case .usage(let threadId): UsagePage(threadId: threadId)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .background(Color.ccxSurfaceRaised)
    }
}

// MARK: - Lookups

extension TranscriptFeed {
    /// Every tool call in order (inside activity groups and agent rows).
    var toolCalls: [(use: TranscriptMessage, result: TranscriptMessage?)] {
        var out: [(TranscriptMessage, TranscriptMessage?)] = []
        _ = firstCall { use, result in
            out.append((use, result))
            return false
        }
        return out
    }

    func toolCall(useId: String) -> (use: TranscriptMessage, result: TranscriptMessage?)? {
        firstCall { use, _ in use.uuid == useId }
    }

    func toolCall(toolUseId: String) -> (use: TranscriptMessage, result: TranscriptMessage?)? {
        firstCall { use, _ in use.toolUseID == toolUseId }
    }

    /// Sheets look their call up at every event: in the rows themselves, without a list of all calls.
    private func firstCall(where matches: (TranscriptMessage, TranscriptMessage?) -> Bool) -> (use: TranscriptMessage, result: TranscriptMessage?)? {
        for row in rows {
            switch row.item {
            case .tool(let use, let result), .plan(let use, let result):
                if matches(use, result) { return (use, result) }
            case .activity(_, let steps):
                for case .tool(let use, let result) in steps where matches(use, result) { return (use, result) }
            default: break
            }
        }
        return nil
    }

    func group(_ id: String) -> [ChatItem]? {
        if case .activity(_, let steps)? = rows.first(where: { $0.id == id })?.item { return steps }
        return nil
    }

    func message(_ uuid: String) -> TranscriptMessage? { messages.first { $0.uuid == uuid } }
}

// MARK: - Tool detail ("Bash": description, Command, Output)

private struct ToolDetailPage: View {
    @Environment(AppStore.self) private var store
    let key: TranscriptKey
    let useId: String

    var body: some View {
        let feed = store.feed(key)
        let call = feed.toolCall(useId: useId)
        ScrollView {
            if let call {
                let isOver = call.result == nil && !ChatItem.unfinished(feed.rows, turnOpen: store.isTurnOpen(key)).contains(useId)
                ToolDetail(use: call.use, result: call.result, isOver: isOver).equatable()
            } else {
                ContentUnavailableView("Not in the transcript", systemImage: "questionmark.square.dashed")
            }
        }
        .navigationTitle(call?.use.name ?? "Tool")
        .accessibilityIdentifier("sheet.tool")
    }
}

/// What one call did. Equatable: the page looks its call up again at every message of the chat, and the diff and the output
/// are worked out only when the call itself changed.
struct ToolDetail: View, Equatable {
    let name: String
    let input: JSONValue?
    let isCut: Bool
    let result: TranscriptMessage?
    /// It never got a result, and none will come.
    let isOver: Bool

    init(use: TranscriptMessage, result: TranscriptMessage?, isOver: Bool) {
        name = use.name ?? "Tool"
        input = use.inputValue
        isCut = use.truncated == true
        self.result = result
        self.isOver = isOver
    }

    nonisolated static func == (a: ToolDetail, b: ToolDetail) -> Bool {
        a.name == b.name && a.isCut == b.isCut && a.isOver == b.isOver && a.result?.uuid == b.result?.uuid
            && a.result?.isError == b.result?.isError && a.result?.truncated == b.result?.truncated
            && a.result?.content == b.result?.content && a.input == b.input
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CCXSpace.s24) {
            Text(input?["description"]?.stringValue ?? ToolSummary.title(toolName: name, input: input))
                .font(ChatStyle.body)
                .foregroundStyle(Color.ccxTextPrimary)
                .lineSpacing(ChatStyle.lineSpacing)
                .padding(.horizontal, CCXSpace.s16)
                .frame(maxWidth: .infinity, alignment: .leading)
            ForEach(ToolSections.sections(name: name, input: input, result: result, isCut: isCut, isOver: isOver)) { section in
                SectionWell(section: section)
            }
        }
        .padding(.horizontal, CCXSpace.s20)
        .padding(.top, CCXSpace.s8)
        .padding(.bottom, CCXSpace.s32)
    }
}

/// Label + copy button + well.
private struct SectionWell: View {
    let section: ToolSections.Section

    var body: some View {
        VStack(alignment: .leading, spacing: CCXSpace.s4) {
            HStack(spacing: CCXSpace.s8) {
                Text(section.label)
                    .font(ChatStyle.sectionLabel)
                    .foregroundStyle(section.isError ? CCXStatus.failed.fg : ChatStyle.muted)
                if case .diff(let diff, _) = section.body { DiffCounts(diff: diff) }
                Spacer()
                switch section.body {
                case .code(let text, _), .output(let text, _): CopyButton(text: text)
                case .diff(let diff, let new): CopyDiffButton(diff: diff, new: new)
                case .placeholder: EmptyView()
                }
            }
            .frame(minHeight: Metrics.minTap)
            .padding(.leading, CCXSpace.s16)
            switch section.body {
            case .code(let text, let language):
                CodeBlock(code: text, language: language)
            case .output(let text, let fromEnd):
                OutputWell(output: ToolOutput(text, fromEnd: fromEnd))
            case .diff(let diff, _):
                DiffWell(diff: diff)
            case .placeholder(let text):
                Text(text)
                    .font(ChatStyle.body)
                    .foregroundStyle(ChatStyle.muted)
                    .shimmering(section.isRunning)
                    .padding(CCXSpace.s16)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .well()
            }
            if let footnote = section.footnote {
                Text(footnote)
                    .font(ChatStyle.meta)
                    .foregroundStyle(ChatStyle.muted)
                    .padding(.horizontal, CCXSpace.s16)
                    .padding(.top, CCXSpace.s4)
            }
        }
    }
}

/// A tool's output: of a long one the part that matters, the rest at a tap.
private struct OutputWell: View {
    let output: ToolOutput
    @State private var showsAll = false

    var body: some View {
        if let excerpt = output.excerpt {
            VStack(alignment: .leading, spacing: 0) {
                if !showsAll {
                    Button("Show All \(output.lineCount) Lines") { showsAll = true }
                        .buttonStyle(.plain)
                        .font(ChatStyle.meta.weight(.medium))
                        .foregroundStyle(Color.ccxTextLink)
                        .frame(minHeight: Metrics.minTap)
                        .contentShape(.rect)
                        .accessibilityIdentifier("output.showAll")
                }
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array((showsAll ? output.pieces : [excerpt]).enumerated()), id: \.offset) { _, piece in
                        Text(piece).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .font(ChatStyle.code)
                .foregroundStyle(Color.ccxTextPrimary)
                .textSelection(.enabled)
            }
            .padding(.horizontal, CCXSpace.s16)
            .padding(.top, showsAll ? CCXSpace.s16 : 0)
            .padding(.bottom, CCXSpace.s16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .well()
        } else {
            CodeBlock(code: output.text)
        }
    }
}

struct CopyButton: View {
    let text: String
    @State private var copied = false

    var body: some View {
        Button {
            UIPasteboard.general.string = text
            copied = true
            Task {
                try? await Task.sleep(for: .seconds(1.5))
                copied = false
            }
        } label: {
            Image(systemName: copied ? "checkmark" : "square.on.square")
                .font(.system(size: 15))
                .foregroundStyle(ChatStyle.muted)
                .contentTransition(.symbolEffect(.replace))
                .frame(width: Metrics.minTap, height: Metrics.minTap)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Copy")
        .sensoryFeedback(.success, trigger: copied) { _, new in new }
    }
}

/// The text as it is after the change, or the change itself.
private struct CopyDiffButton: View {
    let diff: LineDiff
    let new: String
    @State private var copies = 0

    var body: some View {
        Menu {
            Button("Copy New Text", systemImage: "doc.on.doc") { copy(new) }
            Button("Copy Diff", systemImage: "plus.forwardslash.minus") { copy(diff.text) }
        } label: {
            Image(systemName: "square.on.square")
                .font(.system(size: 15))
                .foregroundStyle(ChatStyle.muted)
                .frame(width: Metrics.minTap, height: Metrics.minTap)
                .contentShape(.rect)
        }
        .accessibilityLabel("Copy")
        .sensoryFeedback(.success, trigger: copies)
    }

    private func copy(_ text: String) {
        UIPasteboard.general.string = text
        copies += 1
    }
}

// MARK: - Steps ("Ran 16 commands")

private struct StepsPage: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openChatSheet) private var open
    let key: TranscriptKey
    let groupId: String?

    var body: some View {
        let feed = store.feed(key)
        let items: [ChatItem] = groupId.flatMap { feed.group($0) }
            ?? feed.toolCalls.map { ChatItem.tool(use: $0.use, result: $0.result) }
        let steps = items.filter {
            if case .tool = $0 { return true }
            if case .thinking(let m) = $0 { return m.hasThought }
            return false
        }
        let unfinished = ChatItem.unfinished(feed.rows, turnOpen: store.isTurnOpen(key))
        ScrollView {
            if steps.isEmpty { NoSteps(load: feed.load) }
            LazyVStack(alignment: .leading, spacing: 0) {
                if groupId == nil, feed.hasOlder {
                    LoadEarlierSteps(key: key)
                }
                ForEach(Array(steps.enumerated()), id: \.element.id) { index, item in
                    StepRow(item: item, isLast: index == steps.count - 1, running: unfinished.contains(item.id)) {
                        switch item {
                        case .tool(let use, _):
                            open(ChatItem.isAgentCall(use.name) && use.toolUseID != nil
                                 ? .agent(threadId: key.threadId, toolUseId: use.toolUseID!)
                                 : .tool(key, useId: use.uuid))
                        case .thinking(let m): open(.thinking(key, uuid: m.uuid))
                        default: break
                        }
                    }
                }
            }
            .padding(.horizontal, CCXSpace.s20)
            .padding(.bottom, CCXSpace.s32)
        }
        .navigationTitle(steps.isEmpty ? "Steps" : ChatItem.activitySummary(items))
        .task(id: TranscriptLoad(key: key, epoch: store.connectionEpoch)) {
            await store.loadTranscript(key)
        }
        .showsTranscript(key)
        .accessibilityIdentifier("sheet.steps")
    }
}

/// In the place of the steps while there are none to show.
private struct NoSteps: View {
    let load: TranscriptFeed.Load

    var body: some View {
        Group {
            switch load {
            case .loading: ProgressView()
            case .loaded: ContentUnavailableView("No steps yet", systemImage: "list.bullet")
            case .failed: ContentUnavailableView("Couldn't load the steps", systemImage: "wifi.exclamationmark")
            }
        }
        .frame(maxWidth: .infinity, minHeight: 200)
    }
}

/// The transcript's earlier pages are not loaded yet (long agents): fetch the page before what is held.
private struct LoadEarlierSteps: View {
    @Environment(AppStore.self) private var store
    let key: TranscriptKey
    @State private var loading = false

    var body: some View {
        Button {
            loading = true
            Task {
                await store.loadOlder(key)
                loading = false
            }
        } label: {
            HStack(spacing: CCXSpace.s8) {
                if loading { ProgressView().controlSize(.small) }
                Text("Load earlier steps")
                    .font(ChatStyle.body)
                    .foregroundStyle(Color.ccxTextLink)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, CCXSpace.s12)
        }
        .buttonStyle(.plain)
        .disabled(loading)
        .accessibilityIdentifier("steps.loadOlder")
    }
}

private struct StepRow: View {
    let item: ChatItem
    let isLast: Bool
    let running: Bool
    let action: () -> Void
    @ScaledMetric(relativeTo: .body) private var line: CGFloat = 24

    var body: some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: CCXSpace.s16) {
                StepIcon(item: item).frame(width: line, height: line)
                HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s8) {
                    Text(title)
                        .font(ChatStyle.body)
                        .foregroundStyle(Color.ccxTextPrimary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                        .shimmering(running)
                    Spacer(minLength: 0)
                    if failed { Text("Failed").font(ChatStyle.meta).foregroundStyle(CCXStatus.failed.fg) }
                    Image(systemName: "chevron.right")
                        .font(.system(size: 14, weight: .regular))
                        .foregroundStyle(Color.ccxBorderControl)
                }
                .frame(minHeight: line)
            }
            .padding(.vertical, 18)
            .background(alignment: .topLeading) {
                // From this icon to the next one.
                if !isLast {
                    Rectangle()
                        .fill(Color.ccxBorderStrong)
                        .frame(width: Metrics.hairline)
                        .frame(maxHeight: .infinity)
                        .padding(.top, 18 + line + CCXSpace.s4)
                        .padding(.bottom, CCXSpace.s4 - 18)
                        .frame(width: line)
                }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityValue(running ? "running" : failed ? "failed" : "")
    }

    private var failed: Bool { ChatItem.failures([item]) > 0 }

    private var title: String {
        switch item {
        case .tool(let use, _): ToolSummary.title(toolName: use.name ?? "Tool", input: use.inputValue)
        case .thinking: ChatItem.thoughtTitle([item]) ?? "Thought"
        default: ""
        }
    }
}

/// ">_" for shell steps (like the Claude app), an SF Symbol for the rest.
struct StepIcon: View {
    let item: ChatItem

    var body: some View {
        switch item {
        case .tool(let use, let result):
            let name = use.name ?? ""
            Group {
                if ["Bash", "BashOutput", "KillShell"].contains(name) {
                    Text(">_").font(.system(size: 17, weight: .light, design: .monospaced))
                } else {
                    Image(systemName: ToolSummary.symbol(for: name)).font(.system(size: 14))
                }
            }
            .foregroundStyle(result?.isError == true ? CCXStatus.failed.fg : ChatStyle.muted)
        case .thinking:
            Image(systemName: "brain").font(.system(size: 14)).foregroundStyle(ChatStyle.muted)
        default:
            EmptyView()
        }
    }
}

/// One long text of the transcript: a thought, the summary of a compaction.
private struct MessagePage: View {
    @Environment(AppStore.self) private var store
    let title: String
    let key: TranscriptKey
    let uuid: String
    let part: (TranscriptMessage) -> String?

    var body: some View {
        let message = store.feed(key).message(uuid)
        let text = message.flatMap(part) ?? ""
        ScrollView {
            VStack(alignment: .leading, spacing: CCXSpace.s8) {
                MarkdownText(text: text)
                if message?.truncated == true { ShownInPart() }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, CCXSpace.s24)
            .padding(.vertical, CCXSpace.s8)
        }
        .toolbar { ToolbarItem(placement: .topBarTrailing) { CopyButton(text: text) } }
        .navigationTitle(title)
    }
}

private struct HandoffTextPage: View {
    @Environment(AppStore.self) private var store
    let key: TranscriptKey
    let uuid: String
    let to: String

    var body: some View {
        let message = store.feed(key).message(uuid)
        let text = message?.handoff?.text ?? ""
        ScrollView {
            VStack(alignment: .leading, spacing: CCXSpace.s8) {
                PlainLongText(text: text)
                if message?.truncated == true { ShownInPart() }
            }
            .padding(.horizontal, CCXSpace.s20)
            .padding(.vertical, CCXSpace.s8)
        }
        .toolbar { ToolbarItem(placement: .topBarTrailing) { CopyButton(text: text) } }
        .navigationTitle("What \(to) Was Given")
        .accessibilityIdentifier("sheet.handoff")
    }
}

// MARK: - Agent ("Agent": Prompt, Ran 17 commands ›, Running… / Output)

private struct AgentPage: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openChatSheet) private var open
    let threadId: String
    let toolUseId: String

    var body: some View {
        let agent = store.state.agent(toolUseId, forThread: threadId)
        let main = store.feed(threadId: threadId, agentId: nil)
        let call = main.toolCall(toolUseId: toolUseId)
        let agentKey = agent?.agentID.map { TranscriptKey(threadId: threadId, agentId: $0) }
        let feed = agentKey.map { store.feed(threadId: threadId, agentId: $0.agentId) }
        let steps = feed?.toolCalls ?? []
        let live = agent?.isLive ?? (call.map { ChatItem.unfinished(main.rows, turnOpen: store.isTurnOpen(threadId)).contains($0.use.uuid) } ?? false)
        let prompt = call?.use.inputValue?["prompt"]?.stringValue
            ?? feed?.messages.first { $0.kind == .user }?.text

        ScrollView {
            VStack(alignment: .leading, spacing: CCXSpace.s20) {
                if let prompt {
                    VStack(alignment: .leading, spacing: CCXSpace.s10) {
                        Text("Prompt")
                            .font(ChatStyle.sectionLabel)
                            .foregroundStyle(ChatStyle.muted)
                            .padding(.horizontal, CCXSpace.s20)
                        PromptWell(text: prompt)
                    }
                }
                VStack(alignment: .leading, spacing: CCXSpace.s20) {
                    if let agentKey, feed?.hasOlder == true {
                        LoadEarlierSteps(key: agentKey)
                    }
                    if !steps.isEmpty, let agentKey {
                        ActivityLine(title: ChatItem.activitySummary(steps.map { .tool(use: $0.use, result: $0.result) }),
                                     symbol: "list.bullet", running: false, sheet: .steps(agentKey, groupId: nil))
                    }
                    if live {
                        if let last = steps.last, last.result == nil {
                            CurrentStepRow(title: ToolSummary.runningTitle(toolName: last.use.name ?? "Tool",
                                                                           input: last.use.inputValue),
                                           sheet: agentKey.map { .tool($0, useId: last.use.uuid) })
                        }
                        Text(store.isOffline ? "Was running when the connection dropped" : agent?.status == .starting ? "Starting…" : "Running…")
                            .font(ChatStyle.body)
                            .foregroundStyle(ChatStyle.muted)
                            .shimmering(!store.isOffline)
                    }
                }
                .padding(.horizontal, CCXSpace.s20)
                let output = live ? nil : output(call: call, feed: feed)
                if output == nil, prompt == nil, steps.isEmpty, !live { NoSteps(load: feed?.load ?? .loaded) }
                if let output {
                    let failed = agent?.status == .failed || call?.result?.isError == true
                    VStack(alignment: .leading, spacing: CCXSpace.s4) {
                        HStack {
                            Text(failed ? "Error" : "Output")
                                .font(ChatStyle.sectionLabel)
                                .foregroundStyle(failed ? CCXStatus.failed.fg : ChatStyle.muted)
                            Spacer()
                            CopyButton(text: output)
                        }
                        .padding(.leading, CCXSpace.s20)
                        MarkdownText(text: output)
                            .textSelection(.enabled)
                            .padding(CCXSpace.s16)
                            .well()
                        if call?.result?.truncated == true {
                            ShownInPart(what: "output").padding(.horizontal, CCXSpace.s16).padding(.top, CCXSpace.s4)
                        }
                    }
                }
            }
            .padding(.horizontal, CCXSpace.s16)
            .padding(.top, CCXSpace.s8)
            .padding(.bottom, CCXSpace.s32)
        }
        // The agent's own name ("Explore: reconcile"), as it was tapped.
        .navigationTitle([agent?.label, call?.use.inputValue?["description"]?.stringValue]
            .compactMap { $0 }.first { !$0.isEmpty } ?? "Agent")
        .task(id: agentKey.map { TranscriptLoad(key: $0, epoch: store.connectionEpoch) }) {
            if let agentKey { await store.loadTranscript(threadId: threadId, agentId: agentKey.agentId) }
        }
        .showsTranscript(agentKey)
        .accessibilityIdentifier("sheet.agent")
    }

    /// The Task result, else the subagent's last prose.
    private func output(call: (use: TranscriptMessage, result: TranscriptMessage?)?, feed: TranscriptFeed?) -> String? {
        if let text = call?.result?.content, !text.isEmpty { return text }
        return feed?.messages.last { $0.kind == .assistantText || $0.kind == .agentMessage }?.text
    }
}

/// "– Exploring extension layout ›": what a running agent is doing now (orange dash, like the Claude app).
private struct CurrentStepRow: View {
    @Environment(\.openChatSheet) private var open
    let title: String
    let sheet: ChatSheet?

    var body: some View {
        Button {
            if let sheet { open(sheet) }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s16) {
                Text("–").font(ChatStyle.body.weight(.bold)).foregroundStyle(Color.ccxChatWorking)
                Text(title)
                    .font(ChatStyle.body)
                    .foregroundStyle(Color.ccxTextSecondary)
                    .lineLimit(2)
                    .shimmering(true)
                Image(systemName: "chevron.right")
                    .font(.system(size: 14))
                    .foregroundStyle(ChatStyle.muted)
            }
            .padding(.leading, CCXSpace.s12)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }
}

/// The prompt, its first lines.
private struct PromptWell: View {
    let text: String

    var body: some View {
        SelfClamped(height: 132, isLong: text.count > 600) {
            Text(LinkText.attributed(text)).chatBody().textSelection(.enabled)
        }
        .padding(CCXSpace.s20)
        .well(radius: 26)
    }
}

// MARK: - Background tasks

/// Running subagents and background shells, then the ones that ended (SPEC §6, the Claude app's
/// "Background tasks" sheet). A subagent opens its Agent page.
private struct BackgroundTasksPage: View {
    @Environment(AppStore.self) private var store
    let threadId: String
    @State private var showRunning = true
    @State private var showEnded = false
    @State private var showAllEnded = false
    private static let firstEnded = 30

    var body: some View {
        let running = store.runningAgents(threadId: threadId)
        let ended = store.state.agents(forThread: threadId)
            .filter { !$0.isLive }
            .sorted { ($0.endedAt ?? $0.startedAt) > ($1.endedAt ?? $1.startedAt) }
        ScrollView {
            LazyVStack(alignment: .leading, spacing: CCXSpace.s12) {
                group(title: "Running", count: running.count, expanded: $showRunning, agents: running)
                if !ended.isEmpty {
                    group(title: "Finished", count: ended.count, expanded: $showEnded, agents: showAllEnded ? ended : Array(ended.prefix(Self.firstEnded)))
                        .padding(.top, CCXSpace.s4)
                    if showEnded, !showAllEnded, ended.count > Self.firstEnded {
                        Button("Show \(ended.count - Self.firstEnded) More") { showAllEnded = true }
                            .buttonStyle(.plain)
                            .font(ChatStyle.sectionLabel)
                            .foregroundStyle(Color.ccxTextLink)
                            .frame(maxWidth: .infinity, minHeight: Metrics.minTap)
                            .contentShape(.rect)
                            .accessibilityIdentifier("background.showMore")
                    }
                }
                if running.isEmpty && ended.isEmpty {
                    Text("No background tasks")
                        .font(ChatStyle.body)
                        .foregroundStyle(ChatStyle.muted)
                        .padding(.top, CCXSpace.s24)
                        .frame(maxWidth: .infinity)
                }
            }
            .padding(.horizontal, CCXSpace.s16)
            .padding(.top, CCXSpace.s4)
            .padding(.bottom, CCXSpace.s32)
            .animation(.snappy, value: running.map(\.id))
        }
        .navigationTitle("Background Tasks")
        .accessibilityIdentifier("sheet.background")
    }

    @ViewBuilder
    private func group(title: String, count: Int, expanded: Binding<Bool>, agents: [Agent]) -> some View {
        Button {
            withAnimation(.snappy) { expanded.wrappedValue.toggle() }
        } label: {
            HStack(spacing: CCXSpace.s6) {
                Text("\(title) \(count)")
                Image(systemName: "chevron.down")
                    .font(.system(size: 11, weight: .semibold))
                    .rotationEffect(.degrees(expanded.wrappedValue ? 0 : -90))
            }
            .font(ChatStyle.sectionLabel)
            .foregroundStyle(ChatStyle.muted)
            .padding(.horizontal, CCXSpace.s8)
            .frame(maxWidth: .infinity, minHeight: Metrics.minTap, alignment: .leading)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("background.\(title.lowercased())")
        if expanded.wrappedValue {
            ForEach(agents) { TaskCard(agent: $0, threadId: threadId) }
        }
    }
}

private struct TaskCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openChatSheet) private var open
    let agent: Agent
    let threadId: String

    var body: some View {
        // Looked up in the transcript: once.
        let destination = self.destination
        HStack(spacing: CCXSpace.s12) {
            Button {
                if let sheet = destination { open(sheet) }
            } label: {
                HStack(alignment: .top, spacing: CCXSpace.s12) {
                    Group {
                        if agent.kind == .shell {
                            Text(">_").font(.system(size: 14, design: .monospaced))
                        } else {
                            Image(systemName: "diamond").font(.system(size: 14))
                        }
                    }
                    .foregroundStyle(ChatStyle.muted)
                    .frame(width: 20, height: 22)
                    VStack(alignment: .leading, spacing: CCXSpace.s2) {
                        HStack(spacing: CCXSpace.s6) {
                            Text(agent.label)
                                .font(ChatStyle.body)
                                .foregroundStyle(Color.ccxTextPrimary)
                                .lineLimit(2)
                            if destination != nil {
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(ChatStyle.muted)
                            }
                        }
                        subtitle
                            .font(ChatStyle.meta)
                            .foregroundStyle(ChatStyle.muted)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            // A shell task with nothing to open is not a button, to touch or to VoiceOver.
            .allowsHitTesting(destination != nil)
            .accessibilityRemoveTraits(destination == nil ? .isButton : [])

            // No stop control: stopping one task has no API yet (SPEC §1 "Later"), so none is drawn (QA P1 #10).
            if !agent.isLive {
                Text(agent.status.label)
                    .font(ChatStyle.meta)
                    .foregroundStyle(agent.status.ccxStatus.fg)
            }
        }
        .padding(.horizontal, CCXSpace.s16)
        .padding(.vertical, CCXSpace.s12)
        .well(radius: ChatStyle.cardRadius)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("background.task")
    }

    private var destination: ChatSheet? {
        if agent.kind == .subagent { return .agent(threadId: threadId, toolUseId: agent.id) }
        let feed = store.feed(threadId: threadId, agentId: nil)
        return feed.toolCall(toolUseId: agent.id).map { .tool(TranscriptKey(threadId: threadId, agentId: nil), useId: $0.use.uuid) }
    }

    @ViewBuilder private var subtitle: some View {
        let kind = agent.kind == .shell ? "Shell" : "Agent"
        if agent.isLive, store.isOffline {
            Text("\(kind) · was running when the connection dropped")
        } else if agent.isLive {
            TimelineView(.aligned(every: 1)) { ctx in
                Text("\(kind) · \(Format.elapsed(ctx.date.timeIntervalSince(agent.startedDate)))")
                    .monospacedDigit()
            }
        } else if let end = agent.endedDate {
            Text("\(kind) · ran \(Format.elapsed(end.timeIntervalSince(agent.startedDate))) · \(Format.ago(end))")
        } else {
            Text(kind)
        }
    }
}

// MARK: - Usage

/// The Claude app's "Usage" sheet, from what Claude Code's statusline reports: this thread's context window, and
/// the account's 5-hour and weekly limits (any thread's sample counts, `AccountLimits`). Nothing is invented: a
/// figure Claude has not reported yet is left out.
private struct UsagePage: View {
    @Environment(AppStore.self) private var store
    let threadId: String

    var body: some View {
        let line = store.statusline(threadId)
        let thread = store.state.thread(threadId)
        TimelineView(.aligned(every: 30)) { ctx in
            let now = ctx.date
            let lines = store.state.statuslines.values
            // Another agent has an account of its own: Claude's limits say nothing about it.
            let other = thread?.otherAgent.map { agent in store.state.agentLimits(now: now).first { $0.agent == agent }?.windows ?? [] }
            let five = other == nil ? AccountLimits.fiveHour(lines, now: now) : nil
            let seven = other == nil ? AccountLimits.sevenDay(lines, now: now) : nil
            let hasLimits = five != nil || seven != nil || other?.isEmpty == false
            ScrollView {
                VStack(alignment: .leading, spacing: CCXSpace.s12) {
                    if hasLimits {
                        label("Plan Limits")
                        ForEach(other ?? []) { meter($0.name, $0.limit.shownPct, caption: reset($0.limit, now: now)) }
                        if let five { meter("Current session", five.shownPct, caption: reset(five, now: now)) }
                        if let seven { meter("Weekly", seven.shownPct, caption: reset(seven, now: now)) }
                    }
                    let hasContext = line.map { $0.contextPct != nil || $0.contextTokens != nil } ?? false
                    if let line, hasContext {
                        label("This thread").padding(.top, hasLimits ? CCXSpace.s12 : 0)
                        meter("Context window", line.contextPct, caption: ContextWindow.caption(line))
                    }
                    if !hasLimits && !hasContext {
                        Text("\(thread?.agentName ?? CodingAgent.name(nil)) reports usage after its next reply.")
                            .font(ChatStyle.body)
                            .foregroundStyle(ChatStyle.muted)
                            .frame(maxWidth: .infinity)
                            .padding(.top, CCXSpace.s24)
                    }
                    footer(line, limits: [five, seven] + (other ?? []).map(\.limit), now: now)
                }
                .padding(.horizontal, CCXSpace.s16)
                .padding(.top, CCXSpace.s20)
                .padding(.bottom, CCXSpace.s32)
            }
            .opacity(store.isOffline ? CCXOpacity.stale : 1)
        }
        .navigationTitle("Usage")
        .accessibilityIdentifier("sheet.usage")
    }

    private func label(_ text: String) -> some View {
        Text(text)
            .font(ChatStyle.sectionLabel)
            .foregroundStyle(ChatStyle.muted)
            .padding(.horizontal, CCXSpace.s8)
    }

    private func meter(_ title: String, _ pct: Double?, caption: String?) -> some View {
        VStack(alignment: .leading, spacing: CCXSpace.s8) {
            HStack(alignment: .firstTextBaseline) {
                Text(title)
                    .font(ChatStyle.body)
                    .foregroundStyle(Color.ccxTextPrimary)
                Spacer(minLength: CCXSpace.s8)
                if let pct {
                    Text("\(Format.pct(pct)) used")
                        .font(ChatStyle.meta)
                        .monospacedDigit()
                        .foregroundStyle(Color.ccxTextSecondary)
                }
            }
            if let pct { UsageBar(pct: pct) }
            if let caption {
                Text(caption)
                    .font(ChatStyle.meta)
                    .monospacedDigit()
                    .foregroundStyle(ChatStyle.muted)
            }
        }
        .padding(CCXSpace.s16)
        .well(radius: ChatStyle.cardRadius)
        .accessibilityElement(children: .combine)
    }

    /// "Resets in 3h 9m · 04:39", "Resets Thu 10:59", "Reset 5m ago".
    private func reset(_ w: LimitWindow, now: Date) -> String? {
        guard let r = w.resetsAt else { return nil }
        if w.rolledOver { return "Reset \(AccountLimits.span(now.timeIntervalSince(r))) ago" }
        let left = r.timeIntervalSince(now)
        let time = r.formatted(date: .omitted, time: .shortened)
        if left < 86_400 { return "Resets in \(AccountLimits.span(left)) · \(time)" }
        return "Resets \(r.formatted(.dateTime.weekday(.abbreviated))) \(time)"
    }

    @ViewBuilder
    private func footer(_ line: Statusline?, limits: [LimitWindow?], now: Date) -> some View {
        let updated = (limits.map { $0?.updatedAt } + [line.map { Date(timeIntervalSince1970: Double($0.updatedAt) / 1000) }])
            .compactMap { $0 }.max()
        let parts = [line?.model, line?.costUsd.map { "\(Format.usd($0)) this session" },
                     updated.map { "updated \(Format.ago($0, now: now))" }].compactMap { $0 }
        if !parts.isEmpty {
            Text(parts.joined(separator: " · "))
                .font(ChatStyle.meta)
                .foregroundStyle(ChatStyle.muted)
                .padding(.horizontal, CCXSpace.s8)
                .padding(.top, CCXSpace.s4)
        }
    }
}

/// A rounded bar, amber and red at the meter thresholds.
private struct UsageBar: View {
    let pct: Double

    var body: some View {
        let fraction = min(max(pct / 100, 0), 1)
        let color: Color = pct >= CCXMeter.critical ? .ccxMeterCritical : pct >= CCXMeter.warn ? .ccxMeterWarn : .ccxMeterFill
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(Color.ccxBorderDefault)
                Capsule().fill(color).frame(width: max(fraction > 0 ? 6 : 0, geo.size.width * fraction))
            }
        }
        .frame(height: 6)
        .animation(.snappy, value: fraction)
    }
}

// MARK: - Read aloud

@MainActor
@Observable
final class Speech: NSObject, AVSpeechSynthesizerDelegate {
    static let shared = Speech()
    private(set) var speaking: String?
    @ObservationIgnored private let synth = AVSpeechSynthesizer()
    @ObservationIgnored private var utterance: ObjectIdentifier?

    override init() {
        super.init()
        synth.delegate = self
    }

    func toggle(_ text: String) {
        let again = speaking == text
        synth.stopSpeaking(at: .immediate)
        speaking = nil
        guard !again else { return }
        // Heard with the ring switch off; music of other apps is lowered meanwhile and told to go on after.
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .spokenAudio, options: .duckOthers)
        try? session.setActive(true)
        let next = AVSpeechUtterance(string: Self.spoken(text))
        utterance = ObjectIdentifier(next)
        speaking = text
        synth.speak(next)
    }

    /// The words of a Markdown text, as read: no marks, link addresses or code blocks.
    static func spoken(_ markdown: String) -> String {
        MarkdownParser.parse(markdown).compactMap { block -> String? in
            switch block.kind {
            case .paragraph(let s), .heading(_, let s), .quote(let s, _): String(s.characters)
            case .list(let items): items.map { String($0.text.characters) }.joined(separator: "\n")
            case .table(let table): table.rows.map { $0.map { String($0.characters) }.joined(separator: ", ") }.joined(separator: "\n")
            case .code, .rule: nil
            }
        }.joined(separator: "\n\n")
    }

    private func ended(_ id: ObjectIdentifier) {
        // Not one that was stopped for the next.
        guard id == utterance else { return }
        utterance = nil
        speaking = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let id = ObjectIdentifier(utterance)
        Task { @MainActor in self.ended(id) }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let id = ObjectIdentifier(utterance)
        Task { @MainActor in self.ended(id) }
    }
}
