import Foundation
import Testing
import UIKit
@testable import Ccx

private typealias I = MockFixture.IDs

@Suite("+ choice")
struct NewThreadChoiceTests {
    @Test func claudeComesFirstAndWorkspacesHaveNoWorktree() {
        #expect(NewThreadChoice.available(isWorkspace: false) == [.claude, .terminal, .worktree])
        #expect(NewThreadChoice.available(isWorkspace: true) == [.claude, .terminal])
        #expect(NewThreadChoice.available(isWorkspace: false).first?.title == "New Claude Thread")
    }

    @Test func immediateChoicesMapToRequests() {
        #expect(NewThreadChoice.claude.immediate?.kind == .task)
        #expect(NewThreadChoice.claude.immediate?.worktree == false)
        #expect(NewThreadChoice.terminal.immediate?.kind == .terminal)
        #expect(NewThreadChoice.worktree.immediate == nil) // asks for a branch first
    }

    @Test func worktreeRequestsCarryTheBranch() {
        let existing = CreateThreadRequest.make(projectId: "prj", kind: .task, worktree: true, branch: .existing("origin/fix/x"))
        #expect(existing.branch == "origin/fix/x")
        #expect(existing.useExistingBranch == true)
        #expect(existing.baseRef == nil)
        #expect(existing.worktree == true)
        let new = CreateThreadRequest.make(projectId: "prj", kind: .terminal, worktree: true,
                                           branch: .new(name: " feat/y ", baseRef: "develop", fetch: true))
        #expect(new.branch == "feat/y")
        #expect(new.baseRef == "develop")
        #expect(new.fetch == true)
        #expect(new.useExistingBranch == nil)
        #expect(new.kind == .terminal)
        let plain = CreateThreadRequest.make(projectId: "prj", kind: .task, worktree: false, branch: nil)
        #expect(plain.worktree == nil && plain.branch == nil)
    }

    @Test func branchListOrdersLocalFirstAndFindsNames() {
        let list = ListBranchesResponse(branches: [
            BranchInfo(name: "origin/feat/z", isRemote: true, lastCommitAt: 900),
            BranchInfo(name: "old", lastCommitAt: 100),
            BranchInfo(name: "main", checkedOutAt: "/repo", lastCommitAt: 500),
            BranchInfo(name: "develop", lastCommitAt: 800),
        ], currentHead: "main", defaultBranch: nil, projectID: "prj", suggested: nil, truncated: false)
        #expect(list.ordered().map(\.name) == ["develop", "main", "old", "origin/feat/z"])
        #expect(list.ordered(matching: "FEAT").map(\.name) == ["origin/feat/z"])
        #expect(list.contains("feat/z"))
        #expect(!list.contains("feat/new"))
        #expect(list.suggestedBase == "main")
        #expect(list.baseChips == ["main", "develop"])
        #expect(list.branches.first { $0.name == "main" }?.isUnavailable == true)
        #expect(BranchNames.problem("feat/new", existing: ["main"]) == nil)
        #expect(BranchNames.problem("main", existing: ["main"]) != nil)
        #expect(BranchNames.problem("has space", existing: []) != nil)
        #expect(BranchNames.problem("-x", existing: []) != nil)
    }
}

@Suite("Delete preview mapping")
struct DeletePlanTests {
    private func preview(kind: ThreadKind = .task, processes: [DeleteProcess] = [], worktree: DeleteWorktreePlan?,
                         branch: DeleteBranchPlan?, conversation: Bool = true, children: [String] = []) -> ThreadDeletePreview {
        ThreadDeletePreview.make(blocked: nil, branch: branch, childrenMovedToTopLevel: children, closesTab: true,
                            conversationKept: conversation, kind: kind, mainRepoTouched: false, newWorktreeOwner: nil,
                            processes: processes, requiresForce: false, threadID: "thr_1", title: "fix cart", worktree: worktree)
    }

    private func folder(_ action: DeleteWorktreePlanAction, _ reason: DeleteWorktreePlanReason?, owned: Bool = true,
                        dirty: Int? = nil, def: Bool? = nil) -> DeleteWorktreePlan {
        DeleteWorktreePlan.make(action: action, defaultChecked: def, dirtyFiles: dirty, owned: owned,
                           path: "/Users/me/.ccx/worktrees/shop/fix-cart", reason: reason, reasonText: nil, sharedWith: nil)
    }

