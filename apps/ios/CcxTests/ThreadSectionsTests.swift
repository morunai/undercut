import Foundation
import Testing
@testable import Ccx

@Suite("Thread groups: sections, triage filter, Done")
struct ThreadSectionsTests {
    private let base = Date(timeIntervalSince1970: 1_800_000_000)

    private func thread(_ id: String, _ status: ThreadStatus = .idle, group: String? = nil, parent: String? = nil,
                        updated: TimeInterval = 0, trust: Bool? = nil) -> CcxThread {
        Make.thread(id: id, project: "p", title: id, kind: parent == nil ? .issue : .fork, status: status,
                    createdAt: base.epochMs, updatedAt: base.addingTimeInterval(updated).epochMs, parent: parent,
                    branch: id, awaitingTrust: trust, groupId: group)
    }

    private func group(_ id: String, order: Int, collapsed: Bool = false, color: ThreadGroupColor = .violet) -> ThreadGroup {
        ThreadGroup(collapsed: collapsed, color: color, createdAt: base.epochMs, id: id, name: id.capitalized, order: order,
                    projectID: "p")
    }

    @Test func groupsByOrderThenNoGroupThenDone() {
        let sections = ThreadSections.build(
            threads: [thread("a", group: "g2"), thread("b", group: "g1"), thread("c"), thread("d", .done, group: "g1")],
            groups: [group("g2", order: 1), group("g1", order: 0)])
        #expect(sections.map(\.kind) == [.group("g1"), .group("g2"), .ungrouped, .done])
        #expect(sections.map { $0.rows.map(\.id) } == [["b"], ["a"], ["c"], ["d"]])
    }

    @Test func doneIsDerivedFromStatusAndFoldedByDefault() {
        let threads = [thread("live", group: "g"), thread("finished", .done, group: "g"), thread("old", .done)]
        let folded = ThreadSections.build(threads: threads, groups: [group("g", order: 0)])
        let done = try! #require(folded.first { $0.kind == .done })
        #expect(done.count == 2)
        #expect(done.collapsed)
        #expect(done.visibleRows.isEmpty)
        #expect(folded.first { $0.kind == .group("g") }?.rows.map(\.id) == ["live"])
        let open = ThreadSections.build(threads: threads, groups: [group("g", order: 0)], doneExpanded: true)
        #expect(open.first { $0.kind == .done }?.visibleRows.map(\.id).sorted() == ["finished", "old"])
    }

    /// As on the Mac: a tree is Done once all of it is.
    @Test func aTreeIsDoneOnlyWhenAllOfItIs() {
        let g = [group("g", order: 0)]
        let open = ThreadSections.build(threads: [thread("r", .done, group: "g"), thread("f", parent: "r")], groups: g)
        #expect(!open.contains { $0.kind == .done })
        #expect(open.first { $0.kind == .group("g") }?.rows.map(\.id) == ["r", "f"])
        #expect(open.first { $0.kind == .group("g") }?.rows.map(\.depth) == [0, 1])
        let doneFork = ThreadSections.build(threads: [thread("r", group: "g"), thread("f", .done, parent: "r")], groups: g)
        #expect(doneFork.first { $0.kind == .group("g") }?.rows.map(\.id) == ["r", "f"])
        let all = ThreadSections.build(threads: [thread("r", .done, group: "g"), thread("f", .done, parent: "r")], groups: g,
                                       doneExpanded: true)
        #expect(all.first { $0.kind == .done }?.rows.map(\.id) == ["r", "f"])
    }

    @Test func noDoneOrNoGroupSectionWhenEmptyButEmptyGroupsShow() {
        let sections = ThreadSections.build(threads: [thread("a", group: "g")], groups: [group("g", order: 0), group("empty", order: 1)])
        #expect(sections.map(\.kind) == [.group("g"), .group("empty")])
        #expect(sections[1].count == 0)
    }

    @Test func collapsedGroupStillShowsItsWaitingThreadsInline() {
        let threads = [
            thread("busy", .working, group: "bug", updated: 50),
            thread("asks", .needsInput, group: "bug", updated: 10),
            thread("trust", .idle, group: "bug", updated: 30, trust: true),
            thread("idle", group: "bug", updated: 40),
        ]
        let s = ThreadSections.build(threads: threads, groups: [group("bug", order: 0, collapsed: true)])[0]
        #expect(s.collapsed)
        #expect(s.count == 4)
        #expect(s.visibleRows.map(\.id) == ["trust", "asks"], "newest first, flat")
        #expect(s.visibleRows.allSatisfy { $0.depth == 0 })
        #expect(s.needsInput == 2)
        #expect(s.working == 1)
    }

    @Test func collapsedGroupWithNothingWaitingShowsNoRows() {
        let s = ThreadSections.build(threads: [thread("busy", .working, group: "g")],
                                     groups: [group("g", order: 0, collapsed: true)])[0]
        #expect(s.visibleRows.isEmpty)
        #expect(s.working == 1)
    }

