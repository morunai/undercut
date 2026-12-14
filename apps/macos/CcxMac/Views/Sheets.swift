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
            }
        }
        .frame(width: 420)
        .preferredColorScheme(.dark)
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
            Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
            Button("Rename", action: commit)
                .keyboardShortcut(.defaultAction)
                .disabled(busy || text.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .onAppear {
            text = initial
            focused = true
        }
    }

    private func commit() {
        busy = true
        Task {
            if await save(text) { dismiss() }
            busy = false
        }
    }
}

private struct DeleteThreadSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var threadId: String
    @State private var result: DeleteThreadResult?
    @State private var busy = false

    var body: some View {
        let t = model.store.thread(threadId)
        let isTerminal = t.map { model.store.isTerminalThread($0) } ?? false
        SheetFrame(symbol: "trash", tint: .ccxActionDestructiveText,
                   title: "Delete \(isTerminal ? "terminal" : "thread") “\(t?.title ?? "")”?") {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(DeleteThreadSheetText.lines(t, result: result), id: \.self) { line in
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Image(systemName: "circle.fill").font(.system(size: 4)).foregroundStyle(Chrome.textTertiary)
                        Text(line).font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                if let message = result?.message {
                    Text(message)
                        .font(.system(size: 12))
                        .foregroundStyle(Color.ccxStatusNeedsInputFg)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 8).fill(Color.ccxStatusNeedsInputTint))
                        .accessibilityIdentifier("delete.refusal")
                }
            }
        } buttons: {
            Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
            if case .needsForce = result {
                Button("Discard Work and Delete", role: .destructive) { delete(force: true) }
                    .buttonStyle(.borderedProminent)
                    .tint(.ccxActionDestructiveBg)
                    .disabled(busy)
            } else {
                Button(result == nil ? "Delete" : "Try Again", role: .destructive) { delete(force: false) }
                    .keyboardShortcut(.defaultAction)
                    .buttonStyle(.borderedProminent)
                    .tint(.ccxActionDestructiveBg)
                    .disabled(busy || t == nil)
            }
        }
    }

    private func delete(force: Bool) {
        busy = true
        Task {
            let r = await model.store.deleteThread(threadId, force: force)
            if r == .deleted {
                model.close(.thread(threadId))
                dismiss()
            } else {
                result = r
            }
            busy = false
        }
    }
}

enum DeleteThreadSheetText {
    /// What deleting does. After a `branch_unmerged` refusal the lines say exactly what "Discard Work and Delete"
    /// throws away instead of the default "the branch is kept unless merged".
    static func lines(_ t: CcxThread?, result: DeleteThreadResult?) -> [String] {
        guard let t else { return [] }
        var out: [String] = []
        if t.isUnmanaged {
            out.append("Removes it from ccx. The session in your other terminal keeps running.")
        } else {
            out.append("Closes its terminal and quits the claude running in it.")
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
        if t.activeSessionID != nil {
            out.append("The conversation stays on disk: `claude --resume` can still open it.")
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
        }
    }
}

private struct DeleteProjectSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var projectId: String
    @State private var refusal: String?
    @State private var busy = false

    var body: some View {
        let p = model.store.project(projectId)
        let threads = model.store.state.threads(inProject: projectId)
        SheetFrame(symbol: "folder.badge.minus", tint: .ccxActionDestructiveText,
                   title: "Remove project “\(p?.name ?? "")”?") {
            VStack(alignment: .leading, spacing: 8) {
                Text(threads.isEmpty
                     ? "ccx forgets this project."
                     : "ccx forgets this project and closes its \(threads.count) thread\(threads.count == 1 ? "" : "s"), quitting the claude sessions running in them.")
                    .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                Text("The folder \(p.map { Format.shortPath($0.repoPath) } ?? "") and its files are not touched. You can add it again any time.")
                    .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                if let refusal {
                    Text(refusal)
                        .font(.system(size: 12))
                        .foregroundStyle(Color.ccxStatusNeedsInputFg)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 8).fill(Color.ccxStatusNeedsInputTint))
                }
            }
        } buttons: {
            Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
            // The sheet already says the threads go too, so confirming is the "force" the daemon asks for.
            Button(refusal == nil ? "Remove" : "Remove Anyway", role: .destructive) { remove(force: refusal != nil || !threads.isEmpty) }
                .keyboardShortcut(.defaultAction)
                .buttonStyle(.borderedProminent)
                .tint(.ccxActionDestructiveBg)
                .disabled(busy || p == nil)
        }
    }

    private func remove(force: Bool) {
        busy = true
        let threadIds = model.store.state.threads(inProject: projectId).map(\.id)
        Task {
            if let message = await model.store.deleteProject(projectId, force: force) {
                refusal = message
            } else {
                for id in threadIds { model.close(.thread(id)) }
                dismiss()
            }
            busy = false
        }
    }
}

private struct TakeoverSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var threadId: String
    @State private var busy = false

    var body: some View {
        let t = model.store.thread(threadId)
        let elsewhere = model.store.openElsewhere(threadId)
        SheetFrame(symbol: "exclamationmark.triangle.fill", tint: .ccxStatusNeedsInputDot,
                   title: "Open “\(t?.title ?? "")” here?") {
            VStack(alignment: .leading, spacing: 8) {
                Text("This session is open in \(elsewhere?.place ?? "another terminal")\(elsewhere.map { " (pid \($0.pids.map(String.init).joined(separator: ", ")))" } ?? ""). To continue it in ccx, that claude process will be closed. Its terminal window stays open.")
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
            }
        } buttons: {
            Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
            Button("Take Over", role: .destructive) {
                // Exactly what the sheet shows right now is confirmed (the daemon refuses if that set changed).
                guard let shown = elsewhere else { return }
                busy = true
                Task {
                    if await model.store.takeover(threadId, confirmed: shown) {
                        model.open(.thread(threadId))
                        dismiss()
                    }
                    busy = false
                }
            }
            .keyboardShortcut(.defaultAction)
            .buttonStyle(.borderedProminent)
            .tint(.ccxActionDestructiveBg)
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
                        StatusDot(status: c.status, live: store.isConnected).frame(width: 12, height: 12)
                        Text(c.title).font(.system(size: 12.5)).lineLimit(1)
                    }
                    .tag(c.id)
                }
                .frame(height: min(CGFloat(candidates.count) * 28 + 12, 260))
                .accessibilityIdentifier("nest.candidates")
            }
        } buttons: {
            Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
            Button("Nest") {
                guard let selection else { return }
                busy = true
                Task {
                    if await store.moveThread(threadId, under: selection) { dismiss() }
                    busy = false
                }
            }
            .keyboardShortcut(.defaultAction)
            .buttonStyle(.borderedProminent)
            .disabled(busy || selection == nil)
        }
    }
}
