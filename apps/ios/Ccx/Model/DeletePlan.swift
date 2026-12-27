import Foundation

/// What a delete confirmation says, built from the daemon's preview (QA Q4: say exactly what happens, never "removes
/// the worktree" for the main checkout). Pure, so the wording is unit tested.
struct DeletePlan: Equatable {
    enum Tone: Equatable { case stops, removes, keeps }

    struct Line: Equatable, Identifiable {
        var tone: Tone
        var text: String
        /// A path or branch shown in monospace under the text.
        var detail: String?
        var id: String { "\(tone)|\(text)|\(detail ?? "")" }
    }

    var title: String
    /// The destructive button ("End Shell", "Delete Thread", "Remove Project").
    var actionTitle: String
    var lines: [Line]
    /// Always shown last: the project folder is never touched.
    var reassurance: String
    /// Without force the daemon refuses; `blocked` says what force would discard.
    var requiresForce: Bool
    var blocked: String?
    /// One line for the compact confirmation ("Ends the shell; removes the folder; keeps branch fix-x (unmerged)").
    var summary: String = ""
    /// The worktree has uncommitted changes: ask "Keep worktree" (default) / "Discard changes and delete".
    var isDirty = false

    var stops: [Line] { lines.filter { $0.tone == .stops } }
    var removes: [Line] { lines.filter { $0.tone == .removes } }
    var keeps: [Line] { lines.filter { $0.tone == .keeps } }

    /// `agent`: `Thread.agent`. `titles`: thread id → title, for forks that move to the top level.
    static func thread(_ p: ThreadDeletePreview, repoPath: String?, titles: [String: String] = [:], agent: String? = nil) -> DeletePlan {
        let isShell = p.kind == .terminal && !p.processes.contains { $0.what == .claude } && !p.conversationKept
        var lines: [Line] = []

        for proc in p.processes {
            switch proc.what {
            case .claude:
                lines.append(Line(tone: .stops, text: "Quits \(CodingAgent.name(agent)). A reply in progress is interrupted."))
            case .shell:
                lines.append(Line(tone: .stops, text: "Ends the shell.", detail: proc.command))
            case .program:
                lines.append(Line(tone: .stops, text: "Stops a running program.", detail: proc.command))
            }
        }
        if p.processes.isEmpty && p.closesTab {
            lines.append(Line(tone: .stops, text: "Closes its tab. Nothing is running in it."))
        }

        if let w = p.worktree {
            let path = Format.shortPath(w.path)
            switch w.action {
            case .remove:
                lines.append(Line(tone: .removes, text: "Removes its worktree folder.", detail: path))
            case .keep:
                lines.append(Line(tone: .keeps, text: keepFolderText(w), detail: path))
            }
        }
        if let b = p.branch {
            switch b.action {
            case .delete:
                lines.append(Line(tone: .removes, text: "Deletes its branch.", detail: b.name))
            case .keep:
                lines.append(Line(tone: .keeps, text: keepBranchText(b), detail: b.name))
            }
        }
        if p.conversationKept {
            lines.append(Line(tone: .keeps, text: "The conversation stays in \(CodingAgent.product(agent))'s history"
                + (CodingAgent.resumeCommand(agent).map { "; \($0) can open it." } ?? ".")))
        }
        if !p.childrenMovedToTopLevel.isEmpty {
            let names = p.childrenMovedToTopLevel.map { titles[$0] ?? "a fork" }
            let list = names.count == 1 ? "“\(names[0])”" : "\(names.count) forks"
            lines.append(Line(tone: .keeps, text: "\(list) nested under it \(names.count == 1 ? "stays" : "stay"), moved to the top level."))
        }
        if let owner = p.newWorktreeOwner {
            lines.append(Line(tone: .keeps, text: "The fork “\(titles[owner] ?? "sharing it")” keeps the worktree."))
        }

        let name = p.title
        let dirty = p.worktree?.reason == .dirty || (p.worktree?.dirtyFiles ?? 0) > 0
            || (p.requiresForce && (p.blocked?.lowercased().contains("uncommitted") ?? false))
        return DeletePlan(
            title: isShell ? "End shell “\(name)”?" : "Delete “\(name)”?",
            actionTitle: dirty ? "Discard Changes and Delete"
                : p.requiresForce ? (isShell ? "End Shell and Discard" : "Delete and Discard")
                : (isShell ? "End Shell" : "Delete Thread"),
            lines: lines,
            reassurance: reassurance(repoPath),
            requiresForce: p.requiresForce,
            blocked: p.blocked.map { HumanError.sentence(HumanError.stripIds($0)) },
            summary: summary(p, agent: agent),
            isDirty: dirty)
    }

