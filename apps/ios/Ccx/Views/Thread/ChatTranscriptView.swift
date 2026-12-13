import SwiftUI

/// Normalized transcript for the main agent or one subagent (SPEC §0.3: a
/// projection of the session `.jsonl`). Tool calls collapse to one row.
struct ChatTranscriptView: View {
    @Environment(AppStore.self) private var store
    let threadId: String
    let agentId: String?
    /// A subagent row exists but its transcript does not yet (patterns §8 "pending").
    var pendingAgent = false

    var body: some View {
        let messages = store.transcript(threadId: threadId, agentId: agentId)
        let items = ChatItem.grouped(from: messages)
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: CCXSpace.s12) {
                    if agentId != nil || pendingAgent {
                        ReadOnlyBanner()
                    }
                    ForEach(items) { item in
                        ChatItemView(item: item)
                            .id(item.id)
                    }
                    Color.clear.frame(height: 1).id(BottomAnchor.id)
                }
                .padding(.horizontal, CCXSpace.s16)
                .padding(.vertical, CCXSpace.s12)
            }
            .scrollDismissesKeyboard(.interactively)
            .defaultScrollAnchor(.bottom)
            .onChange(of: items.last?.id) { _, _ in
                withAnimation(Animation.snappy) { proxy.scrollTo(BottomAnchor.id, anchor: .bottom) }
            }
            // Re-entering a long transcript: LazyVStack + defaultScrollAnchor(.bottom) can restore to the bottom
            // before any row is laid out and render blank until the next message arrives. Jump explicitly once
            // the view is on screen (and again on the next run loop, after lazy rows have measured).
            .onAppear {
                proxy.scrollTo(BottomAnchor.id, anchor: .bottom)
                Task { @MainActor in
                    await Task.yield()
                    proxy.scrollTo(BottomAnchor.id, anchor: .bottom)
                }
            }
            .onChange(of: items.isEmpty) { _, empty in
                if !empty { proxy.scrollTo(BottomAnchor.id, anchor: .bottom) }
            }
        }
        .environment(\.mediaThread, (threadId: threadId, agentId: agentId))
        .overlay {
            if pendingAgent {
                ContentUnavailableView {
                    Label("Waiting for transcript…", systemImage: "hourglass")
                } description: {
                    Text("The subagent is starting.")
                }
            } else if items.isEmpty {
                ContentUnavailableView("No messages yet", systemImage: "text.bubble",
                                       description: Text(agentId == nil ? "Send a prompt to start." : "This subagent has not written anything yet."))
            }
        }
        // Reload after every reconnect: transcript events may have been missed while offline.
        .task(id: LoadKey(key: TranscriptKey(threadId: threadId, agentId: agentId), epoch: store.connectionEpoch)) {
            guard !pendingAgent else { return }
            await store.loadTranscript(threadId: threadId, agentId: agentId)
        }
    }

    private enum BottomAnchor { static let id = "chat-bottom" }
    private struct LoadKey: Hashable { var key: TranscriptKey; var epoch: Int }
}

private struct BoundaryDivider: View {
    let label: String

    var body: some View {
        HStack(spacing: CCXSpace.s8) {
            Rectangle().fill(Color.ccxBorderSubtle).frame(height: Metrics.hairline)
            Text(label).font(CCXFont.meta).foregroundStyle(Color.ccxTextTertiary).fixedSize()
            Rectangle().fill(Color.ccxBorderSubtle).frame(height: Metrics.hairline)
        }
    }
}

private struct ReadOnlyBanner: View {
    var body: some View {
        Label("Read-only subagent transcript", systemImage: "eye")
            .font(CCXFont.meta)
            .foregroundStyle(Color.ccxTextTertiary)
            .frame(maxWidth: .infinity)
            .padding(.bottom, CCXSpace.s4)
    }
}

private struct ChatItemView: View {
    let item: ChatItem

