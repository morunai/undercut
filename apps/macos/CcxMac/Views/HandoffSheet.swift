import Observation
import SwiftUI

/// Giving a thread to another agent: the text that would be sent, then the request. Nothing changes before `send`.
@MainActor
@Observable
final class HandoffDraft {
    let threadId: String
    /// AgentInfo.id of the agent that takes over.
    let to: String
    private(set) var preview: HandoffPreview?
    private(set) var problem: String?
    private(set) var isSending = false
    var note = ""
    @ObservationIgnored private let store: MacStore

    /// What the daemon takes, in bytes: a word in Vietnamese has more of them than letters.
    static let noteLimit = 4096

    init(threadId: String, to: String, store: MacStore) {
        self.threadId = threadId
        self.to = to
        self.store = store
    }

    private var trimmedNote: String { note.trimmingCharacters(in: .whitespacesAndNewlines) }
    var noteIsTooLong: Bool { trimmedNote.utf8.count > Self.noteLimit }
    var canSend: Bool { preview != nil && !isSending && !noteIsTooLong }

    func load() async {
        problem = nil
        await fetch()
    }

    private func fetch() async {
        do {
            preview = try await store.api.handoffPreview(threadId: threadId, to: to)
        } catch {
            preview = nil
            problem = ErrorText.humanize(error).sentence
        }
    }

    /// True once the other agent has the thread. Refused (the conversation went on, its agent began to work): the new text
    /// is fetched and shown with the reason, and only another click sends it.
    func send() async -> Bool {
        guard canSend, let preview else { return false }
        isSending = true
        problem = nil
        defer { isSending = false }
        // Only a turn the sheet spoke of is stopped.
        let stops = preview.warnings.contains { $0.kind == "working" }
        do {
            let thread = try await store.api.handOff(threadId: threadId, HandoffRequest(
                digest: preview.digest, note: trimmedNote.isEmpty ? nil : trimmedNote, stopWork: stops ? true : nil, to: to))
            store.apply(.threadUpserted(thread))
            return true
        } catch {
            let refused = if case DaemonClientError.http(409, _, _) = error { true } else { false }
            let sentence = ErrorText.unanswered(error, "The thread's mark changes when it is done.") ?? ErrorText.humanize(error).sentence
            if refused { await fetch() }
            // The reason of the refusal, unless there is no text any more either.
            if self.preview != nil { problem = sentence }
            return false
        }
    }
}

