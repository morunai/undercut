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
    case background(threadId: String)
    /// Context window and plan limits ("Usage"), from the statuslines.
    case usage(threadId: String)

    var id: Self { self }

    /// One call opens its own sheet; several open the list of steps.
    static func forGroup(_ key: TranscriptKey, id: String, items: [ChatItem]) -> ChatSheet? {
        let tools = items.compactMap { item -> TranscriptMessage? in
            if case .tool(let use, _) = item { return use }
            return nil
        }
        if tools.count == 1, let use = tools.first { return .tool(key, useId: use.uuid) }
        if tools.isEmpty, case .thinking(let m)? = items.first { return .thinking(key, uuid: m.uuid) }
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
        _detent = State(initialValue: .medium)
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
        .tint(Color.ccxTextPrimary)
        .presentationDetents([.medium, .large], selection: $detent)
        .presentationDragIndicator(.visible)
        .presentationBackground(Color.ccxSurfaceBase)
        .presentationCornerRadius(38)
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
            case .thinking(let key, let uuid): ThinkingPage(key: key, uuid: uuid)
            case .background(let threadId): BackgroundTasksPage(threadId: threadId)
            case .usage(let threadId): UsagePage(threadId: threadId)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .background(Color.ccxSurfaceBase)
    }
}

// MARK: - Lookups

extension TranscriptFeed {
    /// Every tool call in order (inside activity groups and agent rows).
    var toolCalls: [(use: TranscriptMessage, result: TranscriptMessage?)] {
        var out: [(TranscriptMessage, TranscriptMessage?)] = []
        func walk(_ items: [ChatItem]) {
            for item in items {
                switch item {
                case .tool(let use, let result): out.append((use, result))
                case .activity(_, let inner): walk(inner)
                default: break
                }
            }
        }
        walk(items)
        return out
    }

    func toolCall(useId: String) -> (use: TranscriptMessage, result: TranscriptMessage?)? {
        toolCalls.first { $0.use.uuid == useId }
    }

    func toolCall(toolUseId: String) -> (use: TranscriptMessage, result: TranscriptMessage?)? {
        toolCalls.first { $0.use.toolUseID == toolUseId }
    }

    func group(_ id: String) -> [ChatItem]? {
        for item in items {
            if case .activity(_, let inner) = item, item.id == id { return inner }
        }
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
        let call = store.feed(threadId: key.threadId, agentId: key.agentId).toolCall(useId: useId)
        ScrollView {
            if let call {
                let name = call.use.name ?? "Tool"
                let input = call.use.inputValue
                VStack(alignment: .leading, spacing: CCXSpace.s24) {
                    Text(input?["description"]?.stringValue ?? ToolSummary.title(toolName: name, input: input))
                        .font(ChatStyle.body)
                        .foregroundStyle(Color.ccxTextPrimary)
                        .lineSpacing(ChatStyle.lineSpacing)
                        .padding(.horizontal, CCXSpace.s16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    ForEach(ToolSections.sections(name: name, input: input, result: call.result)) { section in
                        SectionWell(section: section)
                    }
                }
                .padding(.horizontal, CCXSpace.s20)
                .padding(.top, CCXSpace.s8)
                .padding(.bottom, CCXSpace.s32)
            } else {
                ContentUnavailableView("Not in the transcript", systemImage: "questionmark.square.dashed")
            }
        }
        .navigationTitle(call?.use.name ?? "Tool")
        .accessibilityIdentifier("sheet.tool")
    }
}

/// Label + copy button + well.
private struct SectionWell: View {
    let section: ToolSections.Section

    var body: some View {
        VStack(alignment: .leading, spacing: CCXSpace.s10) {
            HStack {
                Text(section.label)
                    .font(ChatStyle.sectionLabel)
                    .foregroundStyle(section.isError ? CCXStatus.failed.fg : ChatStyle.muted)
                Spacer()
                if let text = section.copyText { CopyButton(text: text) }
            }
            .padding(.horizontal, CCXSpace.s16)
            switch section.body {
            case .code(let text, let language):
                CodeBlock(code: text, language: language, maxLines: 400)
            case .diff(let old, let new):
                DiffWell(old: old, new: new)
            case .placeholder(let text):
                Text(text)
                    .font(ChatStyle.body)
                    .foregroundStyle(ChatStyle.muted)
                    .shimmering(true)
                    .padding(CCXSpace.s16)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ChatStyle.wellFill, in: .rect(cornerRadius: ChatStyle.wellRadius, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: ChatStyle.wellRadius, style: .continuous)
                        .stroke(Color.ccxBorderSubtle, lineWidth: Metrics.hairline))
            }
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
                .frame(width: 28, height: 28)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Copy")
        .sensoryFeedback(.success, trigger: copied) { _, new in new }
    }
}

private struct DiffWell: View {
    let old: String
    let new: String