    @Test func expandedGroupListsItsTreeWithWaitingFirst() {
        let threads = [
            thread("root", .working, group: "g", updated: 100),
            thread("fork", parent: "root", updated: 5),
            thread("asks", .needsInput, group: "g", updated: 1),
        ]
        let s = ThreadSections.build(threads: threads, groups: [group("g", order: 0)])[0]
        #expect(s.rows.map(\.id) == ["asks", "root", "fork"])
        #expect(s.rows.map(\.depth) == [0, 0, 1])
        #expect(s.waiting.isEmpty)
    }

    @Test func forksFollowTheirRootsGroup() {
        // The fork's own groupId lags (an event still on its way): it shows under its root anyway.
        let threads = [thread("root", group: "auth"), thread("fork", group: "bug", parent: "root"), thread("loose", group: "gone")]
        let sections = ThreadSections.build(threads: threads, groups: [group("auth", order: 0), group("bug", order: 1)])
        #expect(sections.first { $0.kind == .group("auth") }?.rows.map(\.id) == ["root", "fork"])
        #expect(sections.first { $0.kind == .group("bug") }?.count == 0)
        #expect(sections.first { $0.kind == .ungrouped }?.rows.map(\.id) == ["loose"], "an unknown group means no group")
    }

    @Test func filtersShowOnlyMatchingThreadsUnfolded() {
        let threads = [
            thread("w1", .working, group: "bug"), thread("asks", .needsInput, group: "bug"),
            thread("w2", .working), thread("idle", group: "sprint"), thread("done", .done),
        ]
        let groups = [group("bug", order: 0, collapsed: true), group("sprint", order: 1)]
        let input = ThreadSections.build(threads: threads, groups: groups, filter: .input)
        #expect(input.map(\.kind) == [.group("bug")])
        #expect(input[0].collapsed == false)
        #expect(input[0].visibleRows.map(\.id) == ["asks"])
        let working = ThreadSections.build(threads: threads, groups: groups, filter: .working)
        #expect(working.map(\.kind) == [.group("bug"), .ungrouped])
        #expect(working.flatMap { $0.visibleRows.map(\.id) }.sorted() == ["w1", "w2"])
        let counts = ThreadSections.counts(threads)
        #expect(counts == ThreadSections.Counts(input: 1, working: 2, all: 5))
    }

    @Test func aThreadWaitingForTrustCountsAsInputNotWorking() {
        let t = thread("t", .working, trust: true)
        #expect(ThreadFilter.input.matches(t))
        #expect(!ThreadFilter.working.matches(t))
    }

    @Test func whatAWaitingThreadWants() {
        let t = thread("t", .needsInput)
        let edit = Make.permission(id: "p1", thread: "t", tool: "Edit", input: [:], summary: "x", createdAt: 0)
        #expect(ThreadSections.wants(t, permission: edit) == "wants Edit")
        #expect(ThreadSections.wants(t, permission: nil) == "asks a question")
        #expect(ThreadSections.wants(thread("u", trust: true), permission: nil) == "trust this folder")
    }

    @Test func defaultColourIsTheFirstUnusedOne() {
        #expect(ThreadSections.defaultColor(existing: []) == .violet)
        #expect(ThreadSections.defaultColor(existing: [group("a", order: 0, color: .violet), group("b", order: 1, color: .teal)]) == .pink)
    }

    @Test func groupNamesAreUniqueIgnoringCase() {
        let existing = [group("auth", order: 0)]  // name "Auth"
        #expect(ThreadSections.nameProblem("  ", existing: existing) != nil)
        #expect(ThreadSections.nameProblem("AUTH", existing: existing) != nil)
        #expect(ThreadSections.nameProblem("auth", existing: existing, except: "auth") == nil, "renaming itself")
        #expect(ThreadSections.nameProblem("Release 2.14", existing: existing) == nil)
        #expect(ThreadSections.nameProblem(String(repeating: "x", count: 101), existing: []) != nil)
    }

    @Test func groupEventsUpdateTheState() {
        var state = DaemonState()
        let g = group("g", order: 0)
        state.apply(.groupUpserted(g))
        state.apply(.groupUpserted(g.patched(["collapsed": .bool(true)])))
        #expect(state.groups.count == 1)
        #expect(state.group("g")?.collapsed == true)
        state.apply(.groupRemoved(groupId: "g"))
        #expect(state.groups.isEmpty)
    }

