import SwiftUI

/// One line of a delete preview or receipt.
struct ConsequenceLine: Hashable, Sendable {
    enum Tone: Hashable, Sendable { case stop, remove, keep, info }
    var tone: Tone
    var text: String
    /// A folder the user may want to see (kept work): "Reveal in Finder".
    var revealPath: String?

    var symbol: String {
        switch tone {
        case .stop: "stop.circle"
        case .remove: "trash"
        case .keep: "checkmark.shield"
        case .info: "info.circle"
        }
    }

    var color: Color {
        switch tone {
        case .stop: .ccxStatusNeedsInputDot
        case .remove: .ccxActionDestructiveText
        case .keep: .ccxStatusDoneDot
        case .info: Chrome.textTertiary
        }
    }
}

/// The exact consequences of deleting a thread / removing a project, from the daemon's previews and receipts (Q4).
enum DeletePreviewText {
    /// "End Shell" for a terminal tab, "Delete Thread" for a Claude thread.
    static func verb(kind: ThreadKind?) -> String { kind == .terminal ? "End Shell" : "Delete Thread" }

    static func title(kind: ThreadKind?, name: String) -> String {
        kind == .terminal ? "End the shell “\(name)”?" : "Delete the thread “\(name)”?"
    }

    static func processLine(_ p: DeleteProcess) -> String {
        switch p.what {
        case .claude: "Quits Claude. A reply in progress is interrupted."
        case .shell: "Ends the shell (\(p.command))."
        case .program: "Stops \(p.command)."
        }
    }

    /// What stops, short: Claude's own helpers (MCP servers it started) are one line, commands are shortened.
    static func stopLines(_ processes: [DeleteProcess], agent: String = CodingAgent.name(nil)) -> [ConsequenceLine] {
        guard !processes.isEmpty else { return [ConsequenceLine(tone: .info, text: "Nothing is running in it right now.")] }
        let hasClaude = processes.contains { $0.what == .claude }
        var out: [ConsequenceLine] = []
        if hasClaude { out.append(ConsequenceLine(tone: .stop, text: "Quits \(agent). A reply in progress is interrupted.")) }
        let shells = processes.filter { $0.what == .shell }
        for sh in shells { out.append(ConsequenceLine(tone: .stop, text: "Ends the shell (\(shortCommand(sh.command)))." )) }
        let programs = processes.filter { $0.what == .program }
        if hasClaude, !programs.isEmpty {
            out.append(ConsequenceLine(tone: .stop, text: "Stops \(programs.count == 1 ? "a helper" : "\(programs.count) helpers") \(agent) started (MCP servers, tools)."))
        } else {
            for p in programs { out.append(ConsequenceLine(tone: .stop, text: "Stops \(shortCommand(p.command)).")) }
        }
        return out
    }

    /// "/opt/homebrew/bin/node /x/y/server.js --flag" → "node server.js --flag" (≤ 40 characters).
    static func shortCommand(_ command: String) -> String {
        let parts = command.split(separator: " ").map { String($0) }
        let short = parts.map { $0.hasPrefix("/") ? ($0 as NSString).lastPathComponent : $0 }.joined(separator: " ")
        return short.count > 40 ? String(short.prefix(39)) + "…" : short
    }

    /// Child terminals (§11) the delete closes: "Stops pnpm dev (port 5173) in the terminal “dev”."
    static func terminalLines(_ plans: [DeleteTerminalPlan]?) -> [ConsequenceLine] {
        (plans ?? []).map { t in
            let ports = t.ports.isEmpty ? "" : " (port\(t.ports.count == 1 ? "" : "s") \(t.ports.map(String.init).joined(separator: ", ")))"
            if t.running, let cmd = t.command, !cmd.isEmpty {
                return ConsequenceLine(tone: .stop, text: "Stops \(shortCommand(cmd))\(ports) in the terminal “\(t.title)”.")
            }
            return ConsequenceLine(tone: .stop, text: t.running ? "Closes the terminal “\(t.title)”\(ports)." : "Removes the ended terminal “\(t.title)”.")
        }
    }

    static func lines(_ p: ThreadDeletePreview, repoPath: String?) -> [ConsequenceLine] {
        var out: [ConsequenceLine] = []
        out += stopLines(p.processes)
        out += terminalLines(p.terminals)
        if let wt = p.worktree {
            out.append(worktreeLine(wt, owner: p.newWorktreeOwner))
        }
        if let b = p.branch {
            out.append(branchLine(b))
        }
        if p.conversationKept {
            out.append(ConsequenceLine(tone: .keep, text: "The conversation stays in Claude Code's history; you can resume it later."))
        }
        if !p.childrenMovedToTopLevel.isEmpty {
            let n = p.childrenMovedToTopLevel.count
            out.append(ConsequenceLine(tone: .info, text: "\(n) fork\(n == 1 ? "" : "s") under it stay\(n == 1 ? "s" : ""), moved to the top level."))
        }
        if !p.mainRepoTouched {
            out.append(ConsequenceLine(tone: .keep, text: "Your main folder\(repoPath.map { " \(Format.shortPath($0))" } ?? "") is not touched."))
        }
        return out
    }

