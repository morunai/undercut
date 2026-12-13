import SwiftUI

/// Normalized transcript for the main agent or one subagent (SPEC §0.3: a
/// projection of the session `.jsonl`). Tool calls collapse to one row.
struct ChatTranscriptView: View {
    @Environment(AppStore.self) private var store
    let threadId: String
    let agentId: String?

    var body: some View {
        let messages = store.transcript(threadId: threadId, agentId: agentId)
        let items = ChatItem.items(from: messages)
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Theme.Spacing.md) {
                    if agentId != nil {
                        ReadOnlyBanner()
                    }
                    ForEach(items) { item in
                        ChatItemView(item: item)
                            .id(item.id)
                    }
                    Color.clear.frame(height: 1).id(BottomAnchor.id)
                }
                .padding(.horizontal, Theme.Spacing.lg)
                .padding(.vertical, Theme.Spacing.md)
            }
            .scrollDismissesKeyboard(.interactively)
            .defaultScrollAnchor(.bottom)
            .onChange(of: items.last?.id) { _, _ in
                withAnimation(Theme.Motion.snappy) { proxy.scrollTo(BottomAnchor.id, anchor: .bottom) }
            }
        }
        .overlay {
            if items.isEmpty {
                ContentUnavailableView("No messages yet", systemImage: "text.bubble",
                                       description: Text(agentId == nil ? "Send a prompt to start." : "This subagent has not written anything yet."))
            }
        }
        .task(id: TranscriptKey(threadId: threadId, agentId: agentId)) {
            await store.loadTranscript(threadId: threadId, agentId: agentId)
        }
    }

    private enum BottomAnchor { static let id = "chat-bottom" }
}

private struct ReadOnlyBanner: View {
    var body: some View {
        Label("Read-only subagent transcript", systemImage: "eye")
            .font(Theme.Typography.caption)
            .foregroundStyle(Theme.Palette.textTertiary)
            .frame(maxWidth: .infinity)
            .padding(.bottom, Theme.Spacing.xs)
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
        case .orphanResult(let m): ToolResultBody(text: m.text, isError: m.isError == true)
        }
    }
}

// MARK: - Rows

private struct UserBubble: View {
    let message: ChatMessage

    var body: some View {
        HStack {
            Spacer(minLength: Theme.Spacing.xxl * 2)
            Text(message.text)
                .font(Theme.Typography.body)
                .foregroundStyle(Theme.Palette.textPrimary)
                .padding(.horizontal, Theme.Spacing.md + 2)
                .padding(.vertical, Theme.Spacing.sm + 2)
                .background(Theme.Palette.surfaceRaised, in: .rect(cornerRadius: Theme.Radius.lg))
                .overlay(RoundedRectangle(cornerRadius: Theme.Radius.lg).stroke(Theme.Palette.border))
                .textSelection(.enabled)
        }
    }
}

private struct AssistantText: View {
    let message: ChatMessage

    var body: some View {
        Text(Markdown.attributed(message.text))
            .font(Theme.Typography.body)
            .foregroundStyle(Theme.Palette.textPrimary)
            .tint(Theme.Palette.accent)
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)
    }
}

private struct ThinkingRow: View {
    let message: ChatMessage
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
            Button {
                withAnimation(Theme.Motion.snappy) { expanded.toggle() }
            } label: {
                HStack(spacing: Theme.Spacing.xs) {
                    Image(systemName: "brain")
                    Text("Thinking")
                    Image(systemName: "chevron.right")
                        .font(.system(size: Theme.Size.glyphTiny, weight: .bold))
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .font(Theme.Typography.captionStrong)
                .foregroundStyle(Theme.Palette.textTertiary)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)

            Text(message.text)
                .font(Theme.Typography.caption.italic())
                .foregroundStyle(Theme.Palette.textTertiary)
                .lineLimit(expanded ? nil : 2)
                .padding(.leading, Theme.Spacing.sm)
                .overlay(alignment: .leading) {
                    Rectangle().fill(Theme.Palette.borderStrong).frame(width: Theme.Size.hairline)
                }
        }
    }
}

/// Collapsed by default: icon · tool name · one-line input summary · result state.
private struct ToolRow: View {
    let use: ChatMessage
    let result: ChatMessage?
    @State private var expanded = false

    var body: some View {
        let name = use.toolName ?? "Tool"
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(Theme.Motion.snappy) { expanded.toggle() }
            } label: {
                HStack(spacing: Theme.Spacing.sm) {
                    Image(systemName: ToolSummary.symbol(for: name))
                        .font(.system(size: Theme.Size.glyphMedium, weight: .semibold))
                        .foregroundStyle(Theme.Palette.textSecondary)
                        .frame(width: Theme.Size.toolIconColumn)
                    Text(name)
                        .font(Theme.Typography.monoStrong)
                        .foregroundStyle(Theme.Palette.textPrimary)
                    Text(ToolSummary.summary(toolName: name, input: use.input))
                        .font(Theme.Typography.mono)
                        .foregroundStyle(Theme.Palette.textSecondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: Theme.Spacing.xs)
                    resultBadge
                    Image(systemName: "chevron.right")
                        .font(.system(size: Theme.Size.glyphTiny, weight: .bold))
                        .foregroundStyle(Theme.Palette.textTertiary)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .padding(.horizontal, Theme.Spacing.md)
                .padding(.vertical, Theme.Spacing.sm + 1)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(name), \(ToolSummary.summary(toolName: name, input: use.input))")
            .accessibilityHint(expanded ? "Collapse" : "Expand")

            if expanded {
                Divider().overlay(Theme.Palette.border)
                VStack(alignment: .leading, spacing: Theme.Spacing.sm) {
                    if let input = use.input {
                        Text(input.prettyPrinted)
                            .font(Theme.Typography.monoSmall)
                            .foregroundStyle(Theme.Palette.textSecondary)
                            .lineLimit(Theme.Size.toolRowMaxLines)
                            .textSelection(.enabled)
                    }
                    if let result {
                        ToolResultBody(text: result.text, isError: result.isError == true)
                    }
                }
                .padding(Theme.Spacing.md)
                .frame(maxWidth: .infinity, alignment: .leading)
                .transition(.opacity)
            }
        }
        .background(Theme.Palette.surface, in: .rect(cornerRadius: Theme.Radius.md))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.md).stroke(Theme.Palette.border))
    }

    @ViewBuilder private var resultBadge: some View {
        if let result {
            Image(systemName: result.isError == true ? "xmark" : "checkmark")
                .font(.system(size: Theme.Size.glyphSmall, weight: .bold))
                .foregroundStyle(result.isError == true ? Theme.Palette.danger : Theme.Palette.success)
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
            .font(Theme.Typography.monoSmall)
            .foregroundStyle(isError ? Theme.Palette.danger : Theme.Palette.textSecondary)
            .lineLimit(Theme.Size.toolRowMaxLines)
            .padding(Theme.Spacing.sm)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.Palette.surfaceSunken, in: .rect(cornerRadius: Theme.Radius.sm))
            .textSelection(.enabled)
    }
}

enum Markdown {
    /// Inline markdown (bold, italic, `code`, links); keeps line breaks.
    static func attributed(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var s = (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
        for run in s.runs where run.inlinePresentationIntent?.contains(.code) == true {
            s[run.range].font = Theme.Typography.mono
            s[run.range].foregroundColor = Theme.Palette.textSecondary
        }
        return s
    }
}
