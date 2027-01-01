import SwiftUI

struct ChatRow: View {
    @Environment(\.chatScale) private var k
    /// A box: SwiftUI skips a row whose box is the same one.
    let row: ChatRowBox
    let key: TranscriptKey
    let folds: OpenFolds
    /// The last reply of a finished turn.
    let isAnswer: Bool
    /// The conversation ended with it.
    var isLastWord = false

    var body: some View {
        switch row.item {
        case .user(let m) where m.handoff != nil:
            if let handoff = m.handoff { HandoffRow(key: key, message: m, handoff: handoff) }
        case .user(let m) where m.report != nil:
            if let report = m.report { ReportRow(message: m, report: report, folds: folds) }
        case .user(let m):
            VStack(alignment: .trailing, spacing: 8) {
                ForEach(m.images ?? [], id: \.index) {
                    ChatImage(ref: ChatImageRef(key: key, uuid: m.uuid, index: $0.index, source: .block))
                }
                let text = m.text ?? ""
                UserBubble(text: m.images?.isEmpty == false ? SentAttachments.withoutImageMarks(text) : text)
                    .modifier(RowActions(text: text, help: "Copy message", date: m.date, alignment: .trailing))
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
        case .assistant(let m):
            ChatReply(message: m, isAnswer: isAnswer)
        case .activity(_, let items):
            ActivityRow(items: items)
        case .tool(let use, let result):
            AgentRow(threadId: key.threadId, use: use, result: result)
        case .sentFiles(let m):
            SentFiles(key: key, use: m)
        case .fold(let fold):
            FoldRow(fold: fold, folds: folds)
        case .plan(let use, let result):
            PlanCard(plan: ChatPlan(use: use, result: result))
        case .error(let m):
            if let error = m.chatError { ErrorCard(error: error, session: m.sessionID, threadId: key.threadId, isLastWord: isLastWord) }
        case .boundary(let m):
            CompactionRow(message: m)
        case .timestamp(_, let date):
            Text(ChatTime.stamp(date)).font(.system(size: 11 * k)).foregroundStyle(Chrome.textTertiary).frame(maxWidth: .infinity)
        case .note(let m):
            if let printed = m.printedLines {
                MarkdownBlocksView(blocks: [MarkdownBlock(id: 0, kind: .code(m.command ?? "Output", printed))], settled: false)
            } else {
                Text(m.noteText).font(.system(size: 12 * k)).foregroundStyle(Chrome.textTertiary)
            }
        case .thinking, .orphanResult, .turnActions:
            // Grouped into activity, or replaced by a copy action per reply.
            EmptyView()
        }
    }
}

enum ChatTime {
    /// "22:52" today, else with its day.
    static func stamp(_ date: Date) -> String {
        Calendar.current.isDateInToday(date) ? date.formatted(date: .omitted, time: .shortened)
            : date.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated).hour().minute())
    }
}

// MARK: - Messages

struct UserBubble: View {
    let text: String

    var body: some View {
        let sent = SentAttachments(text)
        VStack(alignment: .trailing, spacing: 8) {
            if !sent.files.isEmpty { FileChips(files: sent.files) }
            if !sent.text.isEmpty {
                Clamped(height: 176, limit: 352, fade: .ccxChatUserBubble, more: "Show full message", looksLong: sent.text.count > 2_000) {
                    Text(sent.text).lineSpacing(4)
                }
                .padding(.horizontal, 14).padding(.vertical, 10)
                .background(Color.ccxChatUserBubble, in: .rect(cornerRadius: 16))
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 96)
    }
}

struct ChatReply: View {
    let message: TranscriptMessage
    var isAnswer = false
    var markdown: String { message.text ?? "" }

    var body: some View {
        MarkdownBody(markdown: markdown)
            .modifier(RowActions(text: markdown, help: "Copy reply as Markdown", date: message.date, isShown: isAnswer))
    }
}

/// Copy and the time, below a message while the pointer is on it. They lie in the space between the rows, so nothing moves.
private struct RowActions: ViewModifier {
    @Environment(\.chatScale) private var k
    let text: String
    let help: String
    let date: Date
    var alignment: HorizontalAlignment = .leading
    /// Also without the pointer.
    var isShown = false
    @State private var hover = false
    @FocusState private var focused: Bool