    private func branch(_ action: DeleteBranchPlan.Action, _ reason: DeleteBranchPlanReason?, owned: Bool = true,
                        merged: Bool? = nil, ahead: Int? = nil, def: Bool? = nil) -> DeleteBranchPlan {
        DeleteBranchPlan.make(action: action, aheadBy: ahead, defaultChecked: def, merged: merged, name: "fix-cart", owned: owned,
                         reason: reason, reasonText: nil)
    }

    /// The QA bug: a plain shell on main said it would quit Claude and remove the main checkout.
    @Test func plainShellOnMainNeverMentionsClaudeOrRemovingTheMainCheckout() {
        let p = preview(kind: .terminal, processes: [DeleteProcess(command: "-zsh", pid: 1, what: .shell)],
                        worktree: DeleteWorktreePlan.make(action: .keep, defaultChecked: false, dirtyFiles: nil, owned: false,
                                                     path: "/Users/me/src/shop", reason: .mainRepo, reasonText: nil, sharedWith: nil),
                        branch: DeleteBranchPlan.make(action: .keep, aheadBy: nil, defaultChecked: false, merged: nil, name: "main",
                                                 owned: false, reason: .notOwned, reasonText: nil),
                        conversation: false)
        let plan = DeletePlan.thread(p, repoPath: "/Users/me/src/shop")
        let c = DeleteChoices.from(p)
        #expect(plan.title == "End shell “fix cart”?")
        #expect(c.actionTitle(removeFolder: false) == "End Shell")
        #expect(c.folder == nil && c.branch == nil) // not ccx's: notes, no switches
        #expect(c.folderNote?.contains("main checkout") == true)
        #expect(c.branchNote?.contains("didn't create") == true)
        #expect(!plan.lines.contains { $0.text.contains("Claude") })
        #expect(!plan.removes.contains { $0.detail == "~/src/shop" })
        #expect(DeletePlan.summary(p) == "Ends the shell.")
        #expect(plan.reassurance.contains("not touched"))
        #expect(c.request(removeFolder: true, deleteBranch: true)
                == DeleteThreadRequest.make(deleteBranch: false, discardChanges: false, removeWorktree: false))
    }

    @Test func commitsOnNoBranchKeepTheFolderUnlessDiscarded() {
        let p = preview(worktree: DeleteWorktreePlan.make(action: .keep, defaultChecked: false, dirtyFiles: 0, owned: true, path: "/w",
                                                          reason: .unmerged, reasonText: nil, sharedWith: nil, looseCommits: 2),
                        branch: nil)
        let c = DeleteChoices.from(p)
        #expect(c.folder?.defaultOn == false)
        #expect(c.folder?.note == "2 commits on no branch: removing loses them")
        #expect(c.actionTitle(removeFolder: true) == "Discard Commits and Delete")
        #expect(c.request(removeFolder: true, deleteBranch: false)
                == DeleteThreadRequest.make(deleteBranch: false, discardChanges: true, removeWorktree: true))
        #expect(c.request(removeFolder: false, deleteBranch: false).discardChanges == false)
    }

    @Test func cleanMergedWorktreeDefaultsToRemovingBoth() {
        let p = preview(processes: [DeleteProcess(command: "claude", pid: 2, what: .claude)],
                        worktree: folder(.remove, nil, def: true), branch: branch(.delete, nil, merged: true, ahead: 0, def: true))
        let c = DeleteChoices.from(p)
        #expect(c.folder?.defaultOn == true)
        #expect(c.branch?.defaultOn == true)
        #expect(c.branch?.note == "Merged")
        #expect(c.actionTitle(removeFolder: true) == "Delete Thread")
        #expect(c.summary(stops: DeletePlan.stopParts(p), removeFolder: true, deleteBranch: true)
                == "Quits Claude; removes the folder; deletes branch fix-cart.")
        #expect(c.request(removeFolder: true, deleteBranch: true)
                == DeleteThreadRequest.make(deleteBranch: true, discardChanges: false, removeWorktree: true))
    }

    @Test func unmergedBranchIsKeptByDefaultWithItsCommitCount() {
        let p = preview(worktree: folder(.remove, nil, def: true), branch: branch(.keep, .unmerged, merged: false, ahead: 3, def: false))
        let c = DeleteChoices.from(p)
        #expect(c.branch?.defaultOn == false)
        #expect(c.branch?.note == "3 commits not merged")
        #expect(c.summary(stops: [], removeFolder: true, deleteBranch: false)
                == "Removes the folder; keeps branch fix-cart (3 unmerged commits).")
        // Turning it on is allowed: the commits are dropped from that name on purpose.
        #expect(c.request(removeFolder: true, deleteBranch: true).deleteBranch == true)
    }

    @Test func dirtyWorktreeIsKeptByDefaultAndDiscardIsExplicit() {
        let p = preview(worktree: folder(.keep, .dirty, dirty: 4, def: false), branch: branch(.keep, .worktreeKept, merged: false, ahead: 1, def: false))
        let c = DeleteChoices.from(p)
        #expect(c.dirty)
        #expect(c.folder?.defaultOn == false)
        #expect(c.folder?.note?.hasPrefix("4 uncommitted files") == true)
        #expect(c.actionTitle(removeFolder: false) == "Delete Thread")
        #expect(c.actionTitle(removeFolder: true) == "Discard Changes and Delete")
        // The branch can't go while its worktree stays.
        #expect(!c.branchEnabled(removeFolder: false))
        #expect(c.request(removeFolder: false, deleteBranch: true)
                == DeleteThreadRequest.make(deleteBranch: false, discardChanges: false, removeWorktree: false))
        #expect(c.request(removeFolder: true, deleteBranch: false)
                == DeleteThreadRequest.make(deleteBranch: false, discardChanges: true, removeWorktree: true))
        #expect(c.summary(stops: [], removeFolder: true, deleteBranch: false)
                == "Removes the folder and discards 4 uncommitted files; keeps branch fix-cart (1 unmerged commit).")
    }

    @Test func forksAndConversationAreNamedAsKept() {
        let p = preview(worktree: nil, branch: nil, children: ["thr_child"])
        let plan = DeletePlan.thread(p, repoPath: nil, titles: ["thr_child": "try Redis"])
        #expect(plan.keeps.contains { $0.text.contains("“try Redis” nested under it stays") })
        #expect(plan.keeps.contains { $0.text.hasPrefix("The conversation stays") })
        #expect(DeletePlan.summary(p) == "Closes the tab.")
    }

    @Test func projectPreviewListsKeptPathsAndNeverTheProjectFolder() {
        let kept = preview(worktree: folder(.keep, .dirty, dirty: 2), branch: nil)
        let project = ProjectDeletePreview(deletedBranches: ["feat/x"], keptPaths: ["/Users/me/.ccx/worktrees/shop/fix-cart"],
                                           lanes: [], mainRepoTouched: false, name: "shop", projectID: "prj",
                                           removedPaths: ["/Users/me/.ccx/worktrees/shop/x"], repoPath: "/Users/me/src/shop",
                                           requiresForce: true, threads: [kept, kept])
        let plan = DeletePlan.project(project)
        #expect(plan.title == "Remove “shop” from \(Brand.name)?")
        #expect(plan.removes.count == 2)
        #expect(plan.keeps.contains { $0.text.contains("uncommitted") })
        #expect(plan.reassurance == "Your project folder ~/src/shop and its files are not touched.")
    }

    @Test func receiptsListWhatStayed() {
        let response = DeleteThreadResponse.make(branch: branch(.keep, .unmerged), branchDeleted: false, keptWorktree: nil, stopped: [],
                                            threadID: "thr_1", windowKilled: true, worktree: folder(.remove, nil),
                                            worktreeRemoved: true)
        let r = DeleteReceipt.thread(response, title: "fix cart")
        #expect(r.keptPaths.isEmpty)
        #expect(r.removedPaths == ["/Users/me/.ccx/worktrees/shop/fix-cart"])
        let kept = DeleteThreadResponse.make(branch: nil, branchDeleted: false, keptWorktree: "/k", stopped: nil, threadID: "t",
                                        windowKilled: true, worktree: folder(.keep, .dirty), worktreeRemoved: false)
        #expect(DeleteReceipt.thread(kept, title: "x").keptPaths == ["/Users/me/.ccx/worktrees/shop/fix-cart", "/k"])
    }
}

