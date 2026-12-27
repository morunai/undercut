import XCTest
@testable import Ccx

/// The sidebar view-model (docs/design/sidebar, direction B): grouping, ordering, Done, collapsed previews, the
/// triage filter, the flattened layout, and the store keeping it memoised.
@MainActor
final class SidebarModelTests: XCTestCase {
    // MARK: Fixtures

    private func t(_ id: String, project: String = "prj_1", title: String? = nil, status: String = "idle",
                   kind: String = "task", group: String? = nil, parent: String? = nil, created: Int = 1_000,
                   extra: [String: Any] = [:]) -> [String: Any] {
        var e = extra
        if let group { e["groupId"] = group }
        if let parent { e["parentThreadId"] = parent }
        var j = Fixtures.threadJSON(id: id, project: project, title: title ?? id, status: status, kind: kind, extra: e)
        j["createdAt"] = created
        return j
    }

    private func state(_ threads: [[String: Any]], projects: [[String: Any]] = [Fixtures.projectJSON()],
                       extra: [String: Any] = [:]) -> DaemonState {
        var s = Fixtures.stateJSON(projects: projects, threads: threads)
        for (k, v) in extra { s[k] = v }
        return DaemonState(snapshot: try! WireCompat.decodeSnapshot(Fixtures.data(s)))
    }

    private let auth = GroupInfo(id: "grp_a", projectId: "prj_1", name: "Auth renew", color: .violet, order: 0)
    private let bugs = GroupInfo(id: "grp_b", projectId: "prj_1", name: "Bugs on staging", color: .pink, order: 1)

    private func rows(_ trees: [SidebarTree]) -> [String] { trees.flatMap { $0.rows.map(\.id) } }

    func testADropOnDoneIsOnlyTakenWhenTheRowWouldMoveThere() {
        let s = state([
            t("thr_root"), t("thr_fork", parent: "thr_root"),
            t("thr_r2"), t("thr_f2", status: "done", parent: "thr_r2"),
            t("thr_alone", group: "grp_a"),
        ])
        let m = SidebarModel.build(state: s, groups: [auth])
        XCTAssertFalse(m.movesToDone("thr_root"), "its fork is still open")
        XCTAssertFalse(m.movesToDone("thr_fork"), "its root is still open")
        XCTAssertTrue(m.movesToDone("thr_r2"), "the last open thread of its tree")
        XCTAssertTrue(m.movesToDone("thr_alone"))
    }

    // MARK: Grouping

    func testThreadsGoIntoTheirGroupsInGroupOrderAndForksFollowTheirRoot() {
        let s = state([
            t("thr_a1", group: "grp_a"),
            t("thr_b1", group: "grp_b"),
            t("thr_u1"),
            // A fork whose own groupId disagrees: shown under its root, in the root's group.
            t("thr_a1f", group: "grp_b", parent: "thr_a1", created: 2_000),
        ])
        // Given out of order: sections follow `order`.
        let m = SidebarModel.build(state: s, groups: [bugs, auth])
        let p = try! XCTUnwrap(m.projects.first)
        XCTAssertEqual(p.groups.map(\.id), ["grp_a", "grp_b"])
        XCTAssertEqual(rows(p.groups[0].trees), ["thr_a1", "thr_a1f"])
        XCTAssertEqual(p.groups[0].trees.first?.rows.last?.depth, 1)
        XCTAssertEqual(rows(p.groups[1].trees), ["thr_b1"])
        XCTAssertEqual(rows(p.ungrouped), ["thr_u1"])
        XCTAssertEqual(m.threadColors["thr_a1f"], .violet, "a fork wears its root's group colour")
    }

    func testUnknownOrForeignGroupIdIsUngrouped() {
        let other = GroupInfo(id: "grp_x", projectId: "prj_2", name: "Elsewhere", order: 0)
        let s = state([t("thr_1", group: "grp_x"), t("thr_2", group: "grp_gone")])
        let p = SidebarModel.build(state: s, groups: [other]).projects[0]
        XCTAssertTrue(p.groups.isEmpty)
        XCTAssertEqual(Set(rows(p.ungrouped)), ["thr_1", "thr_2"])
    }

    func testEmptyGroupStillShows() {
        let p = SidebarModel.build(state: state([t("thr_1")]), groups: [auth]).projects[0]
        XCTAssertEqual(p.groups.count, 1)
        XCTAssertTrue(p.groups[0].trees.isEmpty)
        let items = SidebarLayout.items(SidebarModel(projects: [p]), selected: nil)
        XCTAssertTrue(items.contains { if case .groupEmpty("grp_a") = $0.kind { true } else { false } })
    }

    // MARK: Ordering

    func testWaitingTreesFirstThenPinnedThenNewestAndForksOldestFirst() {
        let s = state([
            t("thr_01", created: 1),
            t("thr_02", created: 2, extra: ["pinned": true]),
            t("thr_03", created: 3),
            t("thr_04", status: "needs_input", created: 4),
            t("thr_05", parent: "thr_01", created: 9),
            t("thr_06", status: "needs_input", parent: "thr_01", created: 5),
        ])
        let p = SidebarModel.build(state: s, groups: []).projects[0]
        // thr_01's subtree waits (its fork thr_06), so it rises with thr_04; then pinned thr_02, then newest first.
        XCTAssertEqual(p.ungrouped.map(\.id), ["thr_04", "thr_01", "thr_02", "thr_03"])
        XCTAssertEqual(p.ungrouped[1].rows.map(\.id), ["thr_01", "thr_06", "thr_05"], "forks oldest first under their root")
    }

    func testAnUnreadReplyKeepsItsDotWhenTheThreadGoesDormant() {
        let unread: [String: Any] = ["unread": ["at": 5, "text": "All tests pass."]]
        let p = SidebarModel.build(state: state([t("thr_1", status: "dormant", extra: unread), t("thr_2", status: "dormant")]),
                                   groups: []).projects[0]
        let rows = Dictionary(uniqueKeysWithValues: p.ungrouped.flatMap(\.rows).map { ($0.id, $0.unread) })
        XCTAssertEqual(rows, ["thr_1": true, "thr_2": false], "after a restart it still says which ones were not read")
    }