    static func worktreeLine(_ wt: DeleteWorktreePlan, owner: String?) -> ConsequenceLine {
        let path = Format.shortPath(wt.path)
        switch wt.action {
        case .remove:
            return ConsequenceLine(tone: .remove, text: "Removes the worktree folder \(path) that \(Brand.name) created for it.")
        case .keep:
            let why: String = switch wt.reason {
            case .mainRepo: "it is your project folder"
            case .notOwned: "\(Brand.name) didn't create it"
            case .shared: "other threads use it too"
            case .changed: "it is no longer the checkout \(Brand.name) made"
            case .dirty: "it has uncommitted changes"
            case .ignoredFiles: "it has files Git ignores and can't restore (\(wt.ignoredSummary ?? "local files"))"
            case .unmerged: (wt.looseCommits ?? 0) > 0 ? "it has commits on no branch" : "its branch has commits that aren't merged"
            default: wt.reasonText ?? "it is kept"
            }
            if wt.reason == .mainRepo {
                return ConsequenceLine(tone: .keep, text: "Keeps the folder \(path): \(why).")
            }
            let taker = owner != nil && wt.reason == .shared ? " A fork sharing it takes it over." : ""
            return ConsequenceLine(tone: .keep, text: "Keeps the folder \(path): \(why).\(taker)", revealPath: wt.path)
        }
    }

    static func branchLine(_ b: DeleteBranchPlan) -> ConsequenceLine {
        switch b.action {
        case .delete:
            return ConsequenceLine(tone: .remove, text: "Deletes the branch \(b.name).")
        case .keep:
            let why: String = switch b.reason {
            case .notOwned: "\(Brand.name) didn't create it"
            case .shared: "other threads use it"
            case .unmerged: "it has commits that aren't merged"
            case .worktreeKept: "its folder is kept"
            default: b.reasonText ?? "it is kept"
            }
            return ConsequenceLine(tone: .keep, text: "Keeps the branch \(b.name): \(why).")
        }
    }

    /// After the delete: what happened (stopped processes, folder and branch) with kept folders to reveal.
    static func receipt(_ r: DeleteThreadResponse, repoPath: String?) -> [ConsequenceLine] {
        var out: [ConsequenceLine] = (r.stopped ?? []).map { p in
            let text: String = switch p.what {
            case .claude: "Claude was stopped."
            case .shell: "The shell (\(p.command)) was ended."
            case .program: "\(p.command) was stopped."
            }
            return ConsequenceLine(tone: .stop, text: text)
        }
        for t in r.terminals ?? [] {
            let job = t.running ? t.command.map { " (\(shortCommand($0)) stopped)" } ?? "" : ""
            out.append(ConsequenceLine(tone: .stop, text: "The terminal “\(t.title)” was closed\(job)."))
        }
        if let wt = r.worktree {
            switch wt.action {
            case .remove: out.append(ConsequenceLine(tone: .remove, text: "Removed the worktree folder \(Format.shortPath(wt.path))."))
            case .keep: out.append(worktreeLine(wt, owner: nil))
            }
        } else if let kept = r.keptWorktree {
            out.append(ConsequenceLine(tone: .keep, text: "Kept the folder \(Format.shortPath(kept)).", revealPath: kept))
        }
        if let b = r.branch {
            out.append(b.action == .delete ? ConsequenceLine(tone: .remove, text: "Deleted the branch \(b.name).") : branchLine(b))
        }
        out.append(ConsequenceLine(tone: .keep, text: "Your main folder\(repoPath.map { " \(Format.shortPath($0))" } ?? "") was not touched."))
        return out
    }

    /// One sentence for the receipt toast: "Deleted “Fix cart”. Kept its folder fix-cart and the branch fix-cart."
    static func receiptSentence(_ r: DeleteThreadResponse?, title: String, ended: Bool) -> (text: String, reveal: String?) {
        var head = ended ? "Ended “\(title)”." : "Deleted “\(title)”."
        guard let r else { return (head, nil) }
        var kept: [String] = []
        var removed: [String] = []
        var reveal: String?
        if let wt = r.worktree, wt.reason != .mainRepo, wt.reason != .notOwned {
            let name = (wt.path as NSString).lastPathComponent
            if wt.action == .keep { kept.append("its folder \(name)"); reveal = wt.path } else { removed.append("its folder") }
        } else if let k = r.keptWorktree {
            kept.append("its folder \((k as NSString).lastPathComponent)")
            reveal = k
        }
        if let b = r.branch, b.reason != .notOwned {
            if b.action == .keep { kept.append("the branch \(b.name)") } else { removed.append("the branch \(b.name)") }
        }
        if !removed.isEmpty { head += " Removed \(removed.joined(separator: " and "))." }
        if !kept.isEmpty { head += " Kept \(kept.joined(separator: " and "))." }
        return (head, reveal)
    }