    var body: some View {
        switch item {
        case .user(let m): UserBubble(message: m)
        case .assistant(let m): AssistantText(message: m)
        case .thinking(let m): ThinkingRow(message: m)
        case .tool(let use, let result): ToolRow(use: use, result: result)
        case .orphanResult(let m): ToolResultBody(text: m.content ?? "", isError: m.isError == true)
        case .boundary: BoundaryDivider(label: "Context compacted")
        case .activity(_, let items): ActivityGroup(items: items)
        case .sentFiles(let m): SentFilesView(use: m)
        case .note(let m):
            Text(m.noteText)
                .font(CCXFont.monoId)
                .foregroundStyle(Color.ccxTextTertiary)
        }
    }
}

// MARK: - Rows

private struct UserBubble: View {
    let message: TranscriptMessage

    var body: some View {
        if message.agentID != nil {
            // Subagent transcripts: the first user message is the prompt main gave it.
            VStack(alignment: .leading, spacing: CCXSpace.s2) {
                Text("Prompt from main")
                    .font(CCXFont.eyebrow)
                    .foregroundStyle(Color.ccxTextTertiary)
                Text(message.text ?? "")
                    .font(CCXFont.body)
                    .foregroundStyle(Color.ccxTextPrimary)
                    .textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, CCXSpace.s12)
            .padding(.vertical, CCXSpace.s10)
            .background(Color.ccxFillSelected, in: .rect(cornerRadius: CCXRadius.md, style: .continuous))
        } else {
            // Your messages: images first, then a right-aligned bubble tinted with the accent.
            VStack(alignment: .trailing, spacing: CCXSpace.s8) {
            MessageImages(message: message, alignment: .trailing)
            if !(message.text ?? "").isEmpty {
            Text(message.text ?? "")
                .font(CCXFont.body)
                .foregroundStyle(Color.ccxTextPrimary)
                .textSelection(.enabled)
                .padding(.horizontal, CCXSpace.s16)
                .padding(.vertical, CCXSpace.s12)
                .background(Color.ccxAccentTint, in: .rect(cornerRadius: 22, style: .continuous))
            }
            }
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.leading, CCXSpace.s40)
        }
    }
}