    func testRowsDoNotJumpWhenAThreadIsUpdated() {
        var threads = [t("thr_01", created: 1), t("thr_02", created: 2)]
        let before = SidebarModel.build(state: state(threads), groups: []).projects[0].ungrouped.map(\.id)
        threads[0]["updatedAt"] = 99_999
        threads[0]["status"] = "working"
        let after = SidebarModel.build(state: state(threads), groups: []).projects[0].ungrouped.map(\.id)
        XCTAssertEqual(before, after)
    }

    func testProjectsPinnedFirstThenByName() {
        let s = state([t("thr_1"), t("thr_2", project: "prj_2"), t("thr_3", project: "prj_3")], projects: [
            Fixtures.projectJSON(id: "prj_1", name: "zeta"),
            Fixtures.projectJSON(id: "prj_2", name: "alpha"),
            { var p = Fixtures.projectJSON(id: "prj_3", name: "mid"); p["pinned"] = true; return p }(),
        ])
        XCTAssertEqual(SidebarModel.build(state: s, groups: []).projects.map(\.name), ["mid", "alpha", "zeta"])
    }

    // MARK: Next waiting (⌃⌘↓)

    func testNextWaitingFollowsTheWholeSidebarAndWraps() {
        var folded = bugs
        folded.collapsed = true
        let s = state([
            t("thr_1", status: "needs_input", group: "grp_b"),
            t("thr_2", status: "working"),
            t("thr_3", project: "prj_2"),
            t("thr_4", project: "prj_2", status: "needs_input", parent: "thr_3", created: 2_000),
            t("thr_5", status: "done"),
        ], projects: [Fixtures.projectJSON(id: "prj_1", name: "a"), Fixtures.projectJSON(id: "prj_2", name: "b")])
        let m = SidebarModel.build(state: s, groups: [folded])
        XCTAssertEqual(m.counts.input, 2)
        XCTAssertEqual(m.nextWaiting(after: nil)?.id, "thr_1", "a folded group's threads count")
        XCTAssertEqual(m.nextWaiting(after: "thr_1")?.id, "thr_4", "a fork in another project; its idle root is skipped")
        XCTAssertEqual(m.nextWaiting(after: "thr_4")?.id, "thr_1", "wraps around")
        XCTAssertEqual(m.nextWaiting(after: "thr_2")?.id, "thr_4", "from a thread that does not wait")
        XCTAssertEqual(m.nextWaiting(after: "thr_5")?.id, "thr_1", "from a thread that is not in the open list")
        let one = SidebarModel.build(state: state([t("thr_1", status: "needs_input"), t("thr_2")]), groups: [])
        XCTAssertEqual(one.nextWaiting(after: "thr_1")?.id, "thr_1", "the only one waiting stays")
        XCTAssertNil(SidebarModel.build(state: state([t("thr_1")]), groups: []).nextWaiting(after: "thr_1"))
    }

    // MARK: Done

    func testDoneThreadsLeaveTheirGroupForTheDoneBucketAndCountsSkipThem() {
        let s = state([
            t("thr_1", status: "done", group: "grp_a"),
            t("thr_2", group: "grp_a"),
            t("thr_3", status: "done"),
            // A done fork under an open root stays with its tree.
            t("thr_4", status: "done", parent: "thr_2", created: 3_000),
        ])
        let m = SidebarModel.build(state: s, groups: [auth])
        let p = m.projects[0]
        XCTAssertEqual(rows(p.groups[0].trees), ["thr_2", "thr_4"])
        XCTAssertEqual(Set(p.done.map(\.id)), ["thr_1", "thr_3"])
        XCTAssertEqual(p.doneCount, 2)
        XCTAssertEqual(m.counts.all, 1, "open threads only")
        XCTAssertEqual(p.groups[0].trees[0].rows[1].glyph, .done)
    }

    func testDoneIsCollapsedByDefaultInTheLayout() {
        let m = SidebarModel.build(state: state([t("thr_1"), t("thr_2", status: "done")]), groups: [])
        let closed = SidebarLayout.items(m, selected: nil)
        XCTAssertTrue(closed.contains { if case .done(_, 1, false) = $0.kind { true } else { false } })
        XCTAssertFalse(closed.contains { $0.id == "thr_2" })
        let open = SidebarLayout.items(m, selected: nil, expandedDone: ["prj_1"])
        XCTAssertTrue(open.contains { $0.id == "thr_2" })
    }

    // MARK: Collapsed groups

    func testCollapsedGroupShowsCountsAndItsWaitingRowsInline() {
        var collapsed = bugs
        collapsed.collapsed = true
        let s = state([
            t("thr_1", status: "needs_input", group: "grp_b"),
            t("thr_2", status: "working", group: "grp_b"),
            t("thr_3", group: "grp_b"),
            t("thr_4", status: "needs_input", group: "grp_b", parent: "thr_3", created: 5_000),
        ])
        let m = SidebarModel.build(state: s, groups: [collapsed])
        let g = m.projects[0].groups[0]
        XCTAssertEqual(g.count, 3)
        XCTAssertEqual(g.waiting, 2)
        XCTAssertEqual(g.working, 1)
        // In tree order (newest tree first): thr_3's waiting fork, then thr_1.
        XCTAssertEqual(g.waitingPreview.map(\.id), ["thr_4", "thr_1"])
        XCTAssertTrue(g.waitingPreview.allSatisfy { (r: SidebarRow) in r.depth == 0 })
        let items = SidebarLayout.items(m, selected: nil)
        let shown = items.compactMap { item -> String? in if case .row(let r, true) = item.kind { r.id } else { nil } }
        XCTAssertEqual(shown, ["thr_4", "thr_1"])
        XCTAssertFalse(items.contains { $0.id == "thr_2" || $0.id == "thr_3" }, "the rest stays hidden")
    }