    func body(content: Content) -> some View {
        let room = (ChatPage.gap + ChatPage.overhang) * k
        content
            .padding(.bottom, room)
            .overlay(alignment: Alignment(horizontal: alignment, vertical: .bottom)) {
                HStack(spacing: 6) {
                    ChatCopy(text: text, help: help).focused($focused)
                    Text(date.formatted(date: .omitted, time: .shortened)).font(.system(size: 11 * k)).foregroundStyle(Chrome.textTertiary)
                        .help(date.formatted(date: .complete, time: .shortened))
                }
                // The symbol, not its button, lines up with the text.
                .padding(alignment == .leading ? .leading : .trailing, alignment == .leading ? -4 * k : 4)
                .opacity(hover || isShown || focused ? 1 : 0)
                .animation(.easeOut(duration: 0.12), value: hover)
            }
            .contentShape(Rectangle())
            .onHover { hover = $0 }
            .contextMenu { Button("Copy") { copy(text) } }
            .padding(.bottom, -room)
    }
}

// MARK: - Work

/// One dim line of work; the chevron says that it opens.
private struct WorkLine: View {
    @Environment(\.chatScale) private var k
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let title: String
    let symbol: String
    /// "1 failed".
    var failure: String?
    var running = false
    /// Nil: there is nothing to open.
    var isOpen: Bool?
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                Image(systemName: failure == nil ? symbol : "exclamationmark.circle")
                    .font(.system(size: 11 * k)).frame(width: 15 * k)
                    .foregroundStyle(failure == nil ? Chrome.textTertiary : CCXStatus.failed.fg)
                Text(title).lineLimit(1).truncationMode(.tail)
                    .contentTransition(.opacity).animation(reduceMotion ? nil : .smooth(duration: 0.2), value: title)
                if let failure { Text("· \(failure)").foregroundStyle(CCXStatus.failed.fg).fixedSize() }
                if let isOpen {
                    Image(systemName: "chevron.right").font(.system(size: 8.5 * k, weight: .semibold))
                        .rotationEffect(.degrees(isOpen ? 90 : 0))
                        .opacity(hover || isOpen ? 1 : 0.6)
                }
            }
            .font(.system(size: 13 * k))
            .foregroundStyle(running || hover && isOpen != nil ? Chrome.textSecondary : Chrome.textTertiary)
            .frame(minHeight: 22 * k)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .allowsHitTesting(isOpen != nil)
        .onHover { hover = $0 }
        .accessibilityValue(isOpen.map { $0 ? "expanded" : "collapsed" } ?? "")
    }
}

private struct FoldRow: View {
    @Environment(\.chatScale) private var k
    @Environment(ChatEnd.self) private var end: ChatEnd?
    let fold: TurnFold
    let folds: OpenFolds

    var body: some View {
        Button {
            end?.rowOpens()
            folds.toggle(fold)
        } label: {
            HStack(spacing: 7) {
                Text(fold.title)
                Image(systemName: "chevron.right").font(.system(size: 8.5 * k, weight: .semibold)).rotationEffect(.degrees(fold.isOpen ? 90 : 0))
                Rectangle().fill(Chrome.hairline).frame(height: 1).padding(.leading, 6)
            }
            .font(.system(size: 13 * k)).foregroundStyle(Chrome.textTertiary).frame(minHeight: 22 * k).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(fold.title)
        .accessibilityValue(fold.isOpen ? "expanded" : "collapsed")
        .accessibilityIdentifier("chat.fold")
    }
}

/// "Ran 3 commands ›": opens to its steps, a single step to what it did.
private struct ActivityRow: View {
    @Environment(\.chatScale) private var k
    @Environment(ChatEnd.self) private var end: ChatEnd?
    let items: [ChatItem]
    @State private var isOpen = false

    var body: some View {
        let failed = ChatItem.failures(items)
        let steps = items.filter { if case .thinking(let m) = $0 { m.hasThought } else { true } }
        VStack(alignment: .leading, spacing: 6) {
            WorkLine(title: ChatItem.activityTitle(items), symbol: ChatStep.symbol(steps), failure: failed > 0 ? "\(failed) failed" : nil,
                     running: ChatItem.activityRunning(items), isOpen: steps.isEmpty ? nil : isOpen) {
                end?.rowOpens()
                isOpen.toggle()
            }
            .accessibilityIdentifier("chat.activity")
            if isOpen {
                VStack(alignment: .leading, spacing: 2) {
                    if steps.count == 1 {
                        StepDetail(step: steps[0])
                    } else {
                        ForEach(steps) { StepRow(step: $0) }
                    }
                }
                .padding(.leading, 22 * k)
            }
        }
    }
}

enum ChatStep {
    static func title(_ step: ChatItem) -> String {
        switch step {
        case .tool(let use, let result):
            result == nil ? ToolSummary.runningTitle(toolName: use.name ?? "Tool", input: use.inputValue)
                : ToolSummary.title(toolName: use.name ?? "Tool", input: use.inputValue)
        case .orphanResult: "Output"
        default: ChatItem.thoughtTitle([step]) ?? "Thought"
        }
    }