    /// Worth a receipt sheet: some work was kept outside the project folder.
    static func hasKeptWork(_ lines: [ConsequenceLine]) -> Bool { lines.contains { $0.revealPath != nil } }

    /// `agent`: `Thread.agent` by thread id.
    static func projectLines(_ p: ProjectDeletePreview, agent: (String) -> String? = { _ in nil }) -> [ConsequenceLine] {
        var out: [ConsequenceLine] = []
        let n = p.threads.count
        if n > 0 {
            out.append(ConsequenceLine(tone: .stop, text: "Closes its \(n) thread\(n == 1 ? "" : "s") and tab\(n == 1 ? "" : "s")."))
        }
        let procs = p.threads.flatMap(\.processes)
        let claudes = procs.count { $0.what == .claude }
        let shells = procs.filter { $0.what == .shell }
        let programs = p.threads.flatMap { t in t.processes.contains { $0.what == .claude } ? [] : t.processes.filter { $0.what == .program } }
        if claudes > 0 {
            let names = Self.names(p.threads.filter { $0.processes.contains { $0.what == .claude } }.map { CodingAgent.name(agent($0.threadID)) })
            out.append(ConsequenceLine(tone: .stop, text: "Quits \(claudes == 1 ? "the \(names) session" : "\(claudes) \(names) sessions") running there."))
        }
        if !shells.isEmpty || !programs.isEmpty {
            var seen: [String] = []
            for c in (programs + shells).map({ DeletePreviewText.shortCommand($0.command) }) where !seen.contains(c) { seen.append(c) }
            let names = seen.prefix(3).joined(separator: ", ")
            let n = shells.count + programs.count
            out.append(ConsequenceLine(tone: .stop, text: "Ends \(n == 1 ? "a shell or program" : "\(n) shells and programs") (\(names)\(seen.count > 3 ? ", …" : ""))."))
        }
        let terminals = p.threads.flatMap { $0.terminals ?? [] }
        if !terminals.isEmpty {
            let jobs = terminals.filter { $0.running && $0.command != nil }
            let ports = terminals.flatMap(\.ports).sorted()
            let what = jobs.prefix(3).compactMap { $0.command.map(DeletePreviewText.shortCommand) }.joined(separator: ", ")
            out.append(ConsequenceLine(tone: .stop, text: "Closes \(terminals.count) thread terminal\(terminals.count == 1 ? "" : "s")"
                + (what.isEmpty ? "" : ", stopping \(what)\(jobs.count > 3 ? ", …" : "")")
                + (ports.isEmpty ? "" : " (port\(ports.count == 1 ? "" : "s") \(ports.map(String.init).joined(separator: ", ")))") + "."))
        }
        for path in p.removedPaths {
            out.append(ConsequenceLine(tone: .remove, text: "Removes the worktree folder \(Format.shortPath(path))."))
        }
        if !p.deletedBranches.isEmpty {
            out.append(ConsequenceLine(tone: .remove, text: "Deletes the branch\(p.deletedBranches.count == 1 ? "" : "es") \(p.deletedBranches.joined(separator: ", "))."))
        }
        for path in p.keptPaths {
            let reason = p.threads.first { $0.worktree?.path == path }?.worktree.map { worktreeLine($0, owner: nil).text }
            out.append(ConsequenceLine(tone: .keep, text: reason ?? "Keeps \(Format.shortPath(path)) (it has work in it).", revealPath: path))
        }
        if !p.lanes.isEmpty {
            out.append(ConsequenceLine(tone: .info, text: "Closes \(p.lanes.count) lane shell\(p.lanes.count == 1 ? "" : "s"); their folders stay."))
        }
        let kept = p.threads.filter(\.conversationKept)
        if !kept.isEmpty {
            out.append(ConsequenceLine(tone: .keep, text: "Conversations stay in \(Self.names(kept.map { CodingAgent.product(agent($0.threadID)) }))'s history."))
        }
        out.append(ConsequenceLine(tone: .keep, text: "Your project folder \(Format.shortPath(p.repoPath)) and its files are not touched. You can add it again any time."))
        return out
    }
}