    // MARK: Rows

    func testARowSaysWhatClaudeAsks() {
        func ask(_ id: String, _ tool: String, _ input: [String: Any]) -> [String: Any] {
            ["id": "perm_\(id)", "threadId": id, "status": "pending", "toolName": tool, "input": input, "toolInput": input,
             "inputDigest": "d", "createdAt": 1, "expiresAt": 9_999_999_999_999]
        }
        let s = state([t("thr_q", status: "needs_input"), t("thr_p", status: "needs_input")], extra: ["permissions": [
            ask("thr_q", "AskUserQuestion", ["questions": [["question": "Which database?", "options": [["label": "Postgres"]]]]]),
            ask("thr_p", "ExitPlanMode", ["plan": "# Move the cart"]),
        ]])
        let rows = Dictionary(SidebarModel.build(state: s, groups: []).projects[0].ungrouped.flatMap(\.rows).map { ($0.id, $0) },
                              uniquingKeysWith: { a, _ in a })
        XCTAssertEqual(rows["thr_q"]?.live, SidebarLive(verb: "Question", detail: "Which database?", waiting: true))
        XCTAssertEqual(rows["thr_p"]?.live, SidebarLive(verb: "Plan to approve", detail: "", waiting: true))
    }

    func testRowGlyphsLiveLinesAndTags() {
        let perm: [String: Any] = ["id": "perm_1", "threadId": "thr_wait", "status": "pending", "toolName": "Bash",
                                   "toolInput": ["command": "pnpm db:migrate --env stg"], "inputDigest": "d",
                                   "createdAt": 1, "expiresAt": 9_999_999_999_999]
        let activity: [String: Any] = ["threadId": "thr_work", "state": "working", "verb": "Refactoring", "text": "✻ Refactoring…",
                                       "updatedAt": 20_000, "startedAt": 10_000, "elapsedSec": 10]
        let s = state([
            t("thr_wait", status: "needs_input"),
            t("thr_note", status: "needs_input", extra: ["statusNote": "running e2e tests"]),
            t("thr_work", status: "working"),
            t("thr_fail", status: "failed", extra: ["exitCode": 1]),
            t("thr_exit", status: "exited"),
            t("thr_sh", kind: "terminal", extra: ["ports": [5173]]),
            t("thr_wt", extra: ["worktreePath": "/tmp/wt", "ownsWorktree": true]),
            t("thr_own", extra: ["worktreePath": "/tmp/own", "ownsWorktree": true, "branch": "fix/login"]),
            t("thr_main", extra: ["branch": "main", "worktreePath": "/tmp/app"]), // as the daemon sends it
        ], extra: ["permissions": [perm], "activities": [activity]])
        let rows = Dictionary(SidebarModel.build(state: s, groups: []).projects[0].ungrouped.flatMap(\.rows).map { ($0.id, $0) },
                              uniquingKeysWith: { a, _ in a })
        XCTAssertEqual(rows["thr_wait"]?.glyph, .waiting)
        XCTAssertEqual(rows["thr_wait"]?.live, SidebarLive(verb: "Bash", detail: "pnpm db:migrate --env stg", waiting: true))
        XCTAssertEqual(rows["thr_note"]?.live, SidebarLive(verb: "Needs your input", detail: "", waiting: true),
                       "an old status note is not the reason for the wait")
        XCTAssertEqual(rows["thr_work"]?.glyph, .working)
        XCTAssertEqual(rows["thr_work"]?.live?.verb, "Refactoring")
        XCTAssertEqual(rows["thr_work"]?.workingSince, 10_000)
        XCTAssertEqual(rows["thr_fail"]?.exitTag, "EXIT 1")
        XCTAssertEqual(rows["thr_exit"]?.glyph, .exited)
        XCTAssertNil(rows["thr_exit"]?.live, "a second line only while working or waiting")
        XCTAssertEqual(rows["thr_sh"]?.glyph, .shell)
        XCTAssertEqual(rows["thr_sh"]?.ports, [5173])
        XCTAssertEqual(rows["thr_wt"]?.place, .worktree(branch: nil))
        XCTAssertNil(rows["thr_wt"]?.ownBranch)
        XCTAssertEqual(rows["thr_own"]?.ownBranch, "fix/login")
        XCTAssertNil(rows["thr_main"]?.place)
        XCTAssertEqual(SidebarModel.subtitle(s.projects[0], threads: s.threads, lanes: []), "main")
        XCTAssertNotEqual(rows["thr_main"]?.icon, .worktree)
        XCTAssertNil(rows["thr_main"]?.ownBranch, "the project folder's branch is in the project's header")
        XCTAssertEqual(rows["thr_sh"]?.place, .shell)
        XCTAssertNil(rows["thr_work"]?.place)
    }

    func testActivityWorkingMakesAnIdleThreadWorking() {
        let activity: [String: Any] = ["threadId": "thr_1", "state": "working", "verb": "Cogitating", "text": "✻ Cogitating…",
                                       "updatedAt": 20_000]
        let m = SidebarModel.build(state: state([t("thr_1", status: "idle")], extra: ["activities": [activity]]), groups: [])
        XCTAssertEqual(m.projects[0].ungrouped[0].root?.glyph, .working)
        XCTAssertEqual(m.counts.working, 1)
    }