/// A run of thinking + tool calls as one muted line ("Ran 5 commands, edited 1 file ›"); tap to expand.
private struct ActivityGroup: View {
    let items: [ChatItem]
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: CCXSpace.s8) {
            Button {
                withAnimation(Animation.snappy) { expanded.toggle() }
            } label: {
                HStack(spacing: CCXSpace.s6) {
                    if ChatItem.activityRunning(items) {
                        ProgressView().controlSize(.mini)
                    }
                    Text(ChatItem.activitySummary(items))
                        .font(CCXFont.row)
                        .foregroundStyle(Color.ccxTextTertiary)
                    Image(systemName: "chevron.right")
                        .font(.system(size: Metrics.glyphTiny, weight: .bold))
                        .foregroundStyle(Color.ccxTextTertiary)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("chat.activity")

            if expanded {
                VStack(alignment: .leading, spacing: CCXSpace.s8) {
                    ForEach(items) { ChatItemView(item: $0) }
                }
                .padding(.leading, CCXSpace.s8)
                .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct AssistantText: View {
    let message: TranscriptMessage

    var body: some View {
        Text(Markdown.attributed(message.text ?? ""))
            .font(CCXFont.body)
            .foregroundStyle(Color.ccxTextPrimary)
            .tint(Color.ccxAccentDefault)
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)
            .accessibilityIdentifier("chat.assistant")
    }
}

private struct ThinkingRow: View {
    let message: TranscriptMessage
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: CCXSpace.s4) {
            Button {
                withAnimation(Animation.snappy) { expanded.toggle() }
            } label: {
                HStack(spacing: CCXSpace.s4) {
                    Image(systemName: "brain")
                    Text("Thinking")
                    Image(systemName: "chevron.right")
                        .font(.system(size: Metrics.glyphTiny, weight: .bold))
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .font(CCXFont.label)
                .foregroundStyle(Color.ccxTextTertiary)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)

            Text(message.text ?? "")
                .font(CCXFont.meta.italic())
                .foregroundStyle(Color.ccxTextTertiary)
                .lineLimit(expanded ? nil : 2)
                .padding(.leading, CCXSpace.s8)
                .overlay(alignment: .leading) {
                    Rectangle().fill(Color.ccxBorderStrong).frame(width: Metrics.hairline)
                }
        }
    }
}

/// Collapsed by default: icon · tool name · one-line input summary · result state.
private struct ToolRow: View {
    let use: TranscriptMessage
    let result: TranscriptMessage?
    @State private var expanded = false

    var body: some View {
        let name = use.name ?? "Tool"
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(Animation.snappy) { expanded.toggle() }
            } label: {
                HStack(spacing: CCXSpace.s8) {
                    Image(systemName: ToolSummary.symbol(for: name))
                        .font(.system(size: Metrics.glyphMedium, weight: .semibold))
                        .foregroundStyle(Color.ccxTextSecondary)
                        .frame(width: Metrics.toolIconColumn)
                    Text(name)
                        .font(CCXFont.monoCode.weight(.semibold))
                        .foregroundStyle(Color.ccxTextPrimary)
                    Text(ToolSummary.summary(toolName: name, input: use.inputValue))
                        .font(CCXFont.monoCode)
                        .foregroundStyle(Color.ccxTextSecondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: CCXSpace.s4)
                    resultBadge
                    Image(systemName: "chevron.right")
                        .font(.system(size: Metrics.glyphTiny, weight: .bold))
                        .foregroundStyle(Color.ccxTextTertiary)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .padding(.horizontal, CCXSpace.s12)
                .padding(.vertical, CCXSpace.s8 + 1)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(name), \(ToolSummary.summary(toolName: name, input: use.inputValue))")
            .accessibilityValue(result == nil ? "running" : result?.isError == true ? "error" : "done")
            .accessibilityIdentifier("tool.\(name)")
            .accessibilityHint(expanded ? "Collapse" : "Expand")

            if expanded {
                Divider().overlay(Color.ccxBorderSubtle)
                VStack(alignment: .leading, spacing: CCXSpace.s8) {
                    if let input = use.inputValue {
                        Text(input.prettyPrinted)
                            .font(CCXFont.monoId)
                            .foregroundStyle(Color.ccxTextSecondary)
                            .lineLimit(Metrics.toolRowMaxLines)
                            .textSelection(.enabled)
                    }
                    if let result {
                        ToolResultBody(text: result.content ?? "", isError: result.isError == true)
                        MessageImages(message: result)
                    }
                }
                .padding(CCXSpace.s12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .transition(.opacity)
            }
        }
        .background(Color.ccxSurfacePanel, in: .rect(cornerRadius: CCXRadius.lg))
        .overlay(RoundedRectangle(cornerRadius: CCXRadius.lg).stroke(Color.ccxBorderSubtle))
    }

    @ViewBuilder private var resultBadge: some View {
        if let result {
            Image(systemName: result.isError == true ? "xmark" : "checkmark")
                .font(.system(size: Metrics.glyphSmall, weight: .bold))
                .foregroundStyle(result.isError == true ? CCXStatus.failed.fg : CCXStatus.done.dot)
        } else {
            ProgressView().controlSize(.mini)
        }
    }
}

private struct ToolResultBody: View {
    let text: String
    let isError: Bool

    var body: some View {
        Text(text)
            .font(CCXFont.monoId)
            .foregroundStyle(isError ? CCXStatus.failed.fg : Color.ccxTextSecondary)
            .lineLimit(Metrics.toolRowMaxLines)
            .padding(CCXSpace.s8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.ccxSurfaceSunken, in: .rect(cornerRadius: CCXRadius.md))
            .textSelection(.enabled)
    }
}

enum Markdown {
    /// Inline markdown (bold, italic, `code`, links); keeps line breaks.
    static func attributed(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var s = (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
        for run in s.runs where run.inlinePresentationIntent?.contains(.code) == true {
            s[run.range].font = CCXFont.monoCode
            s[run.range].foregroundColor = Color.ccxTextSecondary
        }
        return s
    }
}
