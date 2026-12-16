import XCTest
@testable import Ccx

/// Worktrees no thread works in (Claude's own, a tool's, made by hand) are folded under one "Worktrees" header so they
/// do not push the threads down; a click on one shows it in the detail instead of doing nothing.
@MainActor
final class WorktreeSidebarTests: XCTestCase {
    private func wt(_ name: String, dirty: Bool = false, threads: [String] = []) -> ProjectWorktree {
        ProjectWorktree(branch: "fix/\(name)", dirty: dirty, head: String(repeating: "a", count: 40), ownedByCcx: false,
                        path: "/src/shop/.claude/worktrees/\(name)", projectID: "prj_1", threadIDS: threads)
    }

    private func model(_ worktrees: [ProjectWorktree]) -> SidebarModel {
        let s = Fixtures.stateJSON(projects: [Fixtures.projectJSON()],
                                   threads: [Fixtures.threadJSON(id: "thr_1", project: "prj_1", title: "fix cart")])
        let state = DaemonState(snapshot: try! WireCompat.decodeSnapshot(Fixtures.data(s)))
        return SidebarModel.build(state: state, groups: [], worktrees: ["prj_1": worktrees])
    }

    private func worktreeNames(_ items: [SidebarItem]) -> [String] {
        items.compactMap { if case .worktree(let w) = $0.kind { w.name } else { nil } }
    }

    func testIdleWorktreesAreFoldedUnderOneHeaderByDefault() {
        let m = model([wt("a"), wt("b", dirty: true), wt("c", dirty: true), wt("busy", threads: ["thr_1"])])
        let items = SidebarLayout.items(m, selected: nil)
        let header = items.first { if case .worktrees = $0.kind { true } else { false } }
        guard case .worktrees("prj_1", 3, 2, false)? = header?.kind else {
            return XCTFail("one folded header counting the 3 idle worktrees, 2 with changes: \(String(describing: header?.kind))")
        }
        XCTAssertTrue(worktreeNames(items).isEmpty, "folded: no worktree rows")
        XCTAssertTrue(items.contains { $0.id == "thr_1" }, "threads are still there")
    }

    func testOpenHeaderListsWorktreesWithChangesFirst() {
        let m = model([wt("a"), wt("b", dirty: true), wt("c"), wt("d", dirty: true)])
        let items = SidebarLayout.items(m, selected: nil, expandedWorktrees: ["prj_1"])
        XCTAssertEqual(worktreeNames(items), ["b", "d", "a", "c"])
        guard case .worktrees(_, 4, 2, true)? = items.first(where: { $0.id == "wh-prj_1" })?.kind else {
            return XCTFail("open header")
        }
    }

    func testNoIdleWorktreeNoHeader() {
        let items = SidebarLayout.items(model([wt("busy", threads: ["thr_1"])]), selected: nil, expandedWorktrees: ["prj_1"])
        XCTAssertFalse(items.contains { $0.id == "wh-prj_1" })
    }

    func testKeyboardFoldsAndUnfoldsTheHeader() {
        let m = model([wt("a")])
        let closed = SidebarLayout.items(m, selected: nil)
        XCTAssertEqual(SidebarKeyboard.handle(.right, cursor: "wh-prj_1", items: closed), .setWorktreesExpanded("prj_1", true))
        XCTAssertEqual(SidebarKeyboard.handle(.enter, cursor: "wh-prj_1", items: closed), .setWorktreesExpanded("prj_1", true))
        let open = SidebarLayout.items(m, selected: nil, expandedWorktrees: ["prj_1"])
        XCTAssertEqual(SidebarKeyboard.handle(.left, cursor: "wh-prj_1", items: open), .setWorktreesExpanded("prj_1", false))
    }

    func testFoldStateIsRememberedAndAWorktreeClickShowsIt() {
        let defaults = scratchDefaults()
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47997"])
        let api = FakeAPI()
        func make() -> AppModel {
            AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, bundled: nil, defaults: defaults),
                     defaults: defaults)
        }
        let model = make()
        XCTAssertTrue(model.expandedWorktrees.isEmpty, "folded by default")
        model.toggleWorktrees("prj_1")
        XCTAssertEqual(make().expandedWorktrees, ["prj_1"], "remembered across launches")
        model.toggleWorktrees("prj_1")
        XCTAssertTrue(model.expandedWorktrees.isEmpty)

        model.projectLanding = "prj_1"
        model.showWorktree("/src/shop/.claude/worktrees/a", projectId: "prj_1")
        XCTAssertEqual(model.worktreeLanding, "/src/shop/.claude/worktrees/a")
        XCTAssertNil(model.projectLanding, "one landing at a time")
        model.projectLanding = "prj_1"
        XCTAssertNil(model.worktreeLanding)
    }

    // MARK: Workspaces

    /// A plain folder of repos: its child repos' worktrees no thread claimed (lanes) fold under the same header.
    private func workspace(lanes: [(repo: String, dirty: Bool)]) -> SidebarModel {
        var project = Fixtures.projectJSON(name: "desk")
        project["kind"] = "workspace"
        var s = Fixtures.stateJSON(projects: [project], threads: [])
        s["lanes"] = lanes.enumerated().map { i, l in
            ["id": "lane_\(i)", "projectId": "prj_1", "repo": "/src/\(l.repo)", "branch": "fix/\(i)",
             "head": String(repeating: "b", count: 40), "dirty": l.dirty,
             "worktreePath": "/src/\(l.repo)/.claude/worktrees/\(i)"] as [String: Any]
        }
        let state = DaemonState(snapshot: try! WireCompat.decodeSnapshot(Fixtures.data(s)))
        return SidebarModel.build(state: state, groups: [], worktrees: [:])
    }

    private func laneIds(_ items: [SidebarItem]) -> [String] {
        items.compactMap { if case .freeLane(let l) = $0.kind { l.id } else { nil } }
    }

    func testWorkspaceLanesFoldUnderTheWorktreesHeader() {
        let m = workspace(lanes: [("api", false), ("web", true), ("web", false)])
        let closed = SidebarLayout.items(m, selected: nil)
        guard case .worktrees("prj_1", 3, 1, false)? = closed.first(where: { $0.id == "wh-prj_1" })?.kind else {
            return XCTFail("one folded header counting 3 lanes, 1 with changes")
        }
        XCTAssertTrue(laneIds(closed).isEmpty, "folded: no lane rows")

        let open = SidebarLayout.items(m, selected: nil, expandedWorktrees: ["prj_1"])
        XCTAssertEqual(laneIds(open), ["lane_1", "lane_0", "lane_2"], "changes first, then by repo")
        XCTAssertEqual(SidebarKeyboard.handle(.left, cursor: "fl-lane_0", items: open), .move("wh-prj_1"),
                       "← from a lane goes to its header")
    }
}
