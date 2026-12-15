import XCTest
@testable import Ccx

// Final QA (2026-12-15): crash, stalled service, recovery wording, sign-in, pendingInput, large removals, ignored
// files, writers_unknown, workspace subtitle, out of terminals.

final class ResumeOnceTests: XCTestCase {
    /// QA crash: URLSession called a ping's completion twice; the continuation must ignore the second call.
    func testSecondResumeIsIgnored() async {
        let value = await withCheckedContinuation { (c: CheckedContinuation<Int, Never>) in
            let once = ResumeOnce(c)
            XCTAssertTrue(once.resume(1))
            XCTAssertFalse(once.resume(2))
            DispatchQueue.global().async { once.resume(3) }
        }
        XCTAssertEqual(value, 1)
    }

    func testConcurrentResumesResumeOnce() async {
        for _ in 0..<50 {
            let v = await withCheckedContinuation { (c: CheckedContinuation<Int, Never>) in
                let once = ResumeOnce(c)
                DispatchQueue.concurrentPerform(iterations: 8) { i in once.resume(i) }
            }
            XCTAssertTrue((0..<8).contains(v))
        }
    }

    func testAnswersWithinTimesOut() async {
        let fast = await MacStore.answers(within: .seconds(1)) { }
        XCTAssertTrue(fast)
        let slow = await MacStore.answers(within: .milliseconds(50)) { try await Task.sleep(for: .seconds(2)) }
        XCTAssertFalse(slow)
        let failing = await MacStore.answers(within: .seconds(1)) { throw URLError(.timedOut) }
        XCTAssertFalse(failing)
    }
}

@MainActor
final class ServiceWatchdogTests: XCTestCase {
    func testTwoMissedHealthChecksMarkTheServiceStalledAndAnAnswerClearsIt() async {
        let api = FakeAPI()
        let store = MacStore(api: api, autoReconnect: false)
        api.healthDelay = .seconds(2)
        await store.checkHealth(timeout: .milliseconds(30))
        XCTAssertFalse(store.serviceStalled, "one slow answer is not a stall")
        await store.checkHealth(timeout: .milliseconds(30))
        XCTAssertTrue(store.serviceStalled)
        api.healthDelay = nil
        await store.checkHealth(timeout: .seconds(1))
        XCTAssertFalse(store.serviceStalled)
    }
}

final class RecoverySplitTests: XCTestCase {
    private func recovery(_ resumable: [[String: Any]]) -> RecoveryInfo {
        Fixtures.decode(RecoveryInfo.self, ["reason": "tmux_lost", "at": 5, "windowsRecreated": 2, "agentsInterrupted": 0,
                                            "stopped": [], "resumable": resumable])
    }

    /// QA: "Already running again" above "Claude ended" in a terminal tab at its shell prompt.
    func testResumedTerminalTabWhoseClaudeEndedIsReadyToResume() {
        let r = recovery([["threadId": "a", "title": "Native", "sessionId": "s1", "resumed": true],
                          ["threadId": "b", "title": "Terminal one", "sessionId": "s2", "resumed": true],
                          ["threadId": "c", "title": "Attempted", "sessionId": "s3", "resumed": false, "attempted": true]])
        let threads: [String: CcxThread] = [
            "a": Fixtures.thread(Fixtures.threadJSON(id: "a", status: "idle")),
            "b": Fixtures.thread(Fixtures.threadJSON(id: "b", status: "idle", kind: "terminal",
                                                     extra: ["lastExit": ["what": "claude", "at": 9], "claudeRunning": false])),
            "c": Fixtures.thread(Fixtures.threadJSON(id: "c", status: "idle")),
        ]
        let split = r.resumeSplit { threads[$0] }
        XCTAssertEqual(split.running.map(\.threadID), ["a"])
        XCTAssertEqual(split.ready.map(\.threadID), ["b", "c"])
    }

    func testTerminalTabCountsAsRunningOnlyWhileItsClaudeRuns() {
        let r = recovery([["threadId": "b", "title": "T", "sessionId": "s", "resumed": true]])
        let running = Fixtures.thread(Fixtures.threadJSON(id: "b", kind: "terminal", extra: ["claudeRunning": true]))
        XCTAssertEqual(r.resumeSplit { _ in running }.running.count, 1)
        XCTAssertEqual(r.resumeSplit { _ in nil }.ready.count, 1, "a thread that is gone is not running")
    }
}