extension DeletePreviewText {
    /// "Claude", "Claude and Codex": each once.
    fileprivate static func names(_ all: [String]) -> String { Set(all).sorted().joined(separator: " and ") }
}

/// A list of consequence lines; kept folders get "Reveal in Finder".
struct ConsequenceList: View {
    @Environment(AppModel.self) private var model
    var lines: [ConsequenceLine]

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            ForEach(lines, id: \.self) { line in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: line.symbol).font(.system(size: 11, weight: .semibold)).foregroundStyle(line.color)
                        .frame(width: 14)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(line.text).font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                        if let path = line.revealPath {
                            Button("Reveal in Finder") { model.revealInFinder(path) }.disabled(!model.canRevealInFinder)
                                .buttonStyle(.link).font(.system(size: 11.5))
                        }
                    }
                }
            }
        }
        .accessibilityIdentifier("delete.consequences")
    }
}

struct DeleteSheetFrame<Content: View, Buttons: View>: View {
    var symbol: String
    var tint: Color
    var title: String
    @ViewBuilder var content: Content
    @ViewBuilder var buttons: Buttons

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Image(systemName: symbol)
                    .font(.system(size: 15, weight: .semibold)).foregroundStyle(tint)
                    .frame(width: 30, height: 30).background(Circle().fill(tint.opacity(0.14)))
                Text(title).font(.system(size: 15, weight: .semibold)).fixedSize(horizontal: false, vertical: true)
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

private struct Notice: View {
    var text: String
    var details: String?
    @State private var showDetails = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(text).font(.system(size: 12)).foregroundStyle(Color.ccxStatusNeedsInputFg)
                .fixedSize(horizontal: false, vertical: true)
            if let details {
                DisclosureGroup("Details", isExpanded: $showDetails) {
                    Text(details).font(.system(size: 11, design: .monospaced)).foregroundStyle(Chrome.textTertiary)
                        .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                }
                .font(.system(size: 11))
            }
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.ccxStatusNeedsInputTint))
        .accessibilityIdentifier("delete.refusal")
    }
}