    var body: some View {
        let lines = old.split(separator: "\n", omittingEmptySubsequences: false).map { ("-", String($0)) }
            + new.split(separator: "\n", omittingEmptySubsequences: false).map { ("+", String($0)) }
        ScrollView(.horizontal, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(lines.prefix(400).enumerated()), id: \.offset) { _, line in
                    Text("\(line.0) \(line.1)")
                        .font(ChatStyle.code)
                        .foregroundStyle(line.0 == "+" ? Color.ccxDiffAddedFg : Color.ccxDiffRemovedFg)
                        .padding(.horizontal, CCXSpace.s16)
                        .padding(.vertical, 1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(line.0 == "+" ? Color.ccxDiffAddedBg : Color.ccxDiffRemovedBg)
                }
            }
            .padding(.vertical, CCXSpace.s12)
        }
        .textSelection(.enabled)
        .background(ChatStyle.wellFill, in: .rect(cornerRadius: ChatStyle.wellRadius, style: .continuous))
        .clipShape(.rect(cornerRadius: ChatStyle.wellRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: ChatStyle.wellRadius, style: .continuous)
            .stroke(Color.ccxBorderSubtle, lineWidth: Metrics.hairline))
    }
}

/// What a tool sheet shows for each kind of call.
enum ToolSections {
    enum Body: Hashable {
        case code(String, language: String?)
        case diff(old: String, new: String)
        case placeholder(String)
    }

    struct Section: Identifiable, Hashable {
        let label: String
        let body: Body
        var isError = false
        var id: String { label }

        var copyText: String? {
            switch body {
            case .code(let text, _): text
            case .diff(_, let new): new
            case .placeholder: nil
            }
        }
    }

    static func sections(name: String, input: JSONValue?, result: TranscriptMessage?) -> [Section] {
        func s(_ k: String) -> String? { input?[k]?.stringValue }
        var out: [Section] = []
        switch name {
        case "Bash":
            out.append(Section(label: "Command", body: .code(s("command") ?? "", language: "bash")))
        case "Read", "NotebookEdit":
            out.append(Section(label: "File", body: .code(s("file_path") ?? s("notebook_path") ?? "", language: nil)))
        case "Write":
            out.append(Section(label: "File", body: .code(s("file_path") ?? "", language: nil)))
            out.append(Section(label: "Content", body: .code(s("content") ?? "", language: nil)))
        case "Edit":
            out.append(Section(label: "File", body: .code(s("file_path") ?? "", language: nil)))
            out.append(Section(label: "Changes", body: .diff(old: s("old_string") ?? "", new: s("new_string") ?? "")))
        case "Grep", "Glob":
            let where_ = s("path").map { " in \($0)" } ?? ""
            out.append(Section(label: "Pattern", body: .code((s("pattern") ?? "") + where_, language: nil)))
        case "WebFetch":
            out.append(Section(label: "URL", body: .code(s("url") ?? "", language: nil)))
        case "WebSearch":
            out.append(Section(label: "Query", body: .code(s("query") ?? "", language: nil)))
        default:
            if let input { out.append(Section(label: "Input", body: .code(input.prettyPrinted, language: nil))) }
        }
        if let result {
            let text = result.content ?? ""
            out.append(Section(label: result.isError == true ? "Error" : "Output",
                               body: .code(text.isEmpty ? "(no output)" : text, language: nil),
                               isError: result.isError == true))
        } else {
            out.append(Section(label: "Output", body: .placeholder("Running…")))
        }
        return out
    }
}

// MARK: - Steps ("Ran 16 commands")

