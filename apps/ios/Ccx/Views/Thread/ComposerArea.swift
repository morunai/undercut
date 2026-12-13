import SwiftUI

/// Bottom overlay of the chat: pending permission card (if any) above a
/// floating glass composer. Both are system Liquid Glass and morph into each
/// other via `glassEffectID` when a permission arrives or is resolved.
struct ComposerArea: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    let selection: AgentSelection
    @Namespace private var glass

    var body: some View {
        let permission = store.state.pendingPermission(forThread: thread.id)
        GlassEffectContainer(spacing: Theme.Spacing.md) {
            VStack(spacing: Theme.Spacing.sm) {
                if let permission {
                    PermissionCard(request: permission, agentLabel: agentLabel(permission))
                        .glassEffectID("permission", in: glass)
                        .transition(.blurReplace)
                }
                Composer(thread: thread, readOnly: selection != .main)
                    .glassEffectID("composer", in: glass)
            }
        }
        .padding(.horizontal, Theme.Spacing.md)
        .padding(.bottom, Theme.Spacing.sm)
        .animation(Theme.Motion.spring, value: permission?.id)
    }

    private func agentLabel(_ p: PermissionRequest) -> String? {
        p.agentId.flatMap { id in store.state.agents.first { $0.id == id }?.label }
    }
}

// MARK: - Composer

private struct Composer: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    let readOnly: Bool

    @State private var text = ""
    @State private var sending = false
    @FocusState private var focused: Bool

    var body: some View {
        let canSend = !readOnly && !sending && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        HStack(alignment: .bottom, spacing: Theme.Spacing.sm) {
            TextField(readOnly ? "Read-only — switch to main to reply" : "Message \(thread.title)",
                      text: $text, axis: .vertical)
                .lineLimit(1...6)
                .font(Theme.Typography.body)
                .foregroundStyle(Theme.Palette.textPrimary)
                .focused($focused)
                .disabled(readOnly)
                .padding(.vertical, Theme.Spacing.xs + 1)
                .accessibilityIdentifier("composer.field")

            Button {
                send()
            } label: {
                Image(systemName: sending ? "ellipsis" : "arrow.up")
                    .font(.system(size: Theme.Size.glyphLarge, weight: .bold))
                    .frame(width: Theme.Size.sendButton - 8, height: Theme.Size.sendButton - 8)
                    .symbolEffect(.variableColor.iterative, isActive: sending)
            }
            .buttonStyle(.glassProminent)
            .buttonBorderShape(.circle)
            .disabled(!canSend)
            .accessibilityLabel("Send")
            .accessibilityIdentifier("composer.send")
        }
        .padding(.leading, Theme.Spacing.lg)
        .padding(.trailing, Theme.Spacing.xs + 2)
        .padding(.vertical, Theme.Spacing.xs + 2)
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: Theme.Radius.xxl))
    }

    private func send() {
        let prompt = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty, !readOnly else { return }
        sending = true
        Task {
            // Keep the draft if the daemon rejected it; the store surfaces the error.
            if await store.sendPrompt(prompt, to: thread.id) { text = "" }
            sending = false
        }
    }
}

// MARK: - Permission card

/// In-app permission prompt (SPEC §6). The same decision can come from the
/// push-notification actions registered in `PermissionNotifications`.
struct PermissionCard: View {
    @Environment(AppStore.self) private var store
    let request: PermissionRequest
    var agentLabel: String?

    @State private var resolving: PermissionDecision?

    var body: some View {
        let summary = ToolSummary.summary(toolName: request.toolName, input: request.input)
        let description = request.input["description"]?.stringValue

        VStack(alignment: .leading, spacing: Theme.Spacing.md) {
            HStack(spacing: Theme.Spacing.sm) {
                Image(systemName: "hand.raised.fill")
                    .foregroundStyle(Theme.Palette.accent)
                Text("Allow \(request.toolName)?")
                    .font(.headline)
                    .foregroundStyle(Theme.Palette.textPrimary)
                Spacer(minLength: 0)
                Text(Format.ago(request.createdAt))
                    .font(Theme.Typography.caption)
                    .foregroundStyle(Theme.Palette.textTertiary)
            }

            if let description {
                Text(description)
                    .font(Theme.Typography.rowSubtitle)
                    .foregroundStyle(Theme.Palette.textSecondary)
            }
            if let agentLabel {
                Label("Requested by \(agentLabel)", systemImage: "diamond")
                    .font(Theme.Typography.caption)
                    .foregroundStyle(Theme.Palette.textTertiary)
            }

            HStack(alignment: .top, spacing: Theme.Spacing.sm) {
                Image(systemName: ToolSummary.symbol(for: request.toolName))
                    .foregroundStyle(Theme.Palette.textTertiary)
                Text(summary)
                    .font(Theme.Typography.mono)
                    .foregroundStyle(Theme.Palette.textPrimary)
                    .lineLimit(4)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(Theme.Spacing.md)
            .background(Theme.Palette.surfaceSunken.opacity(0.7), in: .rect(cornerRadius: Theme.Radius.md))

            HStack(spacing: Theme.Spacing.sm) {
                Button { resolve(.deny) } label: {
                    Label("Deny", systemImage: "xmark").frame(maxWidth: .infinity)
                }
                .buttonStyle(.glass)
                .accessibilityIdentifier("permission.deny")

                Button { resolve(.allow) } label: {
                    Label("Allow", systemImage: "checkmark").frame(maxWidth: .infinity)
                }
                .buttonStyle(.glassProminent)
                .accessibilityIdentifier("permission.allow")
            }
            .controlSize(.large)
            .disabled(resolving != nil)
        }
        .padding(Theme.Spacing.lg)
        .glassEffect(.regular, in: .rect(cornerRadius: Theme.Radius.xxl))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Permission request for \(request.toolName)")
    }

    private func resolve(_ decision: PermissionDecision) {
        resolving = decision
        Task {
            await store.resolve(request.id, decision)
            resolving = nil
        }
    }
}