final class SignInStateTests: XCTestCase {
    private func claude(_ signedIn: Any?, verified: Bool? = nil) -> Prerequisite {
        var j: [String: Any] = ["name": "claude", "ok": true, "path": "/x/claude"]
        if let signedIn { j["signedIn"] = signedIn }
        if let verified { j["signInVerified"] = verified }
        return Fixtures.decode(Prerequisite.self, j)
    }

    func testUnknownIsUsableAndUnverifiedNeverSignedOut() {
        let p = claude("unknown")
        XCTAssertEqual(p.signInState, .unverified)
        XCTAssertTrue(p.usable, "unknown never blocks (no Sign In banner)")
        XCTAssertTrue(p.signInUnverified)
    }

    func testFalseBlocksTrueAndVerifiedDoNot() {
        XCTAssertFalse(claude(false).usable)
        XCTAssertEqual(claude(true).signInState, .signedIn)
        XCTAssertEqual(claude("unknown", verified: true).signInState, .signedIn, "a completed turn verifies sign-in")
        XCTAssertFalse(claude("unknown", verified: true).signInUnverified)
        XCTAssertFalse(claude(nil).signInUnverified, "older daemons say nothing: no note")
    }
}

final class PendingInputTests: XCTestCase {
    func testTerminalQuestionOnlyWhileNeedsInputWithoutACard() {
        let pi: [String: Any] = ["kind": "terminal", "text": "Bash: pnpm db:migrate --env stg", "since": 1]
        let t = Fixtures.thread(Fixtures.threadJSON(status: "needs_input", extra: ["pendingInput": pi]))
        XCTAssertEqual(t.terminalQuestion(hasPermission: false)?.text, "Bash: pnpm db:migrate --env stg")
        XCTAssertNil(t.terminalQuestion(hasPermission: true), "an answerable card wins")
        XCTAssertEqual(t.terminalQuestion(hasPermission: false)?.sentence,
                       "Claude is asking in the terminal: Bash: pnpm db:migrate --env stg")
        let idle = Fixtures.thread(Fixtures.threadJSON(status: "idle", extra: ["pendingInput": pi]))
        XCTAssertNil(idle.terminalQuestion(hasPermission: false))
    }

    func testSidebarWaitingRowSaysItIsInTheTerminal() {
        let pi: [String: Any] = ["kind": "terminal", "text": "Do you want to proceed?\n1. Yes", "since": 1]
        let t = Fixtures.thread(Fixtures.threadJSON(status: "needs_input", extra: ["pendingInput": pi]))
        var state = DaemonState()
        state.load(try! WireCompat.decodeSnapshot(Fixtures.data(Fixtures.stateJSON(threads: [Fixtures.threadJSON(status: "needs_input", extra: ["pendingInput": pi])]))))
        XCTAssertEqual(t.terminalQuestion(hasPermission: false)?.rowText, "Do you want to proceed?")
        let model = SidebarModel.build(state: state, groups: [])
        let row = model.projects.first?.ungrouped.flatMap(\.rows).first { $0.id == "thr_1" }
        XCTAssertEqual(row?.live?.verb, "In the terminal")
        XCTAssertEqual(row?.live?.detail, "Do you want to proceed?")
    }
}

@MainActor
final class ProjectRemovalJobTests: XCTestCase {
    private func job(_ state: String, done: Int, total: Int = 195, updated: Int, result: [String: Any]? = nil,
                     error: [String: Any]? = nil) -> Job {
        var j: [String: Any] = ["id": "job_1", "kind": "project.delete", "state": state, "projectId": "prj_1", "createdAt": 1,
                                "updatedAt": updated, "progress": ["done": done, "total": total, "current": "fix cart"]]
        if let result { j["result"] = result }
        if let error { j["error"] = error }
        return Fixtures.decode(Job.self, j)
    }

    /// QA P1: a 195-thread removal answered nothing. Now 202 + job: progress, then the receipt.
    func testAcceptedRemovalIsFollowedToItsReceipt() async {
        let api = FakeAPI()
        let store = MacStore(api: api, autoReconnect: false)
        store.load(api.snapshot)
        store.jobPollInterval = .milliseconds(5)
        api.deleteProjectJob = job("running", done: 3, updated: 2)
        api.jobAnswers = [job("running", done: 120, updated: 3),
                          job("succeeded", done: 195, updated: 4,
                              result: ["projectId": "prj_1", "repoPath": "/tmp/app", "keptPaths": ["/wt/kept"], "threads": []])]
        let r = await store.deleteProject("prj_1", force: true)
        guard case .success(let receipt) = r else { return XCTFail("\(r)") }
        XCTAssertEqual(receipt?.keptPaths, ["/wt/kept"])
        XCTAssertNil(store.project("prj_1"))
        XCTAssertNil(store.projectJobs["prj_1"], "progress is gone once it ended")
        XCTAssertTrue(api.calls.contains("job job_1"), "polled: survives a dropped event stream")
    }