/// Delete Thread / End Shell: one compact sheet from the daemon's preview — what stops, then a checkbox for each
/// thing ccx created (worktree folder, branch) with the preview's defaults, and plain lines for what it keeps.
/// Cancel is the only keyboard default; the destructive button must be clicked. Afterwards a receipt toast with
/// Reveal in Finder for kept folders.
struct DeleteThreadSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var threadId: String
    @State private var preview: ThreadDeletePreview?
    @State private var failure: DeleteFailure?
    @State private var refusal: String?
    @State private var busy = false
    @State private var removeWorktree = false
    @State private var deleteBranch = false
    @State private var choicesSeeded = false
    @State private var laneRemove: Set<String> = []
    @State private var laneBranch: Set<String> = []
    /// Snapshot for the receipt (the thread is gone afterwards).
    @State private var title = ""
    @State private var kind: ThreadKind?

    var body: some View {
        let t = model.store.thread(threadId)
        let repo = t.flatMap { model.store.project($0.projectID)?.repoPath }
        let plan = preview.map { DeleteChoicesPlan(preview: $0, agent: t?.agent) }
        // Its own worktree goes too: then it is a deletion, not only the end of a shell.
        let verbKind: ThreadKind? = preview?.worktree?.owned == true ? nil : t?.kind ?? kind
        let discards = plan?.discardsChanges(removeWorktree: removeWorktree, lanes: laneRemove) ?? false
        DeleteSheetFrame(symbol: (t?.kind ?? kind) == .terminal ? "stop.circle" : "trash", tint: .ccxActionDestructiveText,
                         title: DeletePreviewText.title(kind: verbKind, name: t?.title ?? title)) {
            VStack(alignment: .leading, spacing: 10) {
                if let preview, let plan {
                    ConsequenceList(lines: plan.stopLines)
                    if let wt = preview.worktree {
                        if plan.worktreeChoice {
                            VStack(alignment: .leading, spacing: 3) {
                                Toggle(isOn: $removeWorktree) {
                                    Text("Remove worktree folder ").font(.system(size: 12.5))
                                        + Text((wt.path as NSString).lastPathComponent).font(.system(size: 12, design: .monospaced))
                                }
                                .toggleStyle(.checkbox)
                                .accessibilityIdentifier("delete.removeWorktree")
                                if let n = wt.dirtyFiles, n > 0 {
                                    Label("\(n) uncommitted file\(n == 1 ? "" : "s")\(removeWorktree ? " will be discarded" : " — kept unless you check this")",
                                          systemImage: "exclamationmark.triangle.fill")
                                        .font(.system(size: 11.5)).foregroundStyle(Color.ccxStatusNeedsInputFg).padding(.leading, 20)
                                }
                                if let note = plan.looseCommitsNote(wt.looseCommits, removing: removeWorktree) {
                                    Label(note, systemImage: "exclamationmark.triangle.fill")
                                        .font(.system(size: 11.5)).foregroundStyle(Color.ccxStatusNeedsInputFg).padding(.leading, 20)
                                }
                                if !wt.uniqueIgnored.isEmpty || wt.uniqueIgnoredCount > 0 {
                                    IgnoredFilesWarning(worktree: wt, removing: removeWorktree)
                                        .padding(.leading, 20)
                                }
                            }
                        } else {
                            ConsequenceList(lines: [plan.keptFolderLine(wt)])
                        }
                    }
                    if let b = preview.branch {
                        if plan.branchChoice {
                            VStack(alignment: .leading, spacing: 3) {
                                Toggle(isOn: $deleteBranch) {
                                    Text("Delete branch ").font(.system(size: 12.5))
                                        + Text(b.name).font(.system(size: 12, design: .monospaced))
                                }
                                .toggleStyle(.checkbox)
                                .disabled(plan.worktreeChoice && !removeWorktree)
                                .accessibilityIdentifier("delete.deleteBranch")
                                if let note = plan.branchNote(removeWorktree: removeWorktree) {
                                    Text(note).font(.system(size: 11.5))
                                        .foregroundStyle(note.contains("not merged") || note.contains("Not merged") ? Color.ccxStatusNeedsInputFg : Chrome.textTertiary)
                                        .padding(.leading, 20)
                                }
                            }
                        } else {
                            ConsequenceList(lines: [plan.keptBranchLine(b)])
                        }
                    }
                    if let lanes = preview.lanes, !lanes.isEmpty {
                        VStack(alignment: .leading, spacing: 5) {
                            Text("Worktrees Claude made for this thread").font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(Chrome.textTertiary)
                            ForEach(lanes, id: \.laneID) { lane in
                                LaneChoice(lane: lane, remove: laneBinding($laneRemove, lane.laneID),
                                           deleteBranch: laneBinding($laneBranch, lane.laneID))
                            }
                        }
                    }
                    ConsequenceList(lines: plan.footerLines(repoPath: repo))
                } else if failure != nil, let t {
                    // Older daemon (no preview): the general description.
                    ConsequenceList(lines: DeleteThreadSheetText.lines(t, result: nil).map { ConsequenceLine(tone: .info, text: $0) })
                } else {
                    HStack { Spacer(); ProgressView().controlSize(.small); Spacer() }.frame(height: 60)
                }
                if let refusal { Notice(text: refusal, details: nil) }
            }
        } buttons: {
            Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(SecondaryButtonStyle())
            Button(discards ? plan?.discardTitle ?? "Discard Changes and Delete"
                   : DeletePreviewText.verb(kind: verbKind), role: .destructive) { delete(plan: plan) }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(busy || t == nil || (preview == nil && failure == nil))
                .accessibilityIdentifier("delete.confirm")
        }
        .onChange(of: removeWorktree) { if !removeWorktree { deleteBranch = false } }
        .task {
            title = t?.title ?? ""
            kind = t?.kind
            switch await model.store.threadDeletePreview(threadId) {
            case .success(let p):
                preview = p
                if !choicesSeeded {
                    choicesSeeded = true
                    removeWorktree = p.worktree?.defaultChecked ?? (p.worktree?.action == .remove)
                    deleteBranch = p.branch?.defaultChecked ?? (p.branch?.action == .delete)
                }
            case .failure(let f): failure = f
            }
            // QA P2: a server started a moment ago was missing from the preview. Look again shortly (the daemon re-reads
            // jobs and ports for each preview); the user's checkboxes stay as they are.
            try? await Task.sleep(for: .seconds(1.5))
            if !busy, case .success(let p) = await model.store.threadDeletePreview(threadId) { preview = p }
        }
    }

    private func laneBinding(_ set: Binding<Set<String>>, _ id: String) -> Binding<Bool> {
        Binding(get: { set.wrappedValue.contains(id) }, set: { on in
            if on { set.wrappedValue.insert(id) } else { set.wrappedValue.remove(id) }
            if !on, set.wrappedValue == laneRemove { laneBranch.remove(id) }
        })
    }

    private func delete(plan: DeleteChoicesPlan?) {
        busy = true
        refusal = nil
        let repo = model.store.thread(threadId).flatMap { model.store.project($0.projectID)?.repoPath }
        var choices = plan?.choices(removeWorktree: removeWorktree, deleteBranch: deleteBranch) ?? .defaults
        choices.removeLanes = laneRemove.sorted()
        choices.deleteLaneBranches = laneBranch.intersection(laneRemove).sorted()
        if plan?.discardsChanges(removeWorktree: removeWorktree, lanes: laneRemove) == true { choices.discardChanges = true }
        Task {
            let (r, response) = await model.store.deleteThreadWithReceipt(threadId, choices: choices)
            busy = false
            switch r {
            case .deleted:
                model.close(.thread(threadId))
                // A compact receipt: what was removed and kept, with Reveal in Finder.
                let receipt = DeletePreviewText.receiptSentence(response, title: title,
                                                                ended: kind == .terminal && preview?.worktree?.owned != true)
                model.store.info(receipt.text, revealPath: receipt.reveal)
                dismiss()
            case .needsForce(let why):
                refusal = "Nothing was deleted. \(why)"
            case .failed(let why):
                refusal = "Nothing was deleted. \(why)"
            case .unanswered(let why):
                refusal = why
            }
        }
    }
}