/// "Continue in Codex": what happens, a note, and exactly the text that goes to the other company. Asked each time.
struct HandoffSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var threadId: String
    var to: String
    @State private var draft: HandoffDraft?
    @State private var showsText = false
    @FocusState private var noteFocused: Bool

    var body: some View {
        let from = model.store.thread(threadId)?.agentName ?? CodingAgent.name(nil), name = CodingAgent.name(to)
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Image(systemName: CodingAgent.symbol(to))
                    .font(.system(size: to == CodingAgent.claude ? 14 : 11.5, weight: .semibold)).foregroundStyle(Color.ccxAccentDefault)
                    .frame(width: 30, height: 30).background(Circle().fill(Color.ccxAccentDefault.opacity(0.14)))
                VStack(alignment: .leading, spacing: 1) {
                    Text("Continue in \(name)").font(.system(size: 15, weight: .semibold))
                    Text(model.store.thread(threadId)?.title ?? "").font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary)
                        .lineLimit(1).truncationMode(.tail)
                }
            }
            Text("\(from) stops here. \(name) continues in the same tab and folder."
                 + (draft?.preview?.resumes == true ? " It goes back to its earlier conversation and gets what happened since." : ""))
                .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            if let draft { form(draft, name: name) }
            HStack(spacing: 8) {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(SecondaryButtonStyle())
                    .accessibilityIdentifier("handoff.cancel")
                Button { send() } label: { BusyLabel("Continue in \(name)", busy: draft?.isSending == true) }
                    .keyboardShortcut(.defaultAction).buttonStyle(PrimaryButtonStyle())
                    .disabled(draft?.canSend != true)
                    .accessibilityIdentifier("handoff.confirm")
            }
            .padding(.top, 4)
        }
        .padding(20)
        .task {
            let draft = HandoffDraft(threadId: threadId, to: to, store: model.store)
            self.draft = draft
            noteFocused = true
            await draft.load()
        }
    }

    @ViewBuilder private func form(_ draft: HandoffDraft, name: String) -> some View {
        @Bindable var draft = draft
        VStack(alignment: .leading, spacing: 5) {
            TextField("Note for \(name) (optional)", text: $draft.note, axis: .vertical)
                .textFieldStyle(.plain).font(.system(size: 13)).lineLimit(2...6)
                .focused($noteFocused)
                .onSubmit(send)
                .padding(.horizontal, 10).padding(.vertical, 8)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.black.opacity(0.3)))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(noteFocused ? Color.ccxAccentDefault.opacity(0.6) : Color.white.opacity(0.08)))
                .accessibilityIdentifier("handoff.note")
            if draft.noteIsTooLong {
                Text("This note is too long to send. Shorten it a little.").font(.system(size: 11.5)).foregroundStyle(Color.ccxStatusNeedsInputFg)
            }
        }
        if let preview = draft.preview {
            HandoffText(preview: preview, isOpen: $showsText)
            if !preview.warnings.isEmpty {
                VStack(alignment: .leading, spacing: 7) {
                    ForEach(Array(preview.warnings.enumerated()), id: \.offset) { _, warning in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Image(systemName: "exclamationmark.triangle").font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(Color.ccxStatusNeedsInputDot).frame(width: 14)
                            Text(warning.text).font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .accessibilityIdentifier("handoff.warnings")
            }
        } else if draft.problem == nil {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Reading the conversation…").font(.system(size: 12.5)).foregroundStyle(Chrome.textTertiary)
            }
            .frame(minHeight: 34)
        }
        if let problem = draft.problem {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text(problem).font(.system(size: 12)).foregroundStyle(Color.ccxStatusNeedsInputFg)
                    .fixedSize(horizontal: false, vertical: true)
                if draft.preview == nil {
                    Button("Try Again") { Task { await draft.load() } }.buttonStyle(.link).font(.system(size: 12))
                }
            }
            .accessibilityIdentifier("handoff.problem")
        }
    }

    private func send() {
        guard let draft else { return }
        // An input method still composing: its word belongs to the note.
        if let typed = TextComposition.commit() { draft.note = typed }
        Task {
            guard await draft.send() else { return }
            dismiss()
            model.terminals.existing(.thread(threadId))?.reconnectIfNeeded()
            model.open(.thread(threadId))
        }
    }
}

/// Who gets the text, how much it is, and all of it.
private struct HandoffText: View {
    var preview: HandoffPreview
    @Binding var isOpen: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { withAnimation(reduceMotion ? nil : .snappy(duration: 0.2)) { isOpen.toggle() } } label: {
                HStack(spacing: 8) {
                    Image(systemName: "paperplane").font(.system(size: 11, weight: .medium)).foregroundStyle(Chrome.textSecondary).frame(width: 14)
                    Text("This text will be sent to \(preview.recipient)").font(.system(size: 12.5, weight: .medium)).foregroundStyle(Chrome.textPrimary)
                    Spacer(minLength: 8)
                    Text("\(max(1, (preview.text.utf8.count + 512) / 1024)) KB").font(.system(size: 11.5)).monospacedDigit()
                        .foregroundStyle(Chrome.textTertiary)
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(Chrome.textTertiary)
                        .rotationEffect(.degrees(isOpen ? 90 : 0))
                }
                .padding(.horizontal, 10).frame(height: 34).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(isOpen ? "Hide the text" : "Show the text")
            .accessibilityValue(isOpen ? "expanded" : "collapsed")
            .accessibilityIdentifier("handoff.text")
            if isOpen {
                Rectangle().fill(Chrome.hairline).frame(height: 1)
                ScrollView {
                    Text(preview.text).font(.system(size: 11.5, design: .monospaced)).foregroundStyle(Chrome.textSecondary).lineSpacing(2)
                        .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading).padding(10)
                }
                .frame(height: 230)
            }
            Rectangle().fill(Chrome.hairline).frame(height: 1)
            Text(secrets).font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary).fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 10).padding(.vertical, 8)
        }
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.white.opacity(0.04)))
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color.white.opacity(0.08)))
    }

    private var secrets: String {
        switch preview.removedSecrets {
        case 0: "No passwords or keys were found in it. Some may have been missed."
        case 1: "1 password or key was removed. Others may have been missed."
        case let n: "\(n) passwords or keys were removed. Others may have been missed."
        }
    }
}