    func testFailedJobReconcilesBeforeRetry() async {
        let api = FakeAPI()
        let store = MacStore(api: api, autoReconnect: false)
        store.load(api.snapshot)
        store.jobPollInterval = .milliseconds(5)
        api.deleteProjectJob = job("running", done: 3, updated: 2)
        api.jobAnswers = [job("failed", done: 40, updated: 3, error: ["code": "unavailable", "message": "the daemon restarted"])]
        let r = await store.deleteProject("prj_1", force: true)
        guard case .failure(let f) = r else { return XCTFail("\(r)") }
        XCTAssertTrue(f.sentence.contains("The daemon restarted"), f.sentence)
        XCTAssertTrue(f.sentence.contains("stays removed"))
        XCTAssertEqual(api.calls.last, "state", "state fetched again before Retry is offered")
    }

    func testProgressText() {
        let j = job("running", done: 12, updated: 1)
        XCTAssertEqual(j.progressText, "Removing threads: 12 of 195 · fix cart")
        XCTAssertEqual(j.fraction ?? 0, 12.0 / 195.0, accuracy: 0.0001)
        let answer = ProjectDeleteAnswer.decode(status: 202, data: Fixtures.data(["jobId": "job_1", "job": [
            "id": "job_1", "kind": "project.delete", "state": "running", "createdAt": 1, "updatedAt": 1,
            "progress": ["done": 0, "total": 5]]]))
        guard case .job(let decoded) = answer else { return XCTFail("202 is a job") }
        XCTAssertEqual(decoded.id, "job_1")
    }
}

final class IgnoredFilesAndBranchTipTests: XCTestCase {
    private func preview(worktree: [String: Any]?, branch: [String: Any]?) -> ThreadDeletePreview {
        var p: [String: Any] = ["threadId": "thr_1", "title": "Fix cart", "kind": "task", "closesTab": true, "processes": [],
                                "mainRepoTouched": false, "conversationKept": true, "requiresForce": false, "childrenMovedToTopLevel": []]
        if let worktree { p["worktree"] = worktree }
        if let branch { p["branch"] = branch }
        return Fixtures.decode(ThreadDeletePreview.self, p)
    }

    /// QA P1: a clean checkout with a unique `.env.local` was removed by default.
    func testIgnoredFilesKeepTheFolderByDefaultAndRemovingDiscardsThem() {
        let p = preview(worktree: ["path": "/wt/fix", "action": "keep", "reason": "ignored_files", "owned": true,
                                   "defaultChecked": false, "dirtyFiles": 0, "ignoredFiles": [".env.local", "data/local.db"],
                                   "ignoredCount": 2, "buildOutput": ["node_modules/"]],
                        branch: nil)
        let plan = DeleteChoicesPlan(preview: p)
        XCTAssertTrue(plan.worktreeChoice)
        XCTAssertEqual(p.worktree?.defaultChecked, false)
        XCTAssertNil(plan.choices(removeWorktree: false, deleteBranch: false).discardChanges)
        XCTAssertEqual(plan.choices(removeWorktree: true, deleteBranch: false).discardChanges, true,
                       "explicit removal must say it discards them")
        XCTAssertEqual(p.worktree?.ignoredSummary, ".env.local and data/local.db")
        XCTAssertTrue(DeletePreviewText.worktreeLine(p.worktree!, owner: nil).text.contains(".env.local"))
        // Shared (iOS too): kept by default, "Discard Files and Delete" when removed.
        let choices = DeleteChoices.from(p)
        XCTAssertEqual(choices.folder?.defaultOn, false)
        XCTAssertEqual(choices.request(removeFolder: true, deleteBranch: false).discardChanges, true)
        XCTAssertEqual(choices.actionTitle(removeFolder: true), "Discard Files and Delete")
    }