    /// That of its tool; for several kinds of steps a general one.
    static func symbol(_ steps: [ChatItem]) -> String {
        let symbols = Set(steps.compactMap { step -> String? in
            if case .tool(let use, _) = step { ToolSummary.symbol(for: use.name ?? "") } else { nil }
        })
        let one = symbols.count == 1 ? symbols.first : nil
        // At this size a pencil alone is just a stroke.
        return one == "pencil.line" ? "square.and.pencil" : one ?? (symbols.isEmpty ? "sparkle" : "wrench.and.screwdriver")
    }
}

private struct StepRow: View {
    @Environment(ChatEnd.self) private var end: ChatEnd?
    let step: ChatItem
    @State private var isOpen = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            WorkLine(title: ChatStep.title(step), symbol: ChatStep.symbol([step]), failure: ChatItem.failures([step]) > 0 ? "failed" : nil,
                     running: ChatItem.activityRunning([step]), isOpen: isOpen) {
                end?.rowOpens()
                isOpen.toggle()
            }
            .accessibilityIdentifier("chat.step")
            if isOpen { StepDetail(step: step).padding(.bottom, 6) }
        }
    }
}

/// What went in and what came out, in one well.
private struct StepDetail: View {
    @Environment(\.chatScale) private var k
    let step: ChatItem

    var body: some View {
        switch step {
        case .tool(let use, let result):
            let sections = ToolSections.sections(name: use.name ?? "Tool", input: use.inputValue, result: result, isCut: use.truncated == true)
            VStack(alignment: .leading, spacing: 0) {
                ForEach(sections) { section in
                    if section.id != sections.first?.id { Rectangle().fill(Chrome.hairline).frame(height: 1) }
                    SectionText(section: section)
                }
            }
            .modifier(ChatWell())
        case .orphanResult(let m):
            SectionText(section: .init(label: "Output", body: .output(m.content ?? "", fromEnd: true), isError: m.isError == true)).modifier(ChatWell())
        case .thinking(let m):
            MarkdownBody(markdown: m.text ?? "", size: 13, color: Chrome.textSecondary).font(.system(size: 13 * k)).foregroundStyle(Chrome.textSecondary)
        default:
            EmptyView()
        }
    }
}

private struct SectionText: View {
    @Environment(\.chatScale) private var k
    let section: ToolSections.Section
    @State private var hover = false