    /// Claude ended its turn while subagents it started still run: the row stays working, with what they do.
    /// A background shell alone (a dev server) does not keep a thread working.
    func testRunningSubagentsKeepAnIdleThreadWorking() {
        func agent(_ id: String, thread: String, kind: String = "subagent", label: String, started: Int,
                   status: String = "running", agentId: String? = "a_id") -> [String: Any] {
            var a: [String: Any] = ["id": id, "kind": kind, "label": label, "sessionId": "ses_\(thread)",
                                    "startedAt": started, "status": status, "threadId": thread]
            if let agentId { a["agentId"] = agentId }
            return a
        }
        let s = state([
            t("thr_bg"), t("thr_shell"), t("thr_done"), t("thr_exit", status: "exited"), t("thr_esc"),
        ], extra: ["agents": [
            agent("tu_2", thread: "thr_bg", label: "Update notice handling", started: 7_000),
            agent("tu_1", thread: "thr_bg", label: "Fix typing races", started: 5_000),
            agent("tu_3", thread: "thr_shell", kind: "shell", label: "pnpm dev", started: 5_000),
            agent("tu_4", thread: "thr_done", label: "Old review", started: 5_000, status: "done"),
            agent("tu_5", thread: "thr_exit", label: "Orphan", started: 5_000),
            // A foreground agent the user stopped with Esc: left open without an id, it must not keep the row working.
            agent("tu_6", thread: "thr_esc", label: "Interrupted", started: 5_000, agentId: nil),
        ]])
        let m = SidebarModel.build(state: s, groups: [])
        let rows = Dictionary(m.projects[0].ungrouped.flatMap(\.rows).map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        XCTAssertEqual(rows["thr_bg"]?.glyph, .working)
        XCTAssertEqual(rows["thr_bg"]?.live, SidebarLive(verb: "2 agents running", detail: "Fix typing races", waiting: false))
        XCTAssertEqual(rows["thr_bg"]?.workingSince, 5_000, "timed from the oldest running agent")
        XCTAssertEqual(rows["thr_shell"]?.glyph, .idle)
        XCTAssertEqual(rows["thr_shell"]?.runningShells, 1)
        XCTAssertEqual(rows["thr_shell"]?.runningAgents, 0, "a shell is not an agent")
        XCTAssertEqual(rows["thr_shell"]?.background, ["pnpm dev"])
        XCTAssertEqual(rows["thr_shell"].flatMap(SidebarA11y.backgroundText), "1 shell")
        XCTAssertEqual(rows["thr_bg"]?.background, ["Fix typing races", "Update notice handling"])
        XCTAssertEqual(rows["thr_bg"].flatMap(SidebarA11y.backgroundText), "2 agents")
        XCTAssertEqual(rows["thr_bg"]?.agents, [SidebarAgent(id: "tu_1", label: "Fix typing races", startedAt: 5_000),
                                                SidebarAgent(id: "tu_2", label: "Update notice handling", startedAt: 7_000)])
        XCTAssertEqual(rows["thr_shell"]?.agents, [], "a shell has no chat to read")
        // A line that says "+1 more" would take the place of the agent it hides.
        XCTAssertEqual([1, 5, 6, 7, 30].map(SidebarAgentLines.shown), [1, 5, 6, 5, 5])
        for id in ["thr_done", "thr_exit", "thr_esc"] {
            XCTAssertNil(rows[id].flatMap(SidebarA11y.backgroundText), id)
        }
        XCTAssertEqual(rows["thr_done"]?.glyph, .idle)
        XCTAssertEqual(rows["thr_exit"]?.glyph, .exited)
        XCTAssertEqual(rows["thr_esc"]?.glyph, .idle)
        XCTAssertEqual(m.counts.working, 1)
    }

    func testLanesNestUnderTheirThreadAndFreeLanesListedSeparately() {
        func lane(_ id: String, thread: String?) -> [String: Any] {
            var l: [String: Any] = ["id": id, "projectId": "prj_1", "repo": "/w/acme-web",
                                    "worktreePath": "/w/.wt/\(id)", "branch": "fix/42", "head": "abc1234", "updatedAt": 1]
            if let thread { l["threadId"] = thread }
            return l
        }
        let s = state([t("thr_1")], extra: ["lanes": [lane("lane_a", thread: "thr_1"), lane("lane_b", thread: nil)]])
        let m = SidebarModel.build(state: s, groups: [])
        XCTAssertEqual(m.projects[0].ungrouped[0].root?.lanes.map(\.id), ["lane_a"])
        XCTAssertEqual(m.projects[0].lanes.map(\.id), ["lane_b"])
    }

    func testAThreadsLanesFoldToACountButItsForksStay() {
        func lane(_ id: String) -> [String: Any] {
            ["id": id, "projectId": "prj_1", "repo": "/w/acme-web", "worktreePath": "/w/.wt/\(id)", "branch": "fix/42",
             "head": "abc1234", "updatedAt": 1, "threadId": "thr_1"]
        }
        let s = state([t("thr_1"), t("thr_2", parent: "thr_1", created: 2_000)], extra: ["lanes": [lane("lane_a"), lane("lane_b")]])
        let m = SidebarModel.build(state: s, groups: [])
        let open = SidebarLayout.items(m, selected: "thr_1")
        XCTAssertEqual(open.map(\.id).suffix(4), ["thr_1", "l-thr_1-lane_a", "l-thr_1-lane_b", "thr_2"])
        XCTAssertEqual(SidebarKeyboard.handle(.left, cursor: "l-thr_1-lane_b", items: open), .move("thr_1"))
        XCTAssertEqual(SidebarKeyboard.handle(.left, cursor: "thr_1", items: open), .setLanesFolded("thr_1", true))

        let folded = SidebarLayout.items(m, selected: "thr_1", foldedLanes: ["thr_1", "thr_2"])
        XCTAssertEqual(folded.map(\.id).suffix(2), ["thr_1", "thr_2"])
        XCTAssertEqual(folded.filter(\.lanesFolded).map(\.id), ["thr_1"], "a thread without lanes has nothing folded")
        XCTAssertEqual(folded.last?.box, .bottom)
        XCTAssertEqual(SidebarKeyboard.handle(.right, cursor: "thr_1", items: folded), .setLanesFolded("thr_1", false))
        XCTAssertEqual(SidebarKeyboard.handle(.left, cursor: "thr_1", items: folded), .move("h-prj_1"))
        XCTAssertEqual(SidebarKeyboard.handle(.enter, cursor: "thr_1", items: folded), .openThread("thr_1"))
    }

    // MARK: Triage filter

    func testTriageFilterKeepsMatchesTheirAncestorsAndExpandsGroups() {
        var collapsed = auth
        collapsed.collapsed = true
        let s = state([
            t("thr_1", group: "grp_a"),
            t("thr_2", status: "needs_input", parent: "thr_1", created: 2_000),
            t("thr_3", status: "working"),
            t("thr_4"),
            t("thr_5", status: "done"),
            t("thr_6", project: "prj_2"),
        ], projects: [Fixtures.projectJSON(), Fixtures.projectJSON(id: "prj_2", name: "other")])
        let m = SidebarModel.build(state: s, groups: [collapsed])
        XCTAssertEqual(m.counts, SidebarCounts(input: 1, working: 1, all: 5))

        let input = m.filtered(.input)
        XCTAssertEqual(input.projects.map(\.id), ["prj_1"], "projects with nothing to show are hidden")
        XCTAssertEqual(rows(input.projects[0].groups[0].trees), ["thr_1", "thr_2"], "the waiting fork keeps its root")
        XCTAssertFalse(input.projects[0].groups[0].group.collapsed, "filtering opens collapsed groups")
        XCTAssertTrue(input.projects[0].ungrouped.isEmpty)
        XCTAssertTrue(input.projects[0].done.isEmpty)

        let working = m.filtered(.working)
        XCTAssertTrue(working.projects[0].groups.isEmpty)
        XCTAssertEqual(rows(working.projects[0].ungrouped), ["thr_3"])

        XCTAssertEqual(m.filtered(.all), m)
    }

    // MARK: Layout

    func testSelectedTreeIsBoxedWithItsLanesAndForks() {
        let s = state([t("thr_1", group: "grp_a"), t("thr_2", parent: "thr_1", created: 2_000), t("thr_3", group: "grp_a")])
        let m = SidebarModel.build(state: s, groups: [auth])
        let items = SidebarLayout.items(m, selected: "thr_2")
        let boxed = items.filter { $0.box != nil }.map(\.id)
        XCTAssertEqual(boxed, ["thr_1", "thr_2"])
        XCTAssertEqual(items.first { $0.id == "thr_1" }?.box, .top)
        XCTAssertEqual(items.first { $0.id == "thr_2" }?.box, .bottom)
        XCTAssertEqual(items.first { $0.id == "thr_2" }?.lastInNest, true)
        XCTAssertTrue(items.first { $0.id == "thr_2" }?.selected ?? false)
        XCTAssertEqual(items.first { $0.id == "thr_3" }?.box, nil)
        // The list itself does not know the selection; its items are marked one by one.
        let plain = SidebarLayout.items(m)
        XCTAssertTrue(plain.allSatisfy { $0.box == nil && !$0.selected })
        XCTAssertEqual(plain.map { $0.marked(selected: "thr_2") }, items)
        XCTAssertEqual(plain.map { $0.marked(selected: nil) }, plain)
        XCTAssertTrue(items.filter { $0.id.hasPrefix("thr_") }.allSatisfy { $0.inGroupBody && $0.groupColor == .violet })
    }

    // MARK: Keyboard

    func testArrowsMoveOverHeadersRowsAndLanesSkippingDecorations() {
        let s = state([t("thr_1", group: "grp_a"), t("thr_2", parent: "thr_1", created: 2_000), t("thr_3")])
        let m = SidebarModel.build(state: s, groups: [auth])
        let items = SidebarLayout.items(m, selected: "thr_2")
        let nav = items.filter(SidebarKeyboard.isNavigable).map(\.id)
        XCTAssertEqual(nav, ["h-prj_1", "g-grp_a", "thr_1", "thr_2", "thr_3"], "no gaps, no 'No group' label")
        XCTAssertEqual(SidebarKeyboard.initialCursor(items, selectedThread: "thr_2"), "thr_2")
        XCTAssertEqual(SidebarKeyboard.initialCursor(items, selectedThread: nil), "h-prj_1")
        XCTAssertEqual(SidebarKeyboard.handle(.down, cursor: "thr_2", items: items), .move("thr_3"))
        XCTAssertEqual(SidebarKeyboard.handle(.up, cursor: "thr_2", items: items), .move("thr_1"))
        XCTAssertEqual(SidebarKeyboard.handle(.up, cursor: "h-prj_1", items: items), .none)
        XCTAssertEqual(SidebarKeyboard.handle(.down, cursor: "thr_3", items: items), .none)
        XCTAssertEqual(SidebarKeyboard.handle(.down, cursor: "gone", items: items), .move("h-prj_1"))
    }

    func testLeftRightCollapseExpandAndGoUpToTheHeader() {
        let s = state([t("thr_1", group: "grp_a"), t("thr_3")])
        let m = SidebarModel.build(state: s, groups: [auth])
        let items = SidebarLayout.items(m, selected: nil)
        XCTAssertEqual(SidebarKeyboard.handle(.left, cursor: "g-grp_a", items: items), .setGroupCollapsed("grp_a", true))
        XCTAssertEqual(SidebarKeyboard.handle(.left, cursor: "thr_1", items: items), .move("g-grp_a"))
        XCTAssertEqual(SidebarKeyboard.handle(.left, cursor: "thr_3", items: items), .move("h-prj_1"), "ungrouped → project")
        XCTAssertEqual(SidebarKeyboard.handle(.left, cursor: "h-prj_1", items: items), .setProjectCollapsed("prj_1", true))
        XCTAssertEqual(SidebarKeyboard.handle(.right, cursor: "g-grp_a", items: items), .move("thr_1"))
        XCTAssertEqual(SidebarKeyboard.handle(.right, cursor: "thr_1", items: items), .none)

        var collapsedAuth = auth
        collapsedAuth.collapsed = true
        let folded = SidebarLayout.items(SidebarModel.build(state: s, groups: [collapsedAuth]), selected: nil)
        XCTAssertEqual(SidebarKeyboard.handle(.right, cursor: "g-grp_a", items: folded), .setGroupCollapsed("grp_a", false))
        XCTAssertEqual(SidebarKeyboard.handle(.left, cursor: "g-grp_a", items: folded), .move("h-prj_1"))
        let closedProject = SidebarLayout.items(m, selected: nil, collapsedProjects: ["prj_1"])
        XCTAssertEqual(SidebarKeyboard.handle(.right, cursor: "h-prj_1", items: closedProject), .setProjectCollapsed("prj_1", false))
    }

    func testEnterOpensAndDeleteAsks() {
        let s = state([t("thr_1", group: "grp_a"), t("thr_d", status: "done")])
        let m = SidebarModel.build(state: s, groups: [auth])
        let items = SidebarLayout.items(m, selected: nil)
        XCTAssertEqual(SidebarKeyboard.handle(.enter, cursor: "thr_1", items: items), .openThread("thr_1"))
        XCTAssertEqual(SidebarKeyboard.handle(.enter, cursor: "g-grp_a", items: items), .setGroupCollapsed("grp_a", true))
        XCTAssertEqual(SidebarKeyboard.handle(.enter, cursor: "d-prj_1", items: items), .setDoneExpanded("prj_1", true))
        XCTAssertEqual(SidebarKeyboard.handle(.delete, cursor: "thr_1", items: items), .deleteThread("thr_1"))
        XCTAssertEqual(SidebarKeyboard.handle(.delete, cursor: "g-grp_a", items: items), .deleteGroup("grp_a"))
        XCTAssertEqual(SidebarKeyboard.handle(.delete, cursor: "h-prj_1", items: items), .deleteProject("prj_1"))
        XCTAssertEqual(SidebarKeyboard.handle(.delete, cursor: "d-prj_1", items: items), .none)
        let open = SidebarLayout.items(m, selected: nil, expandedDone: ["prj_1"])
        XCTAssertEqual(SidebarKeyboard.handle(.left, cursor: "thr_d", items: open), .move("d-prj_1"), "a done row goes up to Done")
        XCTAssertEqual(SidebarKeyboard.handle(.left, cursor: "d-prj_1", items: open), .setDoneExpanded("prj_1", false))
    }

    func testRowAccessibilityLabelSaysStatusAndPorts() {
        let s = state([t("thr_1", title: "Fix login", status: "needs_input", extra: ["ports": [5173]])])
        let row = SidebarModel.build(state: s, groups: []).projects[0].ungrouped[0].rows[0]
        let label = SidebarA11y.rowLabel(row, preview: false)
        XCTAssertTrue(label.hasPrefix("Fix login, needs your input"), label)
        XCTAssertTrue(label.contains("port 5173"), label)
    }

    /// The status comes first; the icon is decoration unless the user picked it; where it runs is said last.
    func testRowAccessibilityLabelSaysThePlaceAndOnlyAPickedIcon() {
        func label(_ extra: [String: Any]) -> String {
            let s = state([t("thr_1", title: "Fix login", extra: extra)])
            return SidebarA11y.rowLabel(SidebarModel.build(state: s, groups: []).projects[0].ungrouped[0].rows[0], preview: false)
        }
        XCTAssertEqual(label([:]), "Fix login, idle")
        XCTAssertEqual(label(["icon": ["kind": "game", "setBy": "claude"]]), "Fix login, idle")
        XCTAssertEqual(label(["icon": ["kind": "game", "setBy": "user"]]), "Fix login, idle, icon: Games")
        XCTAssertEqual(label(["ownsWorktree": true, "worktreePath": "/tmp/wt", "branch": "fix/login"]),
                       "Fix login, idle, In its own worktree, on fix/login")
    }

    /// Tabs, the palette and the pickers show what the row shows, forks included.
    func testMarksAreTheRowsIconAndStatus() {
        let s = state([t("thr_1", title: "Fix login", status: "needs_input"), t("thr_2", title: "Notes", kind: "terminal"),
                       t("thr_f", title: "Release", status: "failed", extra: ["parentThreadId": "thr_1"])])
        let m = SidebarModel.build(state: s, groups: [])
        XCTAssertEqual(m.marks, ["thr_1": ThreadMark(icon: .kind(.auth), glyph: .waiting), "thr_2": ThreadMark(icon: .terminal, glyph: .shell),
                                 "thr_f": ThreadMark(icon: .kind(.release), glyph: .failed)])
    }

    func testDrawerTabClicksSelectThenRename() {
        XCTAssertEqual(DrawerText.click(count: 1, editing: false), .select)
        XCTAssertEqual(DrawerText.click(count: 2, editing: false), .rename)
        XCTAssertEqual(DrawerText.click(count: 1, editing: true), .none, "clicks in the open name field stay there")
    }

    func testNoGroupLabelOnlyWhenTheProjectHasGroups() {
        let plain = SidebarModel.build(state: state([t("thr_1")]), groups: [])
        XCTAssertFalse(SidebarLayout.items(plain, selected: nil).contains { if case .noGroup = $0.kind { true } else { false } })
        let grouped = SidebarModel.build(state: state([t("thr_1")]), groups: [auth])
        XCTAssertTrue(SidebarLayout.items(grouped, selected: nil).contains { if case .noGroup = $0.kind { true } else { false } })
    }

    func testCollapsedProjectShowsOnlyItsHeader() {
        let m = SidebarModel.build(state: state([t("thr_1")]), groups: [])
        let items = SidebarLayout.items(m, selected: nil, collapsedProjects: ["prj_1"])
        XCTAssertEqual(items.map(\.id), ["h-prj_1"])
    }

    func testProjectHeaderMonogramAndDistribution() {
        XCTAssertEqual(SidebarModel.monogram("acme-ws"), "AC")
        XCTAssertEqual(SidebarModel.monogram("pit-wall"), "PW")
        XCTAssertEqual(SidebarModel.monogram("shop"), "SH")
        let s = state([t("thr_1", status: "needs_input"), t("thr_2", status: "working"), t("thr_3", status: "failed"), t("thr_4")])
        let d = SidebarModel.build(state: s, groups: []).projects[0].distribution
        XCTAssertEqual(d, SidebarDistribution(waiting: 1, working: 1, failed: 1, total: 4))
    }

    func testCompactTimes() {
        XCTAssertEqual(SidebarTime.elapsed(48), "48s")
        XCTAssertEqual(SidebarTime.elapsed(134), "2m14s")
        XCTAssertEqual(SidebarTime.elapsed(3900), "1h05m")
        XCTAssertEqual([nil, 48, 200, 3900].map(SidebarTime.working), ["Working", "Working", "Working 3m", "Working 1h 5m"])
        let now = Date(timeIntervalSince1970: 10_000)
        XCTAssertEqual(SidebarTime.ago(10_000_000 - 480_000, now: now), "8m")
        XCTAssertEqual(SidebarTime.ago(10_000_000 - 7_200_000, now: now), "2h")
    }

    // MARK: Store

    func testStoreLoadsGroupsAppliesGroupEventsAndKeepsTheSidebarMemoised() {
        let api = FakeAPI()
        var json = Fixtures.stateJSON(threads: [t("thr_1", group: "grp_a")])
        json["groups"] = [["id": "grp_a", "projectId": "prj_1", "name": "Auth", "color": "ultraviolet", "order": 0,
                           "collapsed": false, "createdAt": 1]]
        let store = MacStore(api: api)
        store.load(try! WireCompat.decodeSnapshot(Fixtures.data(json)))
        XCTAssertEqual(store.groups.first?.color, .gray, "an unknown colour from a newer daemon is gray, not a failed snapshot")
        XCTAssertEqual(store.sidebar.projects[0].groups[0].trees.count, 1)

        // Events that cannot change the sidebar leave it untouched (no re-render).
        let before = store.sidebar
        store.apply(.statusline(Fixtures.decode(Statusline.self, ["threadId": "thr_1", "updatedAt": 1, "model": "Opus", "raw": [String: Any]()])))
        XCTAssertEqual(store.sidebar, before)

        let ev = WireCompat.decodeMacEvent(Fixtures.event("group.updated", payload: ["group": [
            "id": "grp_a", "projectId": "prj_1", "name": "Auth renew", "color": "teal", "order": 0, "collapsed": true, "createdAt": 1]]))
        guard case .groupUpserted(let g)? = ev else { return XCTFail("group.updated decodes to a Mac event") }
        store.apply(ev!)
        XCTAssertEqual(g.name, "Auth renew")
        XCTAssertEqual(store.sidebar.projects[0].groups[0].group.collapsed, true)
        XCTAssertEqual(store.sidebar.threadColors["thr_1"], .teal)

        store.apply(WireCompat.decodeMacEvent(Fixtures.event("group.deleted", payload: ["groupId": "grp_a", "projectId": "prj_1"]))!)
        XCTAssertTrue(store.groups.isEmpty)
        XCTAssertTrue(store.sidebar.projects[0].groups.isEmpty)
    }

    func testStoreGroupCommands() async {
        let api = FakeAPI()
        let store = MacStore(api: api)
        var json = Fixtures.stateJSON(threads: [t("thr_1")])
        json["groups"] = [["id": "grp_a", "projectId": "prj_1", "name": "Auth", "color": "violet", "order": 0, "collapsed": false, "createdAt": 1],
                          ["id": "grp_b", "projectId": "prj_1", "name": "Bugs", "color": "pink", "order": 1, "collapsed": false, "createdAt": 2]]
        store.load(try! WireCompat.decodeSnapshot(Fixtures.data(json)))

        // Name taken (any case): refused here, nothing sent.
        let dup = await store.createGroup(projectId: "prj_1", name: "  auth ")
        XCTAssertNil(dup)
        XCTAssertFalse(api.calls.contains { $0.hasPrefix("createGroup") })
        XCTAssertNotNil(store.toast)

        _ = await store.createGroup(projectId: "prj_1", name: "Release 2.14")
        XCTAssertEqual(api.calls.last, "createGroup prj_1 Release 2.14 -")
        XCTAssertTrue(store.groups.contains { $0.name == "Release 2.14" })

        // Collapse applies at once; a failed PATCH puts it back.
        api.groupResult = nil
        await store.setGroupCollapsed("grp_a", true)
        XCTAssertEqual(api.calls.last, "updateGroup grp_a name=- color=- order=- collapsed=true")
        XCTAssertEqual(store.group("grp_a")?.collapsed, false, "rolled back after the 404")

        api.groupResult = GroupInfo(id: "grp_b", projectId: "prj_1", name: "Bugs", color: .pink, order: 0)
        await store.moveGroup("grp_b", to: 0)
        XCTAssertEqual(api.calls.last, "updateGroup grp_b name=- color=- order=0 collapsed=-")
        XCTAssertEqual(store.groups(inProject: "prj_1").first?.id, "grp_b")

        _ = await store.moveThread("thr_1", toGroup: "grp_a")
        XCTAssertEqual(api.calls.last, "setThreadGroup thr_1 grp_a")
        await store.deleteGroup("grp_a")
        XCTAssertEqual(api.calls.last, "deleteGroup grp_a")
        XCTAssertNil(store.group("grp_a"))
    }

    func testUngroupSendsAnExplicitNull() throws {
        let data = try JSONEncoder().encode(MacThreadGroupBody(groupId: nil))
        XCTAssertEqual(String(data: data, encoding: .utf8), #"{"groupId":null}"#)
    }

    func testGroupRules() {
        let groups = [auth, bugs]
        XCTAssertNil(GroupRules.cleanName("   "))
        XCTAssertNil(GroupRules.cleanName(String(repeating: "x", count: 101)))
        XCTAssertEqual(GroupRules.cleanName(" Sprint 47 \n"), "Sprint 47")
        XCTAssertEqual(GroupRules.defaultColor(projectId: "prj_1", in: groups), .teal)
        XCTAssertEqual(GroupRules.nextName(projectId: "prj_1", in: groups), "New Group")
        let moved = GroupRules.reordered(groups, moving: "grp_b", to: 0).sorted { $0.order < $1.order }.map(\.id)
        XCTAssertEqual(moved, ["grp_b", "grp_a"])
    }

    func testBuildingAThousandThreadsIsFast() {
        var threads: [[String: Any]] = []
        for i in 0..<1000 {
            threads.append(t(String(format: "thr_%04d", i), status: i % 17 == 0 ? "needs_input" : i % 5 == 0 ? "working" : "idle",
                             group: i % 3 == 0 ? "grp_a" : i % 3 == 1 ? "grp_b" : nil,
                             parent: i % 10 == 9 ? String(format: "thr_%04d", i - 1) : nil, created: i))
        }
        let s = state(threads)
        let start = Date()
        var m = SidebarModel()
        for _ in 0..<10 { m = SidebarModel.build(state: s, groups: [auth, bugs]) }
        let items = SidebarLayout.items(m.filtered(.all), selected: "thr_0500")
        let perBuild = Date().timeIntervalSince(start) / 10
        XCTAssertEqual(m.counts.all, 1000)
        XCTAssertGreaterThan(items.count, 900)
        XCTAssertLessThan(perBuild, 0.1, "one rebuild of 1000 threads stays well under a frame budget × a few")
    }
}

/// Child terminals (§11) in delete previews and the drawer's close confirmation.
@MainActor
final class ChildTerminalTextTests: XCTestCase {
    private func plan(_ title: String, running: Bool = true, command: String? = nil, ports: [Int] = []) -> DeleteTerminalPlan {
        DeleteTerminalPlan(command: command, ports: ports, running: running, terminalID: "trm_\(title)", title: title)
    }

    func testDeletePreviewListsTerminalsAndWhatStops() {
        let lines = DeletePreviewText.terminalLines([
            plan("dev", command: "pnpm dev", ports: [5173]),
            plan("zsh"),
            plan("old", running: false),
        ]).map(\.text)
        XCTAssertEqual(lines, [
            "Stops pnpm dev (port 5173) in the terminal “dev”.",
            "Closes the terminal “zsh”.",
            "Removes the ended terminal “old”.",
        ])
        XCTAssertTrue(DeletePreviewText.terminalLines(nil).isEmpty)
    }

    func testDrawerAsksBeforeClosingOnlyWhileAJobRuns() {
        func term(command: String?, ports: [Int] = [], exited: Bool? = nil) -> AuxTerminal {
            var j: [String: Any] = ["id": "trm_1", "threadId": "thr_1", "title": "t", "cwd": "/tmp", "ports": ports, "createdAt": 1]
            if let command { j["command"] = command }
            if let exited { j["exited"] = exited }
            return Fixtures.decode(AuxTerminal.self, j)
        }
        XCTAssertEqual(DrawerText.runningJob(term(command: "pnpm dev", ports: [5173, 5174])), "pnpm dev (ports 5173, 5174)")
        XCTAssertEqual(DrawerText.runningJob(term(command: "vitest --watch")), "vitest --watch")
        XCTAssertNil(DrawerText.runningJob(term(command: nil)), "at the prompt: close without asking")
        XCTAssertNil(DrawerText.runningJob(term(command: "pnpm dev", exited: true)))
    }

    func testStoreTerminalCommandsAndMembership() async {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        api.terminalResult = Fixtures.decode(AuxTerminal.self, ["id": "trm_9", "threadId": "thr_1", "title": "zsh", "cwd": "/tmp",
                                                                 "ports": [], "createdAt": 5])
        let t = await store.createTerminal(threadId: "thr_1")
        XCTAssertEqual(t?.id, "trm_9")
        XCTAssertEqual(store.terminals(forThread: "thr_1").map(\.id), ["trm_9"])
        XCTAssertTrue(store.membership.terminals.contains("trm_9"))
        await store.deleteTerminal("trm_9")
        XCTAssertEqual(api.calls.last, "deleteTerminal trm_9")
        XCTAssertTrue(store.terminals(forThread: "thr_1").isEmpty)
        XCTAssertFalse(store.membership.terminals.contains("trm_9"))

        // Unmanaged thread: 409 is explained, not a raw error.
        api.terminalResult = nil
        let none = await store.createTerminal(threadId: "thr_1")
        XCTAssertNil(none)
        XCTAssertTrue(store.toast?.message.contains("outside \(Brand.name)") ?? false)
    }

    func testDrawerStateFollowsTheThreadsTerminals() async {
        let api = FakeAPI()
        api.terminalResult = Fixtures.decode(AuxTerminal.self, ["id": "trm_9", "threadId": "thr_1", "title": "zsh", "cwd": "/tmp",
                                                                 "ports": [], "createdAt": 5])
        let defaults = scratchDefaults()
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        func make() -> AppModel {
            AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, bundled: nil, defaults: defaults),
                     defaults: defaults)
        }
        let model = make()
        model.store.load(api.snapshot)
        model.openDrawer("thr_1")
        XCTAssertTrue(model.isDrawerOpen("thr_1"))
        for _ in 0..<50 where model.store.terminals(forThread: "thr_1").isEmpty { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(model.drawerTerminal("thr_1")?.id, "trm_9", "opening an empty drawer makes its first terminal")
        model.drawerHeight = 333
        let again = make()
        XCTAssertEqual(again.drawerHeight, 333, "the drawer height is remembered")
        model.hideDrawer("thr_1")
        XCTAssertFalse(model.isDrawerOpen("thr_1"))
    }
}