@MainActor
@Suite("Viewer terminal sizing")
struct TerminalSizingTests {
    @Test func contentSizeGivesSwiftTermExactlyTheGrid() {
        let cell = CGSize(width: 7.22, height: 14)
        let size = TerminalSizing.contentSize(.init(cols: 119, rows: 35), cell: cell)
        #expect(Int(size.width / cell.width) == 119)
        #expect(Int(size.height / cell.height) == 35)
        for font in [UIFont.monospacedSystemFont(ofSize: 10, weight: .regular), UIFont.monospacedSystemFont(ofSize: 13, weight: .regular)] {
            let c = TerminalSizing.cellSize(font: font)
            let s = TerminalSizing.contentSize(.init(cols: 211, rows: 61), cell: c)
            #expect(Int(s.width / c.width) == 211)
            #expect(Int(s.height / c.height) == 61)
        }
    }

    @Test func aWideMacWindowFitsThePhoneWidthAndZoomsIn() {
        let content = CGSize(width: 860, height: 500)
        let z = TerminalSizing.zoom(content: content, viewport: CGSize(width: 402, height: 700))
        #expect(abs(z.initial - 402.0 / 860.0) < 0.001) // fit width
        #expect(z.minimum <= z.initial)
        #expect(z.maximum >= 2.5) // pinch up to readable
    }