    /// QA P0 follow-up: an unmerged branch is deleted only at the tip the user saw.
    func testDeletingAnUnmergedBranchSendsTheConfirmedTip() {
        let p = preview(worktree: ["path": "/wt/fix", "action": "remove", "owned": true, "defaultChecked": true, "dirtyFiles": 0],
                        branch: ["name": "fix", "action": "keep", "reason": "unmerged", "owned": true, "defaultChecked": false,
                                 "merged": false, "aheadBy": 1, "commit": "abc123"])
        let plan = DeleteChoicesPlan(preview: p)
        XCTAssertNil(plan.choices(removeWorktree: true, deleteBranch: false).branchTip)
        let c = plan.choices(removeWorktree: true, deleteBranch: true)
        XCTAssertEqual(c.branchTip, "abc123")
        XCTAssertTrue(c.items.contains(URLQueryItem(name: "branchTip", value: "abc123")))
        XCTAssertEqual(DeleteChoices.from(p).request(removeFolder: true, deleteBranch: true).branchTip, "abc123")
        XCTAssertNil(DeleteChoices.from(p).request(removeFolder: true, deleteBranch: false).branchTip)
    }
}

@MainActor
final class WritersUnknownTests: XCTestCase {
    /// QA P0: a failed process check must never look like "no writers": the reason, and only Check Again.
    func testMoveRefusalCarriesWritersUnknown() async {
        let api = FakeAPI()
        let store = MacStore(api: api, autoReconnect: false)
        api.error = DaemonClientError.http(status: 409, code: "writers_unknown",
                                           message: "ccx could not check which claude processes run in /x/shop (thr_01AB), so nothing was started")
        let r = await store.adopt("thr_1", force: false)
        XCTAssertEqual(r?.writersUnknown, true)
        XCTAssertFalse(r?.message.contains("thr_") ?? true)
        XCTAssertFalse(UnmanagedMove.offersForce(refusal: r?.message ?? "", openElsewhere: nil))
        api.error = nil
        api.adoptCheckResult = Fixtures.decode(AdoptCheckResponse.self, ["cwd": "/x", "ok": false, "needsConfirmation": false,
                                                                          "writers": [], "writersUnknown": true, "reason": "lsof timed out"])
        let again = await store.adoptRecheck("thr_1")
        XCTAssertEqual(again?.writersUnknown, true)
        XCTAssertEqual(again?.message, "Lsof timed out.")
        api.adoptCheckResult = Fixtures.decode(AdoptCheckResponse.self, ["cwd": "/x", "ok": true, "needsConfirmation": false, "writers": []])
        let cleared = await store.adoptRecheck("thr_1")
        XCTAssertNil(cleared, "the check works again: Move comes back")
    }

    func testTakeoverRefusal() async {
        let api = FakeAPI()
        let store = MacStore(api: api, autoReconnect: false)
        api.error = DaemonClientError.http(status: 409, code: "writers_unknown", message: nil)
        let shown = Fixtures.decode(OpenElsewhere.self, ["pid": 5, "pids": [5], "sessionId": "s", "duplicate": false, "since": 1])
        let r = await store.takeover("thr_1", confirmed: shown)
        XCTAssertEqual(r?.writersUnknown, true)
        XCTAssertTrue(r?.message.contains("couldn't check") ?? false)
    }
}

final class WorkspaceSubtitleAndTerminalsTests: XCTestCase {
    private func lane(_ id: String, repo: String) -> Lane {
        Fixtures.decode(Lane.self, ["id": id, "projectId": "prj_ws", "repo": "/ws/\(repo)", "head": "abc",
                                    "worktreePath": "/ws/.worktrees/\(repo)-1", "branch": "x"])
    }

    /// QA P2: Studio (api, web, docs) with one lane said "1 repo".
    func testChildReposApartFromLanes() {
        let ws = Fixtures.project(["id": "prj_ws", "name": "Studio", "repoPath": "/ws", "kind": "workspace", "createdAt": 1,
                                   "pinned": false, "childRepos": ["/ws/api", "/ws/web", "/ws/docs"], "childRepoCount": 3])
        XCTAssertEqual(ws.workspaceSummary(lanes: [lane("l1", repo: "api")]), "3 repos · 1 lane")
        XCTAssertEqual(ws.workspaceSummary(lanes: []), "3 repos")
        let older = Fixtures.project(["id": "prj_ws", "name": "Studio", "repoPath": "/ws", "kind": "workspace", "createdAt": 1, "pinned": false])
        XCTAssertEqual(older.workspaceSummary(lanes: []), "workspace")
    }

    func testOutOfTerminalsIsRecognised() {
        XCTAssertTrue(MacStore.isOutOfTerminals(DaemonClientError.http(status: 503, code: "unavailable",
            message: "the Mac has no free terminal left (tmux: fork failed): too many shells are open.")))
        XCTAssertFalse(MacStore.isOutOfTerminals(DaemonClientError.http(status: 503, code: "unavailable", message: "folder access")))
    }
}