    /// What stops: "quits Claude", "ends the shell", "stops npm run dev", or "closes the tab".
    static func stopParts(_ p: ThreadDeletePreview, agent: String? = nil) -> [String] {
        var parts: [String] = []
        if p.processes.contains(where: { $0.what == .claude }) { parts.append("quits \(CodingAgent.name(agent))") }
        if p.processes.contains(where: { $0.what == .shell }) { parts.append("ends the shell") }
        let programs = p.processes.filter { $0.what == .program }
        if let first = programs.first { parts.append(programs.count == 1 ? "stops \(first.command)" : "stops \(programs.count) programs") }
        if parts.isEmpty && p.closesTab { parts.append("closes the tab") }
        return parts
    }

    /// The one-line summary with the preview's defaults.
    static func summary(_ p: ThreadDeletePreview, agent: String? = nil) -> String {
        let c = DeleteChoices.from(p)
        return c.summary(stops: stopParts(p, agent: agent), removeFolder: c.folder?.defaultOn ?? false, deleteBranch: c.branch?.defaultOn ?? false)
    }

    /// `agent`: `Thread.agent` by thread id.
    static func project(_ p: ProjectDeletePreview, agent: (String) -> String? = { _ in nil }) -> DeletePlan {
        var lines: [Line] = []
        let n = p.threads.count
        let running = p.threads.filter { !$0.processes.isEmpty }.count
        if n > 0 {
            lines.append(Line(tone: .stops, text: "Deletes its \(n) thread\(n == 1 ? "" : "s")"
                + (running > 0 ? "; \(running) still running \(running == 1 ? "is" : "are") stopped." : ".")))
        }
        if !p.lanes.isEmpty {
            lines.append(Line(tone: .stops, text: "Closes \(p.lanes.count) lane shell\(p.lanes.count == 1 ? "" : "s"); their worktrees stay."))
        }
        for path in p.removedPaths {
            lines.append(Line(tone: .removes, text: "Removes a worktree folder.", detail: Format.shortPath(path)))
        }
        for branch in p.deletedBranches {
            lines.append(Line(tone: .removes, text: "Deletes a branch.", detail: branch))
        }
        for path in p.keptPaths {
            let why = p.threads.first { $0.worktree?.path == path }?.worktree.map(keepFolderText) ?? "Kept on disk."
            lines.append(Line(tone: .keeps, text: why, detail: Format.shortPath(path)))
        }
        let kept = p.threads.filter(\.conversationKept)
        if !kept.isEmpty {
            let whose = Set(kept.map { CodingAgent.product(agent($0.threadID)) }).sorted().joined(separator: " and ")
            lines.append(Line(tone: .keeps, text: "Conversations stay in \(whose)'s history."))
        }
        return DeletePlan(title: "Remove “\(p.name)” from \(Brand.name)?", actionTitle: "Remove Project", lines: lines,
                          reassurance: reassurance(p.repoPath), requiresForce: false, blocked: nil)
    }

    private static func reassurance(_ repoPath: String?) -> String {
        guard let repoPath, !repoPath.isEmpty else { return "Your project folder and its files are not touched." }
        return "Your project folder \(Format.shortPath(repoPath)) and its files are not touched."
    }

    static func keepFolderText(_ w: DeleteWorktreePlan) -> String {
        switch w.reason {
        case .mainRepo?: "Keeps the project folder: it's your main checkout, not a \(Brand.name) worktree."
        case .notOwned?: "Keeps the folder: \(Brand.name) didn't create it."
        case .shared?:
            "Keeps the worktree: \(w.sharedWith.map { "\($0.count) other thread\($0.count == 1 ? "" : "s")" } ?? "another thread") still use\((w.sharedWith?.count ?? 1) == 1 ? "s" : "") it."
        case .changed?: "Keeps the folder: it's no longer the checkout \(Brand.name) made."
        case .dirty?: "Keeps the worktree: it has uncommitted changes."
        case .unmerged?: (w.looseCommits ?? 0) > 0 ? "Keeps the worktree: it has commits on no branch."
            : "Keeps the worktree: its branch isn't merged."
        case .kept?: "Keeps the worktree folder."
        case .ignoredFiles?:
            "Keeps the worktree: it has ignored files Git can't restore (\(w.ignoredSummary ?? "local files"))."
        case nil: "Keeps the folder."
        }
    }

