import AppKit
import SwiftUI

/// Rename / delete / take-over sheets. Destructive ones say exactly what happens and what does not.
struct SheetHost: View {
    @Environment(AppModel.self) private var model
    var request: SheetRequest

    var body: some View {
        Group {
            switch request {
            case .renameThread(let id):
                RenameSheet(title: "Rename Thread", initial: model.store.thread(id)?.title ?? "") { name in
                    await model.store.renameThread(id, to: name)
                }
            case .renameProject(let id):
                RenameSheet(title: "Rename Project", initial: model.store.project(id)?.name ?? "") { name in
                    await model.store.renameProject(id, to: name)
                }
            case .deleteThread(let id):
                DeleteThreadSheet(threadId: id)
            case .deleteProject(let id):
                DeleteProjectSheet(projectId: id)
            case .takeover(let id):
                TakeoverSheet(threadId: id)
            case .nestThread(let id):
                NestThreadSheet(threadId: id)
            case .pairPhone:
                PairPhoneSheet()
            case .newWorktree(let projectId):
                NewWorktreeSheet(projectId: projectId)
            case .moveWorktree(let id):
                MoveWorktreeSheet(threadId: id)
            case .remoteFolder:
                RemoteFolderSheet()
            case .handoff(let id, let agent):
                HandoffSheet(threadId: id, to: agent)
            }
        }
        .frame(width: request.width)
        .preferredColorScheme(.dark)
    }
}

extension SheetRequest {
    var width: CGFloat {
        switch self {
        case .pairPhone: 460
        case .newWorktree, .handoff: 480
        case .remoteFolder: 520
        case .deleteThread, .deleteProject, .moveWorktree: 440
        default: 420
        }
    }
}

private struct SheetFrame<Content: View, Buttons: View>: View {
    var symbol: String
    var tint: Color
    var title: String
    @ViewBuilder var content: Content
    @ViewBuilder var buttons: Buttons

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Image(systemName: symbol)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(tint)
                    .frame(width: 30, height: 30)
                    .background(Circle().fill(tint.opacity(0.14)))
                Text(title).font(.system(size: 15, weight: .semibold))
            }
            content
            HStack(spacing: 8) {
                Spacer()
                buttons
            }
            .padding(.top, 4)
        }
        .padding(20)
    }
}

private struct RenameSheet: View {
    @Environment(\.dismiss) private var dismiss
    var title: String
    var initial: String
    var save: (String) async -> Bool
    @State private var text = ""
    @State private var busy = false
    @FocusState private var focused: Bool

    var body: some View {
        SheetFrame(symbol: "pencil", tint: .ccxAccentDefault, title: title) {
            TextField("Name", text: $text)
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 13))
                .focused($focused)
                .onSubmit(commit)
        } buttons: {
            Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(SecondaryButtonStyle())
            Button("Rename", action: commit)
                .keyboardShortcut(.defaultAction)
                .buttonStyle(PrimaryButtonStyle())
                .disabled(busy || text.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .onAppear {
            text = initial
            focused = true
        }
    }

    private func commit() {
        // A click on Rename while an input method still composes (Telex keeps a word marked until a space) would
        // save the name without that word: take it first.
        if let typed = TextComposition.commit() { text = typed }
        let name = text
        busy = true
        Task {
            if await save(name) { dismiss() }
            busy = false
        }
    }
}

/// Input-method composition in a SwiftUI text field: the marked (still composing) text is not in the field's binding
/// yet, so a button that reads the binding would miss it.
@MainActor
enum TextComposition {
    /// Commits the composition of a focused field as typed text (as a click elsewhere does) and returns the field's
    /// whole text; nil when nothing is composing.
    @discardableResult
    static func commit() -> String? {
        for window in [NSApp.keyWindow].compactMap({ $0 }) + NSApp.windows where window.isVisible {
            guard let editor = window.firstResponder as? NSTextView, editor.isFieldEditor, editor.hasMarkedText() else {
                continue
            }
            return commit(in: editor)
        }
        return nil
    }

    /// A multiline editor owns its composition directly, without a shared field editor.
    @discardableResult
    static func commit(in editor: NSTextView) -> String {
        if editor.hasMarkedText() {
            editor.unmarkText()
            editor.inputContext?.discardMarkedText()
            editor.didChangeText()
        }
        return editor.string
    }
}