    var body: some View {
        let size = 12 * k
        VStack(alignment: .leading, spacing: 0) {
            switch section.body {
            case .code(let text, let language):
                Scrolling(lines: text) { CodeText(code: text, language: language, size: size) }
                    .foregroundStyle(section.isError ? CCXStatus.failed.fg : Chrome.textPrimary)
            case .output(let text, let fromEnd):
                Scrolling(lines: text, fromEnd: fromEnd) { CodeText(code: text, language: nil, size: size) }
                    .foregroundStyle(section.isError ? CCXStatus.failed.fg : Chrome.textSecondary)
            case .diff(let diff, _):
                Scrolling(lines: diff.text) {
                    Text(Self.text(diff)).font(.system(size: size, design: .monospaced)).lineSpacing(size * 0.25)
                }
            case .placeholder(let text):
                Text(text).font(.system(size: size)).foregroundStyle(Chrome.textTertiary).padding(.horizontal, 12).padding(.vertical, 8)
            }
            if let footnote = section.footnote {
                Text(footnote).font(.system(size: 11 * k)).foregroundStyle(Chrome.textTertiary).padding(.horizontal, 12).padding(.bottom, 8)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .topTrailing) {
            if hover, let text = section.copyText {
                ChatCopy(text: text, help: "Copy \(section.label.lowercased())")
                    .background(Color.ccxChatWell, in: .rect(cornerRadius: 5)).padding(5)
            }
        }
        .onHover { hover = $0 }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(section.label)
    }

    static func text(_ diff: LineDiff) -> AttributedString {
        var out = AttributedString()
        for (i, row) in diff.rows.enumerated() {
            let (line, color): (String, Color) = switch row {
            case .context(let text): ("  " + text, Chrome.textTertiary)
            case .removed(let text): ("- " + text, .ccxDiffRemovedFg)
            case .added(let text): ("+ " + text, .ccxDiffAddedFg)
            case .unchanged(let n): (n == 0 ? "…" : "  " + Format.count(n, "unchanged line"), Chrome.textTertiary)
            }
            var part = AttributedString((i == 0 ? "" : "\n") + line)
            part.foregroundColor = color
            out += part
        }
        return out
    }

    /// As high as its text, up to a limit; then it scrolls by itself.
    private struct Scrolling<Content: View>: View {
        @Environment(\.chatScale) private var k
        let lines: String
        /// A long output starts with its last lines, as in a terminal.
        var fromEnd = false
        @ViewBuilder let content: Content

        var body: some View {
            let text = content.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.vertical, 8)
            if Self.rows(lines) > 13 {
                ScrollView { text }.defaultScrollAnchor(fromEnd ? .bottom : .top).frame(height: 240 * k)
            } else {
                text
            }
        }

        /// About how many rows it takes, counted up to where it matters.
        static func rows(_ text: String) -> Int {
            text.split(separator: "\n", maxSplits: 14, omittingEmptySubsequences: false).reduce(0) { $0 + 1 + $1.prefix(2_000).count / 95 }
        }
    }
}

/// A Task / Agent call. A click opens the agent's own chat, or what it was asked while there is none.
private struct AgentRow: View {
    @Environment(AppModel.self) private var model
    @Environment(ChatEnd.self) private var end: ChatEnd?
    let threadId: String
    let use: TranscriptMessage
    let result: TranscriptMessage?
    @State private var isOpen = false

    var body: some View {
        let name = ToolSummary.title(toolName: use.name ?? "Agent", input: use.inputValue)
        let agent = use.toolUseID.flatMap { model.store.state.agent($0, forThread: threadId) }
        let live = agent?.isLive ?? (result == nil)
        let failed = !live && (result?.isFailure == true || agent?.status == .failed)
        VStack(alignment: .leading, spacing: 6) {
            WorkLine(title: live ? "Running agent \(name)" : "Ran agent \(name)",
                     symbol: "diamond", failure: failed ? "failed" : nil, running: live, isOpen: isOpen) {
                if let agent, let thread = model.store.thread(threadId) {
                    model.showChat(thread, agent: agent)
                } else {
                    end?.rowOpens()
                    isOpen.toggle()
                }
            }
            .accessibilityIdentifier("chat.agent")
            if isOpen { StepDetail(step: .tool(use: use, result: result)).padding(.leading, 22) }
        }
    }
}

// MARK: - Cards

private struct SentFiles: View {
    let key: TranscriptKey
    let use: TranscriptMessage

    var body: some View {
        let files = (use.input?["files"]?.value as? [Any] ?? []).compactMap { $0 as? String }.map(SentAttachments.File.init)
        VStack(alignment: .leading, spacing: 10) {
            if let caption = use.input?["caption"]?.value as? String, !caption.isEmpty { Text(caption).foregroundStyle(Chrome.textSecondary) }
            ForEach(Array(files.enumerated()), id: \.offset) { i, file in
                if file.isImage {
                    ChatImage(ref: ChatImageRef(key: key, uuid: use.uuid, index: i, source: .file), name: file.name, maxHeight: 360)
                }
            }
            let others = files.filter { !$0.isImage }
            if !others.isEmpty { FileChips(files: others) }
        }
    }
}

private struct PlanCard: View {
    @Environment(\.chatScale) private var k
    let plan: ChatPlan

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label(plan.title, systemImage: "list.bullet.clipboard").fontWeight(.semibold)
                Spacer()
                ChatCopy(text: plan.markdown, help: "Copy plan as Markdown")
            }
            if !plan.body.isEmpty {
                Clamped(height: 240, limit: 320, fade: .ccxChatWell, more: "Show full plan", looksLong: plan.body.count > 1_500) {
                    MarkdownBody(markdown: plan.body)
                }
            }
            if let footnote = plan.footnote {
                Text(footnote).font(.system(size: 12 * k)).foregroundStyle(Chrome.textTertiary)
            }
        }
        .padding(16)
        .modifier(ChatWell())
        .accessibilityIdentifier("chat.plan")
    }
}