    static func keepBranchText(_ b: DeleteBranchPlan) -> String {
        switch b.reason {
        case .notOwned?: "Keeps the branch: \(Brand.name) didn't create it."
        case .shared?: "Keeps the branch: another worktree uses it."
        case .unmerged?: "Keeps the branch: it isn't merged."
        case .worktreeKept?: "Keeps the branch with its worktree."
        case .kept?: "Keeps the branch."
        case nil: "Keeps the branch."
        }
    }
}

/// After a delete: what stayed on disk (QA Q4 receipt; the phone cannot reveal in Finder, it shows and copies paths).
struct DeleteReceipt: Equatable, Sendable {
    var title: String
    var keptPaths: [String]
    var removedPaths: [String]
    var deletedBranches: [String]

    static func thread(_ r: DeleteThreadResponse, title: String) -> DeleteReceipt {
        var kept: [String] = []
        if let w = r.worktree, w.action == .keep, w.reason != .mainRepo { kept.append(w.path) }
        if let k = r.keptWorktree, !kept.contains(k) { kept.append(k) }
        var removed: [String] = []
        if r.worktreeRemoved, let w = r.worktree { removed.append(w.path) }
        return DeleteReceipt(title: title, keptPaths: kept, removedPaths: removed,
                             deletedBranches: r.branchDeleted ? [r.branch?.name].compactMap { $0 } : [])
    }

    static func project(_ r: DeleteProjectResponse, name: String) -> DeleteReceipt {
        DeleteReceipt(title: name, keptPaths: r.keptPaths, removedPaths: [], deletedBranches: [])
    }
}

/// The two switches of the delete sheet, or a note where ccx doesn't own the thing (QA Q4, final design): "Remove
/// worktree folder" (on when clean; off with "N uncommitted files" when dirty) and "Delete branch <name>" (on when
/// merged; off with "N commits not merged"). Sent as `DeleteThreadRequest {removeWorktree, deleteBranch,
/// discardChanges}`.
struct DeleteChoices: Equatable {
    struct Switch: Equatable {
        var title: String
        /// Default from the preview (`defaultChecked`).
        var defaultOn: Bool
        /// Shown under the title ("3 uncommitted files", "2 commits not merged", the path).
        var note: String?
    }

    /// nil: no folder of its own, or not ccx's to remove (`folderNote` says why).
    var folder: Switch?
    var folderNote: String?
    var branch: Switch?
    var branchNote: String?
    /// The folder has uncommitted changes: removing it discards them.
    var dirty: Bool
    var isShell: Bool
    var branchName: String? = nil
    var aheadBy: Int? = nil
    var dirtyFiles: Int? = nil
    /// The branch tip the preview showed (`DeleteBranchPlan.commit`): sent back to delete an unmerged branch, so the
    /// daemon refuses when the branch moved since the user looked.
    var branchTip: String? = nil
    /// Git-ignored files Git cannot restore (`.env.local`): the folder is kept by default; removing it discards them.
    var ignoredFiles: [String] = []
    var ignoredSummary: String? = nil
    /// Commits only this folder knows (a detached HEAD, a submodule).
    var looseCommits = 0

    /// Removing the folder loses something Git cannot bring back (uncommitted changes, unique ignored files,
    /// commits on no branch).
    var discardsSomething: Bool { dirty || looseCommits > 0 || !ignoredFiles.isEmpty || ignoredSummary != nil }

    /// "Quits Claude; removes the folder; keeps branch fix-x (3 unmerged commits)" for the switches as set.
    func summary(stops: [String], removeFolder: Bool, deleteBranch: Bool) -> String {
        var parts = stops
        if folder != nil {
            if removeFolder {
                parts.append(dirty ? "removes the folder and discards \(dirtyFiles.map { "\($0) uncommitted file\($0 == 1 ? "" : "s")" } ?? "its uncommitted changes")"
                                   : "removes the folder")
            } else {
                parts.append(dirty ? "keeps the folder with its uncommitted changes" : "keeps the folder")
            }
        }
        if branch != nil, let name = branchName {
            if deleteBranch && branchEnabled(removeFolder: removeFolder) {
                parts.append("deletes branch \(name)")
            } else if let n = aheadBy, n > 0 {
                parts.append("keeps branch \(name) (\(n) unmerged commit\(n == 1 ? "" : "s"))")
            } else {
                parts.append("keeps branch \(name)")
            }
        }
        guard !parts.isEmpty else { return "Removes it from \(Brand.name)." }
        return HumanError.sentence(parts.joined(separator: "; "))
    }

