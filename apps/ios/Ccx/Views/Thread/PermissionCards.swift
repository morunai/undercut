import SwiftUI

/// An answer on its way out of a card, for the feel of it.
struct GivenAnswer: Equatable {
    enum Outcome { case approved, denied, notSent }

    let outcome: Outcome
    let id = UUID()

    var feedback: SensoryFeedback {
        switch outcome {
        case .approved: .success
        case .denied: .impact(weight: .medium)
        case .notSent: .error
        }
    }
}

/// In-app permission prompt (SPEC §6, patterns §24). The decision is bound to id + threadId + inputDigest
/// (ADR 0002 D15); the TUI can answer too, first answer wins. The same decision can come from the push actions.
/// It says what is about to happen: the command, the lines that change, the plan. A question can only be answered in the
/// terminal, so it has no Allow.
struct PermissionCard: View {
    @Environment(AppStore.self) private var store
    let request: PermissionRequest
    let showTerminal: () -> Void
    let answered: (GivenAnswer) -> Void

    @State private var resolving: PermissionDecision?
    @State private var reviewing = false
    @ScaledMetric(relativeTo: .caption) private var line: CGFloat = 16

    var body: some View {
        let input = request.input
        let questions = ClaudeQuestion.all(toolName: request.toolName, input: input)
        let diff = LineDiff(toolName: request.toolName, input: input)
        SlotCard(status: .needsInput, symbol: symbol(asks: !questions.isEmpty), title: title(asks: !questions.isEmpty)) {
            if !questions.isEmpty {
                QuestionList(questions: questions)
                ShowTerminalButton(action: showTerminal)
            } else {
                if let description = input["description"]?.stringValue {
                    Text(description)
                        .font(CCXFont.row)
                        .foregroundStyle(Color.ccxTextSecondary)
                        .lineLimit(2)
                }
                if let diff { change(diff, path: input["file_path"]?.stringValue ?? "") } else { detail(input) }
                Answer(request: request, resolving: resolving, resolve: resolve, showTerminal: showTerminal)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(questions.isEmpty ? "Permission request for \(request.toolName)" : "Claude has a question")
        .sheet(isPresented: $reviewing) {
            if let diff { review(diff, path: input["file_path"]?.stringValue ?? "") }
        }
    }

    private var isPlan: Bool { request.toolName == "ExitPlanMode" }

    private func title(asks: Bool) -> String {
        asks ? "Claude has a question" : isPlan ? "Approve this plan?" : "Allow \(request.toolName)?"
    }

    private func symbol(asks: Bool) -> String {
        asks ? "questionmark.bubble" : isPlan ? "list.bullet.clipboard" : "shield.lefthalf.filled"
    }

    /// The whole command, address or plan: what does not fit is said, and a tap away.
    @ViewBuilder private func detail(_ input: JSONValue) -> some View {
        let text = ToolSummary.approvalDetail(toolName: request.toolName, input: input)
            ?? request.summary ?? ToolSummary.summary(toolName: request.toolName, input: input)
        if isPlan {
            ScrollView { MarkdownText(text: text) }
                .frame(maxHeight: 280)
                .fixedSize(horizontal: false, vertical: true)
        } else {
            let lines = text.split(separator: "\n", omittingEmptySubsequences: false).count
            SelfClamped(height: 6 * line, isLong: lines > 6, more: lines > 6 ? "Show All \(lines) Lines" : "Show All", scrollsFrom: 18 * line) {
                Text(text)
                    .font(ChatStyle.code)
                    .foregroundStyle(Color.ccxTextPrimary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .accessibilityIdentifier("permission.detail")
        }
    }

    /// The file and the start of the change; the rest in a sheet that takes the answer too.
    private func change(_ diff: LineDiff, path: String) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: CCXSpace.s8) {
                Text(Format.relativePath(path, to: store.state.thread(request.threadID)?.workingDirectory))
                    .font(ChatStyle.code)
                    .foregroundStyle(Color.ccxTextPrimary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 0)
                DiffCounts(diff: diff)
            }
            .padding(.horizontal, CCXSpace.s16)
            .padding(.bottom, CCXSpace.s10)
            DiffLines(rows: diff.preview(6)).lineLimit(2)
            Button { reviewing = true } label: {
                HStack {
                    Text("Review Change")
                    Spacer()
                    Image(systemName: "chevron.right").imageScale(.small)
                }
                .font(ChatStyle.meta.weight(.medium))
                .foregroundStyle(Color.ccxTextSecondary)
                .padding(.horizontal, CCXSpace.s16)
                .frame(minHeight: Metrics.minTap)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("permission.review")
        }
        // On the card itself, its bands from edge to edge: no box in a box.
        .padding(.horizontal, -CCXSpace.s16)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("permission.change")
    }

    private func review(_ diff: LineDiff, path: String) -> some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: CCXSpace.s12) {
                    HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s8) {
                        Text(path).font(ChatStyle.code).foregroundStyle(Color.ccxTextSecondary).textSelection(.enabled)
                        Spacer(minLength: 0)
                        DiffCounts(diff: diff)
                    }
                    .padding(.horizontal, CCXSpace.s16)
                    DiffWell(diff: diff)
                }
                .padding(.horizontal, CCXSpace.s16)
                .padding(.vertical, CCXSpace.s8)
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(alignment: .leading, spacing: CCXSpace.s12) {
                    Answer(request: request, resolving: resolving, resolve: resolve) {
                        reviewing = false
                        showTerminal()
                    }
                }
                .padding(CCXSpace.s16)
                .background(Color.ccxSurfaceRaised)
            }
            .background(Color.ccxSurfaceRaised)
            .navigationTitle((path as NSString).lastPathComponent)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { reviewing = false }.tint(Color.ccxTextPrimary)
                }
            }
        }
        .environment(\.wellFill, .ccxFillHover)
        .presentationDetents([.large])
        .sheetSurface()
    }

    private func resolve(_ decision: PermissionDecision) {
        guard resolving == nil else { return }
        resolving = decision
        Task {
            let arrived = await store.resolve(request.id, decision)
            answered(GivenAnswer(outcome: !arrived ? .notSent : decision == .allow ? .approved : .denied))
            // Once it arrived the card only waits to be taken away: a second answer would be refused.
            if !arrived { resolving = nil }
        }
    }
}