private struct ErrorCard: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    let error: ChatError
    let session: String
    let threadId: String
    let isLastWord: Bool
    @State private var isOpen = false

    var body: some View {
        let tint = error.isUsageLimit ? CCXStatus.needsInput.fg : CCXStatus.failed.fg
        let thread = model.store.thread(threadId)
        // An earlier conversation can be another agent's.
        let agent = model.store.state.session(session).map { CodingAgent.name($0.agent) } ?? thread?.agentName ?? CodingAgent.name(nil)
        // Out of usage, and nothing said since: another agent can go on.
        let others = error.isUsageLimit && isLastWord ? thread.map(model.handoffTargets)?.filter(\.ready) ?? [] : []
        let isLong = error.text.count > 600 || error.text.split(separator: "\n").count > 6
        VStack(alignment: .leading, spacing: 4) {
            Label(error.title(agent: agent), systemImage: "exclamationmark.triangle").fontWeight(.medium).foregroundStyle(tint)
            Text(error.text).foregroundStyle(Chrome.textSecondary).lineSpacing(3).lineLimit(isLong && !isOpen ? 6 : nil)
            if isLong {
                Button(isOpen ? "Show less" : "Show more") { isOpen.toggle() }.buttonStyle(.plain).foregroundStyle(Chrome.textSecondary).fontWeight(.medium)
            }
            if !others.isEmpty {
                HStack(spacing: 8) {
                    ForEach(others, id: \.id) { agent in
                        Button("Continue in \(agent.name)…") { model.sheet = .handoff(threadId, to: agent.id) }
                            .buttonStyle(SecondaryButtonStyle()).controlSize(.small)
                            .accessibilityIdentifier("chat.handoff.\(agent.id)")
                    }
                }
                .padding(.top, 6)
            }
        }
        .font(.system(size: 13 * k))
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.1), in: .rect(cornerRadius: 10))
        .contextMenu { Button("Copy") { copy(error.text) } }
        .accessibilityIdentifier("chat.error")
    }
}

/// "Show earlier conversation with Claude": opens the session before a handoff in the chat's place.
struct EarlierLink: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    let threadId: String
    let session: String
    let agent: String

    var body: some View {
        Button("Show earlier conversation with \(agent)") {
            if let thread = model.store.thread(threadId) { model.showEarlier(thread, session: session) }
        }
        .buttonStyle(.plain).foregroundStyle(Color.ccxTextLink).font(.system(size: 12 * k))
        .accessibilityIdentifier("chat.earlier")
    }
}

/// "Claude → Codex": another agent took over here. Below the line what it was given, folded.
private struct HandoffRow: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    @Environment(ChatEnd.self) private var end: ChatEnd?
    let key: TranscriptKey
    let message: TranscriptMessage
    let handoff: ChatHandoff
    @State private var isOpen = false

    var body: some View {
        let session = model.store.state.session(message.sessionID), thread = model.store.thread(key.threadId)
        let to = CodingAgent.name(session == nil ? thread?.agent : session?.agent)
        // The daemon names the session before it; a new session may not have arrived yet.
        let before = session?.handoffFrom ?? (thread?.handoff?.to == thread?.agentId ? thread?.handoff?.sessionID : nil)
        VStack(spacing: 14) {
            if let before, before != message.sessionID { EarlierLink(threadId: key.threadId, session: before, agent: handoff.from) }
            HStack(spacing: 10) {
                Rectangle().fill(Chrome.hairline).frame(height: 1)
                HStack(spacing: 6) {
                    Text(handoff.from)
                    Image(systemName: "arrow.right").font(.system(size: 9 * k, weight: .semibold)).foregroundStyle(Chrome.textTertiary)
                    Text(to)
                }
                .font(.system(size: 12 * k, weight: .medium)).foregroundStyle(Chrome.textSecondary).fixedSize()
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(handoff.from) handed over to \(to)")
                Rectangle().fill(Chrome.hairline).frame(height: 1)
            }
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 8) {
                    Button {
                        end?.rowOpens()
                        isOpen.toggle()
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "doc.text").font(.system(size: 11 * k)).foregroundStyle(Chrome.textTertiary)
                            Text("What \(to) was given").foregroundStyle(Chrome.textSecondary)
                            Image(systemName: "chevron.right").font(.system(size: 8.5 * k, weight: .semibold)).foregroundStyle(Chrome.textTertiary)
                                .rotationEffect(.degrees(isOpen ? 90 : 0))
                            Spacer(minLength: 0)
                        }
                        .frame(minHeight: 36 * k).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityValue(isOpen ? "expanded" : "collapsed")
                    .accessibilityIdentifier("chat.handoffText")
                    if isOpen { ChatCopy(text: handoff.text, help: "Copy the text") }
                }
                .padding(.horizontal, 12)
                if isOpen {
                    Rectangle().fill(Chrome.hairline).frame(height: 1)
                    ScrollView {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(handoff.text).font(.system(size: 12 * k, design: .monospaced)).lineSpacing(2).foregroundStyle(Chrome.textSecondary)
                            if message.truncated == true { Text("Shown in part.").font(.system(size: 11 * k)).foregroundStyle(Chrome.textTertiary) }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                    }
                    .frame(height: 280 * k)
                }
            }
            .font(.system(size: 13 * k))
            .modifier(ChatWell())
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.handoff")
    }
}