    static func from(_ p: ThreadDeletePreview) -> DeleteChoices {
        let isShell = p.kind == .terminal && !p.conversationKept && !p.processes.contains { $0.what == .claude }
        var folder: Switch?
        var folderNote: String?
        var dirty = false
        if let w = p.worktree {
            let owned = w.owned ?? !(w.reason == .mainRepo || w.reason == .notOwned || w.reason == .changed)
            if !owned || w.reason == .mainRepo || w.reason == .notOwned || w.reason == .changed || w.reason == .shared {
                folderNote = w.reasonText.map { HumanError.sentence(HumanError.stripIds($0)) } ?? DeletePlan.keepFolderText(w)
            } else {
                dirty = (w.dirtyFiles ?? 0) > 0 || w.reason == .dirty
                let ignored = w.ignoredSummary
                let loose = w.looseCommits ?? 0
                let note: String = if dirty {
                    (w.dirtyFiles.map { "\($0) uncommitted file\($0 == 1 ? "" : "s")" } ?? "Uncommitted changes")
                        + (loose > 0 ? " and \(loose) commit\(loose == 1 ? "" : "s") on no branch" : "")
                        + (ignored.map { " and \($0) (ignored by Git)" } ?? "") + ": removing discards them"
                } else if loose > 0 {
                    "\(loose) commit\(loose == 1 ? "" : "s") on no branch: removing loses \(loose == 1 ? "it" : "them")"
                } else if let ignored {
                    "\(ignored): ignored by Git, can't be restored. Removing deletes \(w.uniqueIgnoredCount == 1 ? "it" : "them")"
                } else {
                    Format.shortPath(w.path)
                }
                folder = Switch(title: "Remove worktree folder",
                                defaultOn: w.defaultChecked ?? (w.action == .remove && !dirty && loose == 0 && ignored == nil), note: note)
            }
        }
        var branch: Switch?
        var branchNote: String?
        if let b = p.branch {
            let owned = b.owned ?? (b.reason != .notOwned && b.reason != .shared)
            if !owned || b.reason == .notOwned || b.reason == .shared {
                branchNote = b.reasonText.map { HumanError.sentence(HumanError.stripIds($0)) }
                    ?? (b.reason == .shared ? "Keeps branch \(b.name): another thread uses it."
                                            : "Keeps branch \(b.name): \(Brand.name) didn't create it.")
            } else {
                let merged = b.merged ?? (b.action == .delete)
                let note: String? = if merged {
                    "Merged"
                } else if let n = b.aheadBy, n > 0 {
                    "\(n) commit\(n == 1 ? "" : "s") not merged"
                } else {
                    "Not merged"
                }
                branch = Switch(title: "Delete branch \(b.name)", defaultOn: b.defaultChecked ?? (b.action == .delete), note: note)
            }
        }
        return DeleteChoices(folder: folder, folderNote: folderNote, branch: branch, branchNote: branchNote,
                             dirty: dirty, isShell: isShell, branchName: p.branch?.name, aheadBy: p.branch?.aheadBy,
                             dirtyFiles: p.worktree?.dirtyFiles, branchTip: p.branch?.commit,
                             ignoredFiles: folder != nil ? p.worktree?.uniqueIgnored ?? [] : [],
                             ignoredSummary: folder != nil ? p.worktree?.ignoredSummary : nil,
                             looseCommits: folder != nil ? p.worktree?.looseCommits ?? 0 : 0)
    }

    /// The request for the switches as set. A branch can't be deleted while its worktree stays (git refuses).
    func request(removeFolder: Bool, deleteBranch: Bool) -> DeleteThreadRequest {
        let remove = folder != nil && removeFolder
        let delete = branch != nil && deleteBranch && branchEnabled(removeFolder: removeFolder)
        return DeleteThreadRequest.make(deleteBranch: delete, discardChanges: remove && discardsSomething, removeWorktree: remove,
                                        branchTip: delete ? branchTip : nil)
    }

    /// Whether the branch switch can be on (only with the folder removed, when there is a folder switch).
    func branchEnabled(removeFolder: Bool) -> Bool { folder == nil || removeFolder }

    /// The destructive button for the switches as set.
    func actionTitle(removeFolder: Bool) -> String {
        if folder != nil && removeFolder && dirty { return "Discard Changes and Delete" }
        if folder != nil && removeFolder && looseCommits > 0 { return "Discard Commits and Delete" }
        if folder != nil && removeFolder && discardsSomething { return "Discard Files and Delete" }
        return isShell ? "End Shell" : "Delete Thread"
    }
}