/// Git-ignored files in the folder Git can't restore (QA P1: a clean checkout held a unique `.env.local`): listed with a
/// warning; the folder is kept unless the user checks Remove, and then they are named as lost. Reveal in Finder to
/// move them first.
struct IgnoredFilesWarning: View {
    @Environment(AppModel.self) private var model
    var worktree: DeleteWorktreePlan
    var removing: Bool

    var body: some View {
        let files = worktree.uniqueIgnored
        let total = worktree.uniqueIgnoredCount
        VStack(alignment: .leading, spacing: 3) {
            Label(removing ? "Deletes \(total == 1 ? "a file" : "\(total) files") Git ignores and can't restore:"
                           : "Kept: \(total == 1 ? "a file" : "\(total) files") Git ignores and can't restore:",
                  systemImage: "exclamationmark.triangle.fill")
                .font(.system(size: 11.5)).foregroundStyle(Color.ccxStatusNeedsInputFg)
            ForEach(files.prefix(5), id: \.self) { f in
                Text(f).font(.system(size: 11, design: .monospaced)).foregroundStyle(Chrome.textSecondary)
                    .lineLimit(1).truncationMode(.middle).padding(.leading, 20)
            }
            if total > min(files.count, 5) {
                Text("and \(total - min(files.count, 5)) more").font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                    .padding(.leading, 20)
            }
            Button("Reveal in Finder") { model.revealInFinder(worktree.path) }.disabled(!model.canRevealInFinder)
                .buttonStyle(.link).font(.system(size: 11.5)).padding(.leading, 20)
        }
        .accessibilityIdentifier("delete.ignoredFiles")
    }
}

/// One workspace lane: "Also remove worktree <repo>/<branch>" (off by default), and its branch.
private struct LaneChoice: View {
    var lane: DeleteLanePlan
    @Binding var remove: Bool
    @Binding var deleteBranch: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Toggle(isOn: $remove) {
                Text("Also remove worktree ").font(.system(size: 12.5))
                    + Text("\((lane.repo as NSString).lastPathComponent) · \(lane.branch ?? (lane.path as NSString).lastPathComponent)").font(.system(size: 12, design: .monospaced))
            }
            .toggleStyle(.checkbox)
            if let n = lane.dirtyFiles, n > 0 {
                Label("\(n) uncommitted file\(n == 1 ? "" : "s")\(remove ? " will be discarded" : "")", systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 11.5)).foregroundStyle(Color.ccxStatusNeedsInputFg).padding(.leading, 20)
            }
            if remove, let b = lane.branch {
                Toggle(isOn: $deleteBranch) {
                    Text("and its branch \(b)").font(.system(size: 12))
                        + Text(lane.merged == false ? "  \(lane.aheadBy.map { "\($0) commits not merged" } ?? "not merged")\(lane.pushed == true ? ", pushed" : "")" : "")
                            .font(.system(size: 11)).foregroundColor(Color.ccxStatusNeedsInputFg)
                }
                .toggleStyle(.checkbox)
                .padding(.leading, 20)
            }
        }
    }
}

/// The checkboxes a thread preview offers and what each choice sends (pure; unit-tested).
struct DeleteChoicesPlan {
    var preview: ThreadDeletePreview
    /// `Thread.agent`.
    var agent: String?

    /// Only a folder ccx created can be removed (older daemons: `action == remove` means it would be).
    var worktreeChoice: Bool {
        guard let wt = preview.worktree else { return false }
        if let owned = wt.owned { return owned && wt.reason != .mainRepo && wt.reason != .shared && wt.reason != .changed }
        return wt.action == .remove || wt.reason == .dirty || wt.reason == .unmerged
    }