    @Test func eventDecodingCoversGroupEvents() throws {
        let json = """
        {"seq": 3, "ts": 1, "type": "group.updated", "payload": {"group": {"id": "g", "projectId": "p", "name": "Auth",
         "color": "teal", "order": 0, "collapsed": true, "createdAt": 1}}}
        """
        let event = try JSONDecoder().decode(Event.self, from: Data(json.utf8))
        guard case .groupUpserted(let g)? = DaemonEvent(event: event) else { Issue.record("not decoded"); return }
        #expect(g.color == .teal && g.collapsed)
        let deleted = try JSONDecoder().decode(Event.self, from: Data("""
        {"seq": 4, "ts": 1, "type": "group.deleted", "payload": {"groupId": "g", "projectId": "p"}}
        """.utf8))
        guard case .groupRemoved(let id)? = DaemonEvent(event: deleted) else { Issue.record("not decoded"); return }
        #expect(id == "g")
    }

    @Test func ungroupSendsAnExplicitNull() throws {
        let body = String(data: try JSONEncoder().encode(ThreadGroupBody(groupId: nil)), encoding: .utf8)
        #expect(body == #"{"groupId":null}"#)
        let request = CreateThreadRequest.make(projectId: "p", kind: .task, worktree: false, branch: nil, groupId: "g")
        #expect(request.groupID == "g")
    }
}

@Suite("Thread groups: mock daemon and store")
@MainActor
struct ThreadGroupStoreTests {
    typealias S = MockFixture.Acme

    private func client() -> MockDaemonClient {
        var fixture = MockFixture.standard()
        MockFixture.addAcme(to: &fixture.state, now: .now)
        return MockDaemonClient(fixture: fixture, options: .init(script: .none))
    }

    @Test func acmeFixtureHasTheMockupsShape() async {
        let state = await client().currentState
        let sections = ThreadSections.build(threads: state.threads(inProject: S.project), groups: state.groups(inProject: S.project))
        #expect(sections.compactMap { $0.group?.name } == ["Auth renew", "Bugs on staging", "Sprint 47"])
        let bug = sections[1]
        #expect(bug.collapsed)
        #expect(bug.visibleRows.map(\.id) == [S.embedDialog])
        #expect(state.pendingPermission(forThread: S.embedDialog)?.toolName == "Edit")
        #expect(sections.last?.kind == .done && sections.last?.collapsed == true)
        #expect(state.thread(S.devServer)?.ports == [5173])
    }

    @Test func movingAForkMovesItsWholeTree() async throws {
        let c = client()
        try await c.setThreadGroup(threadId: S.sessionCookie, groupId: S.sprint)
        let state = await c.currentState
        #expect(state.thread(S.unifyLogin)?.groupID == S.sprint)
        #expect(state.thread(S.sessionCookie)?.groupID == S.sprint)
        try await c.setThreadGroup(threadId: S.unifyLogin, groupId: nil)
        #expect(await c.currentState.thread(S.sessionCookie)?.groupID == nil)
    }

    @Test func aForkStartsInItsRootsGroup() async throws {
        let fork = try await client().forkThread(threadId: S.unifyLogin)
        #expect(fork.groupID == S.auth)
    }

    @Test func deletingAGroupUngroupsItsThreadsAndClosesTheGap() async throws {
        let c = client()
        let response = try await c.deleteGroup(groupId: S.auth)
        #expect(Set(response.threadIDS).contains(S.unifyLogin))
        let state = await c.currentState
        #expect(state.thread(S.unifyLogin)?.groupID == nil)
        #expect(state.thread(S.unifyLogin) != nil)
        #expect(state.groups(inProject: S.project).map(\.order) == [0, 1])
        #expect(state.groups(inProject: S.project).map(\.name) == ["Bugs on staging", "Sprint 47"])
    }

    @Test func reorderingShiftsTheOthers() async throws {
        let c = client()
        _ = try await c.updateGroup(groupId: S.sprint, UpdateGroupRequest(collapsed: nil, color: nil, name: nil, order: 0))
        #expect(await c.currentState.groups(inProject: S.project).map(\.name) == ["Sprint 47", "Auth renew", "Bugs on staging"])
    }

    @Test func duplicateNamesAreRefused() async {
        await #expect(throws: DaemonClientError.self) {
            _ = try await client().createGroup(projectId: S.project, name: "bugs on staging", color: nil)
        }
    }

    @Test func storeCollapsesAtOnceAndStoresItOnTheDaemon() async throws {
        let c = client()
        let store = AppStore(client: c, autoReconnect: false)
        Task { await store.run() }
        for _ in 0..<100 where store.state.groups.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        await store.setGroupCollapsed(S.auth, true)
        #expect(store.state.group(S.auth)?.collapsed == true)
        #expect(await c.currentState.group(S.auth)?.collapsed == true)
        #expect(await c.groupUpdates[S.auth]?.last?.collapsed == true)
        let group = await store.createGroup(projectId: S.project, name: "Release 2.14", color: nil)
        #expect(group?.color == .blue, "violet, pink and teal are taken")
        #expect(group?.order == 3)
        let id = await store.createThread(projectId: S.project, kind: .task, groupId: group?.id)
        #expect(store.state.thread(try #require(id))?.groupID == group?.id)
        store.stop()
    }
}