    @Test func aNarrowWindowIsNotBlownUpPastLimit() {
        let z = TerminalSizing.zoom(content: CGSize(width: 200, height: 100), viewport: CGSize(width: 402, height: 700))
        #expect(z.initial == 1.6)
        #expect(z.minimum == 1)
    }

    @Test func tallWindowsCanZoomOutToShowEverything() {
        let z = TerminalSizing.zoom(content: CGSize(width: 800, height: 2000), viewport: CGSize(width: 400, height: 700))
        #expect(abs(z.minimum - 0.35) < 0.001)
        #expect(abs(z.initial - 0.5) < 0.001)
    }

    @Test func phoneGridAndRenderScale() {
        #expect(TerminalSizing.grid(fitting: CGSize(width: 402, height: 600), cell: CGSize(width: 6, height: 12))
                == .init(cols: 67, rows: 50))
        #expect(TerminalSizing.contentScale(zoom: 0.4, screenScale: 3) == 3)
        #expect(TerminalSizing.contentScale(zoom: 4, screenScale: 3) == 4.5) // capped
    }

    @Test func sizeLabelSaysWhoControls() {
        let mac = TerminalClient(clientID: "pty-mac", cols: 119, deviceID: nil, remote: false, role: .primary, rows: 35)
        let phone = TerminalClient(clientID: "pty-me", cols: 52, deviceID: "dev_1", remote: true, role: .primary, rows: 30)
        #expect(TerminalSizing.label(controller: mac, myClientId: "pty-me", myRole: .viewer) == "Mac size · 119×35")
        #expect(TerminalSizing.label(controller: phone, myClientId: "pty-me", myRole: .primary) == "This iPhone's size · 52×30")
        #expect(TerminalSizing.label(controller: phone, myClientId: "pty-x", myRole: .viewer) == "Another device's size · 52×30")
        #expect(TerminalSizing.label(controller: nil, myClientId: nil, myRole: .viewer) == "No one sets the size")
    }

    @Test func ptyFramesCarryRoleAndClientId() throws {
        let ready = try #require(PtyConnection.decodeServerMessage(#"{"type":"ready","clientId":"pty-1","role":"viewer"}"#))
        #expect(ready.role == .viewer)
        #expect(ready.clientID == "pty-1")
        let role = try #require(PtyConnection.decodeServerMessage(#"{"type":"role","role":"primary","clientId":"pty-1","threadId":"t"}"#))
        #expect(role.type == .role && role.role == .primary)
    }
}

@Suite("Thread states and errors")
struct ThreadStateTests {
    private func thread(_ id: String) -> CcxThread {
        MockFixture.standard().state.thread(id)!
    }