/// Deny and Allow with the time left; when that is over, the way to the terminal.
private struct Answer: View {
    @Environment(AppStore.self) private var store
    let request: PermissionRequest
    let resolving: PermissionDecision?
    let resolve: (PermissionDecision) -> Void
    let showTerminal: () -> Void

    var body: some View {
        TimelineView(.aligned(every: 1)) { ctx in
            let left = request.expiresDate.timeIntervalSince(ctx.date)
            VStack(alignment: .leading, spacing: CCXSpace.s12) {
                if left > 0 {
                    buttons
                    Text("\(Format.countdown(left)) left to answer here. The terminal can answer too.")
                        .font(CCXFont.meta)
                        .foregroundStyle(Color.ccxTextTertiary)
                        .monospacedDigit()
                } else {
                    Text("Time is up here. Answer in the terminal.")
                        .font(CCXFont.row)
                        .foregroundStyle(Color.ccxTextSecondary)
                        .accessibilityIdentifier("permission.expired")
                    ShowTerminalButton(action: showTerminal)
                }
            }
        }
    }

    private var buttons: some View {
        let isPlan = request.toolName == "ExitPlanMode"
        return HStack(spacing: CCXSpace.s8) {
            Button { resolve(.deny) } label: {
                BusyLabel(isPlan ? "Reject" : "Deny", busy: resolving == .deny)
            }
            .buttonStyle(.quietAction)
            .accessibilityIdentifier("permission.deny")

            Button { resolve(.allow) } label: {
                BusyLabel(isPlan ? "Approve" : "Allow Once", busy: resolving == .allow)
            }
            .buttonStyle(.primaryAction)
            .accessibilityIdentifier("permission.allow")
        }
        .controlSize(.large)
        .disabled(resolving != nil || store.isOffline)
    }
}

/// A wide button's text, or a spinner in its place while its action runs.
struct BusyLabel: View {
    let title: String
    var symbol: String?
    let busy: Bool

    init(_ title: String, symbol: String? = nil, busy: Bool) {
        self.title = title
        self.symbol = symbol
        self.busy = busy
    }

    var body: some View {
        Group {
            if let symbol { Label(title, systemImage: symbol) } else { Text(title) }
        }
        .opacity(busy ? 0 : 1)
        .overlay { if busy { ProgressView().controlSize(.small) } }
        .frame(maxWidth: .infinity)
    }
}

private struct ShowTerminalButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) { BusyLabel("Show Terminal", symbol: "apple.terminal", busy: false) }
            .buttonStyle(.primaryAction)
            .controlSize(.large)
            .accessibilityIdentifier("permission.showTerminal")
    }
}

private struct QuestionList: View {
    let questions: [ClaudeQuestion]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CCXSpace.s16) {
                ForEach(Array(questions.enumerated()), id: \.offset) { _, question in
                    VStack(alignment: .leading, spacing: CCXSpace.s8) {
                        Text(question.text).font(CCXFont.row.weight(.medium)).foregroundStyle(Color.ccxTextPrimary)
                        ForEach(Array(question.options.enumerated()), id: \.offset) { n, option in
                            HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s8) {
                                Text("\(n + 1).").monospacedDigit().foregroundStyle(Color.ccxTextTertiary)
                                VStack(alignment: .leading, spacing: 0) {
                                    Text(option.label).foregroundStyle(Color.ccxTextPrimary)
                                    if let detail = option.detail, !detail.isEmpty {
                                        Text(detail).font(CCXFont.meta).foregroundStyle(Color.ccxTextSecondary)
                                    }
                                }
                            }
                            .font(CCXFont.row)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .frame(maxHeight: 280)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityIdentifier("permission.question")
    }
}

/// Folder-trust dialog on screen (ADR 0001 D30). Never auto-accepted: one tap is the human answer (Q12). Saying no is
/// done in the terminal, the daemon only knows yes.
struct TrustCard: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    let showTerminal: () -> Void
    let answered: (GivenAnswer) -> Void
    @State private var sending = false

    var body: some View {
        SlotCard(status: .needsInput, symbol: "folder.badge.questionmark", title: "Trust this folder?") {
            Text("Claude Code asks whether it may work in")
                .font(CCXFont.row)
                .foregroundStyle(Color.ccxTextSecondary)
            Text(thread.workingDirectory ?? "")
                .font(ChatStyle.code)
                .foregroundStyle(Color.ccxTextPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("trust.folder")
            HStack(spacing: CCXSpace.s8) {
                Button(action: showTerminal) { BusyLabel("Show Terminal", busy: false) }
                    .buttonStyle(.quietAction)
                Button {
                    sending = true
                    Task {
                        let arrived = await store.trust(thread.id)
                        answered(GivenAnswer(outcome: arrived ? .approved : .notSent))
                        sending = false
                    }
                } label: {
                    BusyLabel("Trust Folder", busy: sending)
                }
                .buttonStyle(.primaryAction)
                .accessibilityIdentifier("trust.allow")
            }
            .controlSize(.large)
            .disabled(sending || store.isOffline)
        }
    }
}