private struct StepsPage: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openChatSheet) private var open
    let key: TranscriptKey
    let groupId: String?

    var body: some View {
        let feed = store.feed(threadId: key.threadId, agentId: key.agentId)
        let items: [ChatItem] = groupId.flatMap { feed.group($0) }
            ?? feed.toolCalls.map { ChatItem.tool(use: $0.use, result: $0.result) }
        let steps = items.filter {
            if case .tool = $0 { return true }
            if case .thinking = $0 { return true }
            return false
        }
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if groupId == nil, feed.hasOlder {
                    LoadEarlierSteps(key: key)
                }
                ForEach(Array(steps.enumerated()), id: \.element.id) { index, item in
                    StepRow(item: item, isLast: index == steps.count - 1) {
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
        .navigationTitle(ChatItem.activitySummary(items))
        .task(id: key) { await store.loadTranscript(threadId: key.threadId, agentId: key.agentId) }
        .showsTranscript(key)
        .accessibilityIdentifier("sheet.steps")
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
                await store.loadOlder(threadId: key.threadId, agentId: key.agentId)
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
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: CCXSpace.s16) {
                VStack(spacing: CCXSpace.s8) {
                    StepIcon(item: item)
                        .frame(height: 24)
                    if !isLast {
                        Rectangle()
                            .fill(Color.ccxBorderStrong)
                            .frame(width: Metrics.hairline)
                            .frame(maxHeight: .infinity)
                    }
                }
                .frame(width: 24)
                HStack {
                    Text(title)
                        .font(ChatStyle.body)
                        .foregroundStyle(Color.ccxTextPrimary)
                        .lineLimit(1)
                        .shimmering(running)
                    Spacer(minLength: CCXSpace.s8)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 14, weight: .regular))
                        .foregroundStyle(Color.ccxBorderControl)
                }
                .frame(height: 24)
            }
            .padding(.top, 18)
            .frame(height: 60, alignment: .top)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityValue(running ? "running" : "")
    }

    private var title: String {
        switch item {
        case .tool(let use, _): ToolSummary.title(toolName: use.name ?? "Tool", input: use.inputValue)
        case .thinking: "Thinking"
        default: ""
        }
    }

    private var running: Bool {
        if case .tool(_, nil) = item { return true }
        return false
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

private struct ThinkingPage: View {
    @Environment(AppStore.self) private var store
    let key: TranscriptKey
    let uuid: String

    var body: some View {
        ScrollView {
            Text(store.feed(threadId: key.threadId, agentId: key.agentId).message(uuid)?.text ?? "")
                .font(ChatStyle.body)
                .italic()
                .foregroundStyle(Color.ccxTextSecondary)
                .lineSpacing(ChatStyle.lineSpacing)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, CCXSpace.s24)
                .padding(.vertical, CCXSpace.s8)
        }
        .navigationTitle("Thinking")
    }
}

// MARK: - Agent ("Agent": Prompt, Ran 17 commands ›, Running… / Output)