    @Test func exitCardsFollowLastExitAndResumable() throws {
        let shell = try #require(ExitState.of(thread("thr_shell_exited")))
        #expect(shell.title == "Shell exited (code 0)")
        #expect(shell.buttonTitle == "Restart Shell")
        #expect(shell.action == .reopen)

        let ended = try #require(ExitState.of(thread(I.hookLatency)))
        #expect(ended.title == "Claude ended")
        #expect(ended.buttonTitle == "Resume Conversation")

        let failed = try #require(ExitState.of(thread("thr_no_start")))
        #expect(failed.buttonTitle == "Retry Claude")
        #expect(failed.message.contains("API Error: Connection error"))

        #expect(ExitState.of(thread(I.recovery)) == nil) // running
        #expect(ExitState.of(thread("thr_shell")) == nil) // idle shell: Start Claude, not an exit card
    }

    @Test func resumeInATerminalTabTypesTheResumeCommand() {
        let t = thread("thr_shell").patched([
            "lastExit": .object(["what": .string("claude"), "at": .number(1)]), "resumable": .bool(true),
            "activeSessionId": .string("2f1c"),
        ])
        #expect(ExitState.of(t)?.action == .type("claude --resume 2f1c"))
        let retry = t.patched(["resumable": .bool(false)])
        #expect(ExitState.of(retry)?.action == .type("claude"))
    }

    @Test func shellAtPromptComesFromTheJobTitle() {
        #expect(ShellState.atPrompt(thread("thr_shell"))) // "zsh — undercut"
        #expect(!ShellState.atPrompt(thread("thr_shell").patched(["title": .string("npm run dev")])))
        #expect(ShellState.atPrompt(thread("thr_shell").patched(["title": .string("my tab"), "titleSource": .string("user")])))
    }

    @Test func forkIsHiddenWithoutAConversation() {
        #expect(thread("thr_shell").canFork == false)
        #expect(thread(I.hookLatency).canFork == true)
        #expect(thread("thr_no_start").canFork == false)
    }

    @Test func errorsBecomeSentencesWithoutIds() {
        let busy = HumanError.describe(DaemonClientError.http(status: 409, code: "conflict",
                                                              message: "thread thr_01abcdef is working; prompts are accepted when idle"))
        #expect(busy.sentence == "This thread is working; prompts are accepted when idle.")
        #expect(busy.details?.contains("HTTP 409") == true)
        #expect(busy.details?.contains("thr_01abcdef") == true) // ids stay in the details
        let fork = HumanError.describe(DaemonClientError.http(status: 409, code: nil,
                                                              message: "no claude session yet for thr_9x"))
        #expect(!fork.sentence.contains("thr_"))
        #expect(HumanError.describe(URLError(.timedOut)).sentence.contains("Tailscale"))
        #expect(HumanError.describe(DaemonClientError.http(status: 500, code: "internal")).sentence.contains("restart \(Brand.name)"))
        let e = AppError("Couldn't fork", DaemonClientError.http(status: 404, code: "not_found", message: "thread thr_1 not found"))
        #expect(e.message.hasPrefix("Couldn't fork. It no longer exists"))
    }

    @Test func recoveryTextSaysWhatStopped() {
        let info = MockFixture.recovery(now: .now)
        #expect(RecoveryText.title(info) == "\(Brand.name) rebuilt your terminals")
        #expect(RecoveryText.summary(info).contains("2 tabs stopped"))
        #expect(RecoveryText.stopped(info.stopped[0]) == "Claude, mid-reply stopped")
        #expect(RecoveryText.stopped(info.stopped[1]) == "shell and what ran in it stopped")
    }
}

@Suite("Notifications")
struct AttentionTests {
    private let state = MockFixture.standard().state