    var branchChoice: Bool {
        guard let b = preview.branch else { return false }
        if let owned = b.owned { return owned && b.reason != .shared }
        return b.action == .delete || b.reason == .unmerged || b.reason == .worktreeKept
    }

    var discardTitle: String {
        let wt = preview.worktree
        if (wt?.dirtyFiles ?? 0) == 0 {
            if (wt?.looseCommits ?? 0) > 0 { return "Discard Commits and Delete" }
            if (wt?.uniqueIgnoredCount ?? 0) > 0 { return "Discard Files and Delete" }
        }
        return "Discard Changes and Delete"
    }

    /// Commits only this folder knows (a detached HEAD, a submodule).
    func looseCommitsNote(_ count: Int?, removing: Bool) -> String? {
        guard let n = count, n > 0 else { return nil }
        return "\(n) commit\(n == 1 ? " is" : "s are") on no branch\(removing ? " and will be lost" : " — kept unless you check this")"
    }

    /// Removing the folder loses what Git can't restore: uncommitted changes, unique ignored files (`.env.local`),
    /// commits on no branch.
    func discardsChanges(removeWorktree: Bool, lanes: Set<String> = []) -> Bool {
        let lane = (preview.lanes ?? []).contains { lanes.contains($0.laneID) && ($0.dirtyFiles ?? 0) > 0 }
        let wt = preview.worktree
        let loses = (wt?.dirtyFiles ?? 0) > 0 || (wt?.uniqueIgnoredCount ?? 0) > 0 || (wt?.looseCommits ?? 0) > 0
        return lane || (worktreeChoice && removeWorktree && loses)
    }

    func choices(removeWorktree: Bool, deleteBranch: Bool) -> DeleteRequestChoices {
        let delete = branchChoice ? (deleteBranch && (removeWorktree || !worktreeChoice)) : nil
        // An unmerged branch is deleted only at the tip the user saw (the daemon re-checks).
        let tip = delete == true && preview.branch?.merged != true ? preview.branch?.commit : nil
        return DeleteRequestChoices(removeWorktree: worktreeChoice ? removeWorktree : nil, deleteBranch: delete,
                                    discardChanges: discardsChanges(removeWorktree: removeWorktree) ? true : nil,
                                    branchTip: tip)
    }

    /// What stops: Claude / the shell / helpers, then each child terminal (§11) and the job running in it.
    var stopLines: [ConsequenceLine] {
        let terminals = DeletePreviewText.terminalLines(preview.terminals)
        let processes = DeletePreviewText.stopLines(preview.processes, agent: CodingAgent.name(agent))
        // "Nothing is running in it right now" is wrong when its terminals still run something.
        if !terminals.isEmpty, preview.processes.isEmpty { return terminals }
        return processes + terminals
    }

    func keptFolderLine(_ wt: DeleteWorktreePlan) -> ConsequenceLine {
        if wt.reason == .notOwned, let text = wt.reasonText {
            return ConsequenceLine(tone: .keep, text: "Folder kept — not created by \(Brand.name). \(text)".replacingOccurrences(of: ". .", with: "."), revealPath: wt.path)
        }
        let why: String = switch wt.reason {
        case .mainRepo: "it's your project folder"
        case .shared: "other threads use it"
        case .changed: "it's no longer the checkout \(Brand.name) made"
        default: "not created by \(Brand.name)"
        }
        return ConsequenceLine(tone: .keep, text: "Folder kept — \(why).", revealPath: wt.reason == .mainRepo ? nil : wt.path)
    }

    func keptBranchLine(_ b: DeleteBranchPlan) -> ConsequenceLine {
        let why = b.reason == .shared ? "another thread is on it" : "existing branch, not created by \(Brand.name)"
        return ConsequenceLine(tone: .keep, text: "Branch \(b.name) kept — \(why).")
    }

    func branchNote(removeWorktree: Bool) -> String? {
        guard let b = preview.branch else { return nil }
        if worktreeChoice && !removeWorktree { return "Kept with its folder." }
        if b.merged == false {
            let n = b.aheadBy ?? 0
            return n > 0 ? "\(n) commit\(n == 1 ? "" : "s") not merged" : "Not merged into the default branch"
        }
        if b.merged == true { return "Merged" }
        return nil
    }

    func footerLines(repoPath: String?) -> [ConsequenceLine] {
        var out: [ConsequenceLine] = []
        if preview.conversationKept {
            out.append(ConsequenceLine(tone: .keep, text: "The conversation stays in \(CodingAgent.product(agent))'s history."))
        }
        if !preview.childrenMovedToTopLevel.isEmpty {
            let n = preview.childrenMovedToTopLevel.count
            out.append(ConsequenceLine(tone: .info, text: "\(n) fork\(n == 1 ? "" : "s") under it move\(n == 1 ? "s" : "") to the top level."))
        }
        out.append(ConsequenceLine(tone: .keep, text: "Your main folder\(repoPath.map { " \(Format.shortPath($0))" } ?? "") is not touched."))
        return out
    }
}