enum DeleteThreadSheetText {
    /// What deleting does. After a `branch_unmerged` refusal the lines say exactly what "Discard Work and Delete"
    /// throws away instead of the default "the branch is kept unless merged".
    static func lines(_ t: CcxThread?, result: DeleteThreadResult?) -> [String] {
        guard let t else { return [] }
        var out: [String] = []
        if t.isUnmanaged {
            out.append("Removes it from \(Brand.name). The session in your other terminal keeps running.")
        } else {
            out.append("Closes its terminal and quits the \(t.agentId) running in it.")
        }
        if let wt = t.worktreePath, t.branch != nil, !t.isUnmanaged {
            if case .needsForce = result {
                out.append("Deleting anyway removes the worktree \(Format.shortPath(wt)) with any uncommitted changes in it.")
                out.append("It also deletes the branch \(t.branch ?? "") with its unmerged commits. This cannot be undone.")
            } else {
                out.append("Removes the worktree \(Format.shortPath(wt)). The branch is kept unless it is merged.")
            }
        } else {
            out.append("Files in the project folder are not touched.")
        }
        if t.activeSessionID != nil, let resume = CodingAgent.resumeCommand(t.agent, session: "") {
            out.append("The conversation stays on disk: `\(resume.trimmingCharacters(in: .whitespaces))` can still open it.")
        }
        return out
    }
}

extension DeleteThreadResult {
    var message: String? {
        switch self {
        case .deleted: nil
        case .needsForce(let m): m
        case .failed(let m): "Nothing was deleted: \(m)"
        case .unanswered(let m): m
        }
    }
}

private struct TakeoverSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var threadId: String
    @State private var busy = false
    @State private var refusal: ProcessCheckRefusal?
    /// What the user confirmed (Retry after `writers_unknown` sends exactly that again).
    @State private var confirmed: OpenElsewhere?

    var body: some View {
        let t = model.store.thread(threadId)
        let elsewhere = model.store.openElsewhere(threadId)
        SheetFrame(symbol: "exclamationmark.triangle.fill", tint: .ccxStatusNeedsInputDot,
                   title: "Open “\(t?.title ?? "")” here?") {
            VStack(alignment: .leading, spacing: 8) {
                Text("This session is open in \(elsewhere?.place ?? "another terminal")\(elsewhere.map { " (pid \($0.pids.map(String.init).joined(separator: ", ")))" } ?? ""). To continue it in \(Brand.name), that claude process will be closed. Its terminal window stays open.")
                    .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                Text("Anything it is doing right now stops. The conversation itself is kept and continues here.")
                    .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                if let blocker = elsewhere?.takeoverBlocker {
                    Text(blocker)
                        .font(.system(size: 12.5)).foregroundStyle(Color.ccxStatusNeedsInputFg)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let refusal {
                    Label(refusal.message, systemImage: "exclamationmark.triangle.fill")
                        .font(.system(size: 12)).foregroundStyle(Color.ccxStatusNeedsInputFg)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("takeover.refusal")
                }
            }
        } buttons: {
            Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(SecondaryButtonStyle())
            Button(refusal?.writersUnknown == true ? "Retry" : "Take Over", role: .destructive) {
                // Exactly what the sheet shows right now is confirmed (the daemon refuses if that set changed); a
                // retry after a failed process check sends what was confirmed then.
                guard let shown = refusal?.writersUnknown == true ? (confirmed ?? elsewhere) : elsewhere else { return }
                confirmed = shown
                busy = true
                Task {
                    refusal = await model.store.takeover(threadId, confirmed: shown)
                    if refusal == nil {
                        model.open(.thread(threadId))
                        dismiss()
                    }
                    busy = false
                }
            }
            .buttonStyle(PrimaryButtonStyle())
            .disabled(busy || elsewhere == nil || elsewhere?.takeoverBlocker != nil)
        }
    }
}

/// "Nest Under…": pick a thread of the same project (not itself or one of its own forks).
private struct NestThreadSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var threadId: String
    @State private var selection: String?
    @State private var busy = false

    var body: some View {
        let store = model.store
        let t = store.thread(threadId)
        let candidates = t.map { ThreadNesting.candidates(for: $0, in: store.state.threads) } ?? []
        SheetFrame(symbol: "arrow.turn.down.right", tint: .ccxAccentDefault, title: "Nest “\(t?.title ?? "")” under…") {
            if candidates.isEmpty {
                Text("No other thread in this project can hold it.")
                    .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
            } else {
                List(candidates, id: \.id, selection: $selection) { c in
                    HStack(spacing: 6) {
                        ThreadMarkView(threadId: c.id)
                        Text(c.title).font(.system(size: 12.5)).lineLimit(1)
                    }
                    .tag(c.id)
                }
                .frame(height: min(CGFloat(candidates.count) * 28 + 12, 260))
                .accessibilityIdentifier("nest.candidates")
            }
        } buttons: {
            Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(SecondaryButtonStyle())
            Button("Nest") {
                guard let selection else { return }
                busy = true
                Task {
                    if await store.moveThread(threadId, under: selection) { dismiss() }
                    busy = false
                }
            }
            .keyboardShortcut(.defaultAction)
            .buttonStyle(PrimaryButtonStyle())
            .disabled(busy || selection == nil)
        }
    }
}