private struct AgentPage: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openChatSheet) private var open
    let threadId: String
    let toolUseId: String

    var body: some View {
        let agent = store.state.agents.first { $0.id == toolUseId }
        let call = store.feed(threadId: threadId, agentId: nil).toolCall(toolUseId: toolUseId)
        let agentKey = agent?.agentID.map { TranscriptKey(threadId: threadId, agentId: $0) }
        let feed = agentKey.map { store.feed(threadId: threadId, agentId: $0.agentId) }
        let steps = feed?.toolCalls ?? []
        let live = agent?.isLive ?? (call != nil && call?.result == nil)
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
                                     running: false, sheet: .steps(agentKey, groupId: nil))
                    }
                    if live {
                        if let last = steps.last, last.result == nil {
                            CurrentStepRow(title: ToolSummary.title(toolName: last.use.name ?? "Tool",
                                                                    input: last.use.inputValue),
                                           sheet: agentKey.map { .tool($0, useId: last.use.uuid) })
                        }
                        Text(agent?.status == .starting ? "Starting…" : "Running…")
                            .font(ChatStyle.body)
                            .foregroundStyle(ChatStyle.muted)
                            .shimmering(true)
                    }
                }
                .padding(.horizontal, CCXSpace.s20)
                if !live, let output = output(call: call, feed: feed) {
                    VStack(alignment: .leading, spacing: CCXSpace.s10) {
                        HStack {
                            Text(agent?.status == .failed ? "Error" : "Output")
                                .font(ChatStyle.sectionLabel)
                                .foregroundStyle(ChatStyle.muted)
                            Spacer()
                            CopyButton(text: output)
                        }
                        .padding(.horizontal, CCXSpace.s20)
                        MarkdownText(text: output)
                            .textSelection(.enabled)
                            .padding(CCXSpace.s16)
                            .background(ChatStyle.wellFill, in: .rect(cornerRadius: ChatStyle.wellRadius, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: ChatStyle.wellRadius, style: .continuous)
                                .stroke(Color.ccxBorderSubtle, lineWidth: Metrics.hairline))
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
        .task(id: agentKey) {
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

/// The prompt, clamped to about five lines that fade out, with "Show more".
private struct PromptWell: View {
    let text: String
    @State private var expanded = false
    @State private var fullHeight: CGFloat = 0
    private let collapsedHeight: CGFloat = 132

    var body: some View {
        let clamps = fullHeight > collapsedHeight + 8
        VStack(alignment: .leading, spacing: CCXSpace.s4) {
            Text(LinkText.attributed(text))
                .font(ChatStyle.body)
                .foregroundStyle(Color.ccxTextPrimary)
                .tint(Color.ccxTextLink)
                .lineSpacing(ChatStyle.lineSpacing)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { fullHeight = $0 }
                .frame(maxHeight: expanded || !clamps ? nil : collapsedHeight, alignment: .top)
                .clipped()
                .mask {
                    LinearGradient(stops: [.init(color: .black, location: 0),
                                           .init(color: .black, location: expanded || !clamps ? 1 : 0.7),
                                           .init(color: .black.opacity(expanded || !clamps ? 1 : 0), location: 1)],
                                   startPoint: .top, endPoint: .bottom)
                }
            if clamps {
                Button(expanded ? "Show less" : "Show more") {
                    withAnimation(.snappy) { expanded.toggle() }
                }
                .font(ChatStyle.meta)
                .foregroundStyle(ChatStyle.muted)
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, CCXSpace.s20)
        .padding(.vertical, CCXSpace.s20)
        .background(ChatStyle.wellFill, in: .rect(cornerRadius: 26, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 26, style: .continuous)
            .stroke(Color.ccxBorderSubtle, lineWidth: Metrics.hairline))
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

    var body: some View {
        let running = store.runningAgents(threadId: threadId)
        let ended = store.state.agents(forThread: threadId)
            .filter { !$0.isLive }
            .sorted { ($0.endedAt ?? $0.startedAt) > ($1.endedAt ?? $1.startedAt) }
        ScrollView {
            VStack(alignment: .leading, spacing: CCXSpace.s12) {
                group(title: "Running", count: running.count, expanded: $showRunning, agents: running)
                if !ended.isEmpty {
                    group(title: "Finished", count: ended.count, expanded: $showEnded, agents: Array(ended.prefix(30)))
                        .padding(.top, CCXSpace.s12)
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
            .padding(.top, CCXSpace.s20)
            .padding(.bottom, CCXSpace.s32)
            .animation(.snappy, value: running.map(\.id))
        }
        .navigationTitle("Background tasks")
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
                                .font(agent.kind == .shell ? .system(.body, design: .monospaced) : ChatStyle.body)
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
        .background(ChatStyle.wellFill, in: .rect(cornerRadius: ChatStyle.cardRadius, style: .continuous))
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
        if agent.isLive {
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                Text("\(kind) · \(Format.duration(ctx.date.timeIntervalSince(agent.startedDate)))")
                    .monospacedDigit()
            }
        } else if let end = agent.endedDate {
            Text("\(kind) · ran \(Format.duration(end.timeIntervalSince(agent.startedDate))) · \(Format.ago(end))")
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
        let line = store.state.statuslines[threadId]
        TimelineView(.periodic(from: .now, by: 30)) { ctx in
            let now = ctx.date
            let lines = store.state.statuslines.values
            let five = AccountLimits.fiveHour(lines, now: now)
            let seven = AccountLimits.sevenDay(lines, now: now)
            ScrollView {
                VStack(alignment: .leading, spacing: CCXSpace.s12) {
                    if five != nil || seven != nil {
                        label("Plan limits")
                        if let five { meter("Current session", five.shownPct, caption: reset(five, now: now)) }
                        if let seven { meter("Weekly", seven.shownPct, caption: reset(seven, now: now)) }
                    }
                    let hasContext = line.map { $0.contextPct != nil || $0.contextTokens != nil } ?? false
                    if let line, hasContext {
                        label("This thread").padding(.top, five != nil || seven != nil ? CCXSpace.s12 : 0)
                        meter("Context window", line.contextPct, caption: ContextWindow.caption(line))
                    }
                    if five == nil && seven == nil && !hasContext {
                        Text("Claude reports usage after its next reply.")
                            .font(ChatStyle.body)
                            .foregroundStyle(ChatStyle.muted)
                            .frame(maxWidth: .infinity)
                            .padding(.top, CCXSpace.s24)
                    }
                    footer(line, five: five, seven: seven, now: now)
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
        .background(ChatStyle.wellFill, in: .rect(cornerRadius: ChatStyle.cardRadius, style: .continuous))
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
    private func footer(_ line: Statusline?, five: LimitWindow?, seven: LimitWindow?, now: Date) -> some View {
        let updated = [five?.updatedAt, seven?.updatedAt, line.map { Date(timeIntervalSince1970: Double($0.updatedAt) / 1000) }]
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
        let color: Color = pct >= CCXMeter.critical ? .ccxMeterCritical : pct >= CCXMeter.warn ? .ccxMeterWarn : .ccxAccentDefault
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

    override init() {
        super.init()
        synth.delegate = self
    }

    func toggle(_ text: String) {
        if speaking == text {
            synth.stopSpeaking(at: .immediate)
            speaking = nil
            return
        }
        synth.stopSpeaking(at: .immediate)
        speaking = text
        synth.speak(AVSpeechUtterance(string: text))
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in self.speaking = nil }
    }
}