/// Remove Project: what closes, what is removed, what stays (never the project folder), then a receipt of kept folders.
struct DeleteProjectSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var projectId: String
    @State private var preview: ProjectDeletePreview?
    @State private var failure: DeleteFailure?
    @State private var receipt: [ConsequenceLine]?
    @State private var busy = false
    @State private var name = ""
    /// A removal was tried and failed: the button retries.
    @State private var attempted = false

    var body: some View {
        let p = model.store.project(projectId)
        let job = model.store.projectJobs[projectId]
        Group {
            if let receipt {
                DeleteSheetFrame(symbol: "checkmark.circle", tint: .ccxStatusDoneDot, title: "Removed “\(name)” from \(Brand.name)") {
                    ConsequenceList(lines: receipt)
                } buttons: {
                    Button("Done") { dismiss() }.keyboardShortcut(.defaultAction).buttonStyle(PrimaryButtonStyle())
                }
            } else {
                DeleteSheetFrame(symbol: "folder.badge.minus", tint: .ccxActionDestructiveText,
                                 title: "Remove the project “\(p?.name ?? name)”?") {
                    VStack(alignment: .leading, spacing: 10) {
                        if let job {
                            // A large project: the daemon removes it as a job (202); its receipt follows.
                            JobProgressView(job: job)
                        } else if let preview {
                            ConsequenceList(lines: DeletePreviewText.projectLines(preview, agent: { model.store.thread($0)?.agent }))
                            if attempted, let failure { Notice(text: failure.sentence, details: failure.details) }
                        } else if let failure {
                            Text("\(Brand.name) forgets this project and closes its threads. The folder \(p.map { Format.shortPath($0.repoPath) } ?? "") is not touched.")
                                .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                            Notice(text: failure.sentence, details: failure.details)
                        } else {
                            HStack { Spacer(); ProgressView().controlSize(.small); Spacer() }.frame(height: 60)
                        }
                    }
                } buttons: {
                    // While the daemon's job runs, closing the sheet leaves it running (its receipt is kept a day).
                    Button(job != nil ? "Close" : "Cancel") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(SecondaryButtonStyle())
                    Button(attempted ? "Retry" : "Remove Project", role: .destructive) { remove() }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(busy || job != nil || p == nil || (preview == nil && failure == nil))
                        .accessibilityIdentifier("delete.confirm")
                }
            }
        }
        .task {
            name = p?.name ?? ""
            switch await model.store.projectDeletePreview(projectId) {
            case .success(let pr): preview = pr
            case .failure(let f): failure = f
            }
            try? await Task.sleep(for: .seconds(1.5))
            if !busy, receipt == nil, case .success(let pr) = await model.store.projectDeletePreview(projectId) { preview = pr }
        }
    }

    private func remove() {
        busy = true
        let threadIds = model.store.state.threads(inProject: projectId).map(\.id)
        let force = !threadIds.isEmpty || preview?.requiresForce == true
        Task {
            let r = await model.store.deleteProject(projectId, force: force)
            busy = false
            switch r {
            case .success(let response):
                for id in threadIds { model.close(.thread(id)) }
                let kept = response?.keptPaths ?? []
                if kept.isEmpty {
                    model.store.info("Removed “\(name)” from \(Brand.name). Its folder is untouched.")
                    dismiss()
                } else {
                    receipt = kept.map { ConsequenceLine(tone: .keep, text: "Kept \(Format.shortPath($0)) (it has work in it).", revealPath: $0) }
                        + [ConsequenceLine(tone: .keep, text: "Your project folder \(Format.shortPath(response?.repoPath ?? "")) was not touched.")]
                }
            case .failure(let f):
                failure = f
                attempted = true
                // Show what is left now (part of it may already be gone).
                if case .success(let pr) = await model.store.projectDeletePreview(projectId) { preview = pr }
            }
        }
    }
}

/// Progress of a daemon job (a large project removal): "Removing threads: 12 of 195 · fix cart".
struct JobProgressView: View {
    var job: Job

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let f = job.fraction {
                ProgressView(value: f).progressViewStyle(.linear)
            } else {
                ProgressView().progressViewStyle(.linear)
            }
            Text(job.progressText).font(.system(size: 12)).foregroundStyle(Chrome.textSecondary)
                .lineLimit(1).truncationMode(.middle)
            Text("You can close this window: the removal continues on your Mac and its result stays available for a day.")
                .font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityIdentifier("delete.jobProgress")
    }
}