/// "10 threads reported": opens to what each of them said.
private struct ReportRow: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    @Environment(ChatEnd.self) private var end: ChatEnd?
    let message: TranscriptMessage
    let report: ChatReport
    let folds: OpenFolds

    var body: some View {
        let isOpen = folds.ids.contains(message.uuid)
        VStack(alignment: .leading, spacing: 10) {
            WorkLine(title: report.title, symbol: "arrow.turn.down.left", isOpen: isOpen) {
                end?.rowOpens()
                folds.toggle(message.uuid)
            }
            .help(message.date.formatted(date: .complete, time: .shortened))
            .accessibilityIdentifier("chat.report")
            if isOpen {
                VStack(alignment: .leading, spacing: 20) {
                    ForEach(report.parts) { part in
                        VStack(alignment: .leading, spacing: 8) {
                            Button(part.title) { model.goToThread(part.threadId) }
                                .buttonStyle(.plain).foregroundStyle(Color.ccxTextLink).fontWeight(.medium).lineLimit(1)
                                .help("Open \(part.title)")
                                .accessibilityIdentifier("chat.report.thread")
                            // A file it names is in that thread's folder.
                            MarkdownBody(markdown: part.text, size: 13, color: Chrome.textSecondary).foregroundStyle(Chrome.textSecondary)
                                .environment(\.openURL, OpenURLAction { [model] in model.openChatLink($0, threadId: part.threadId) })
                        }
                    }
                    if message.truncated == true { Text("Shown in part.").foregroundStyle(Chrome.textTertiary) }
                }
                .font(.system(size: 13 * k)).padding(.leading, 22 * k)
            }
        }
        .contextMenu { Button("Copy") { copy(message.text ?? "") } }
    }
}

/// "Context compacted · 162k → 18k tokens"; a click shows what Claude kept of the conversation.
private struct CompactionRow: View {
    @Environment(\.chatScale) private var k
    @Environment(ChatEnd.self) private var end: ChatEnd?
    let message: TranscriptMessage
    @State private var isOpen = false

    var body: some View {
        let summary = message.summary ?? ""
        VStack(alignment: .leading, spacing: 10) {
            Button {
                end?.rowOpens()
                isOpen.toggle()
            } label: {
                HStack(spacing: 10) {
                    Rectangle().fill(Chrome.hairline).frame(height: 1)
                    HStack(spacing: 6) {
                        Text(message.compactionText)
                        if !summary.isEmpty {
                            Image(systemName: "chevron.right").font(.system(size: 8 * k, weight: .semibold)).rotationEffect(.degrees(isOpen ? 90 : 0))
                        }
                    }
                    .font(.system(size: 12 * k)).foregroundStyle(Chrome.textTertiary).fixedSize()
                    Rectangle().fill(Chrome.hairline).frame(height: 1)
                }
                .frame(minHeight: 22 * k).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .allowsHitTesting(!summary.isEmpty)
            .accessibilityIdentifier("chat.compacted")
            if isOpen {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text("Summary").fontWeight(.semibold)
                        Spacer()
                        ChatCopy(text: summary, help: "Copy summary")
                    }
                    MarkdownBody(markdown: summary, color: Chrome.textSecondary).foregroundStyle(Chrome.textSecondary)
                }
                .font(.system(size: 13 * k)).padding(16).modifier(ChatWell())
            }
        }
    }
}