    @Test func newPermissionAsksForAttentionOnce() throws {
        let p = Make.permission(id: "prm_new", thread: I.iosShell, tool: "Bash", input: ["command": .string("rm -rf x")],
                                summary: "rm -rf x", createdAt: 1)
        let a = try #require(Attention.detect(.permission(p), in: state))
        #expect(a.threadId == I.iosShell)
        #expect(a.projectId == I.undercut)
        #expect(a.title == "iOS Liquid Glass shell: allow Bash?")
        #expect(a.body == "rm -rf x")
        #expect(a.identifier == "ccx.thread.\(I.iosShell)")
        // A question says what it asks, and a plan is not called by its tool.
        let asks = Make.permission(id: "prm_q", thread: I.iosShell, tool: "AskUserQuestion",
                                   input: ["questions": .array([.object(["question": .string("Which one?")])])], summary: "", createdAt: 1)
        #expect(Attention.detect(.permission(asks), in: state)?.title == "iOS Liquid Glass shell needs you")
        #expect(Attention.detect(.permission(asks), in: state)?.body == "Which one?")
        let plan = Make.permission(id: "prm_p", thread: I.iosShell, tool: "ExitPlanMode", input: [:], summary: "", createdAt: 1)
        #expect(Attention.detect(.permission(plan), in: state)?.title == "iOS Liquid Glass shell: approve the plan?")
        // Already known (snapshot): no second notification.
        let known = try #require(state.permissions.first)
        #expect(Attention.detect(.permission(known), in: state) == nil)
    }

    @Test func needsInputNotifiesOnlyOnTheTransition() {
        #expect(Attention.detect(.threadStatus(threadId: I.iosShell, status: .needsInput), in: state)?.kind == .question())
        #expect(Attention.detect(.threadStatus(threadId: I.cartRounding, status: .needsInput), in: state) == nil) // already
        #expect(Attention.detect(.threadStatus(threadId: I.lazyResumeFork, status: .needsInput), in: state) == nil) // permission card covers it
        #expect(Attention.detect(.threadStatus(threadId: I.iosShell, status: .idle), in: state) == nil)
    }
}

@Suite("Child terminals")
struct ChildTerminalTests {
    @Test func eventsAddUpdateAndRemoveTerminals() throws {
        var state = MockFixture.standard().state
        #expect(state.terminals(forThread: I.recovery).map(\.id) == ["trm_dev", "trm_test", "trm_scratch"])
        #expect(state.terminals(forThread: I.recovery).first?.ports == [5173, 47811])

        let created = #"{"type":"terminal.created","seq":9,"ts":1,"threadId":"\#(I.recovery)","payload":{"terminal":{"id":"trm_x","threadId":"\#(I.recovery)","title":"pnpm dev","cwd":"/r","ports":[3000],"createdAt":9999999999999}}}"#
        let e1 = try #require(DaemonEvent(event: JSONDecoder().decode(Event.self, from: Data(created.utf8))))
        state.apply(e1)
        #expect(state.terminals(forThread: I.recovery).last?.ports == [3000])

        let deleted = #"{"type":"terminal.deleted","seq":10,"ts":2,"payload":{"terminalId":"trm_x","threadId":"\#(I.recovery)"}}"#
        let e2 = try #require(DaemonEvent(event: JSONDecoder().decode(Event.self, from: Data(deleted.utf8))))
        state.apply(e2)
        #expect(!state.terminals.contains { $0.id == "trm_x" })

        state.apply(.threadRemoved(id: I.recovery))
        #expect(state.terminals(forThread: I.recovery).isEmpty)
    }

    @Test func terminalPtyAndSizeControlTargets() throws {
        let client = LiveDaemonClient(endpoint: DaemonEndpoint(baseURL: URL(string: "http://mac.tail1.ts.net:47800")!, token: "t"))
        let req = try #require(client.ptyRequest(.terminal("trm_1"), cols: 80, rows: 24, role: .viewer))
        #expect(req.url?.path() == "/v1/terminals/trm_1/pty")
        #expect(PtyTarget.terminal("trm_1").sizeControlId == "trm_1")
        #expect(PtyTarget.lane("lane_1").sizeControlId == nil)
        #expect(client.macHost == "mac.tail1.ts.net")
    }

    @Test func aPortOnlyOpensWhenTheMacAnswers() async {
        #expect(await PortProbe.reachableURL(host: nil, port: 5173) == nil)
        #expect(await PortProbe.reachableURL(host: "192.168.1.20", port: 5173) == nil) // never plain http to a LAN host
    }
}
