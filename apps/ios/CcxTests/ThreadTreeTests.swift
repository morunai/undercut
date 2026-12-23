import Foundation
import Testing
@testable import Ccx

@Suite("ThreadTree ordering")
struct ThreadTreeTests {
    private let base = Date(timeIntervalSince1970: 1_800_000_000)

    private func thread(_ id: String, _ status: ThreadStatus = .idle, parent: String? = nil, updated: TimeInterval = 0,
                        created: TimeInterval = 0, pinned: Bool = false, project: String = "p") -> CcxThread {
        Make.thread(id: id, project: project, title: id, kind: parent == nil ? .issue : .fork, status: status,
                    createdAt: base.addingTimeInterval(created).epochMs, updatedAt: base.addingTimeInterval(updated).epochMs,
                    parent: parent, branch: id, pinned: pinned)
    }

    /// As on the Mac: pinned, then newest created. Work does not move a row.
    @Test func pinnedThenNewestCreatedFirst() {
        let rows = ThreadTree.rows(for: [thread("a", updated: 100, created: 1), thread("b", updated: 1, created: 2),
                                         thread("c", created: 0, pinned: true)])
        #expect(rows.map(\.id) == ["c", "b", "a"])
        #expect(rows.allSatisfy { $0.depth == 0 })
        let busier = ThreadTree.rows(for: [thread("a", .working, updated: 900, created: 1), thread("b", updated: 1, created: 2),
                                           thread("c", created: 0, pinned: true)])
        #expect(busier.map(\.id) == ["c", "b", "a"])
    }

    @Test func forksOldestFirstUnderTheirParent() {
        let rows = ThreadTree.rows(for: [thread("root"), thread("late", parent: "root", updated: 1, created: 20),
                                         thread("early", parent: "root", updated: 90, created: 10)])
        #expect(rows.map(\.id) == ["root", "early", "late"])
    }

    @Test func needsInputFloatsToTop() {
        let rows = ThreadTree.rows(for: [
            thread("working", .working, updated: 100),
            thread("waiting", .needsInput, updated: 1),
            thread("done", .done, updated: 50),
        ])
        #expect(rows.map(\.id) == ["waiting", "working", "done"])
    }

    @Test func forksNestUnderParentWithDepth() {
        let rows = ThreadTree.rows(for: [
            thread("fork-a", parent: "root", updated: 20),
            thread("root", updated: 0),
            thread("fork-a-1", parent: "fork-a", updated: 5),
            thread("other", updated: 10, created: 10),
        ])
        #expect(rows.map(\.id) == ["other", "root", "fork-a", "fork-a-1"])
        #expect(rows.map(\.depth) == [0, 0, 1, 2])
        #expect(rows.map(\.isFork) == [false, false, true, true])
    }

    @Test func forkNeedingInputLiftsItsAncestorButStaysNested() {
        let rows = ThreadTree.rows(for: [
            thread("busy", .working, updated: 100),
            thread("root", .idle, updated: 0),
            thread("fork-idle", .idle, parent: "root", updated: 50),
            thread("fork-waiting", .needsInput, parent: "root", updated: 1),
        ])
        #expect(rows.map(\.id) == ["root", "fork-waiting", "fork-idle", "busy"])
        #expect(rows.first?.subtreeNeedsInput == true)
        #expect(rows.first { $0.id == "fork-waiting" }?.depth == 1)
        #expect(rows.first { $0.id == "busy" }?.subtreeNeedsInput == false)
    }

    @Test func orphanForkBecomesRoot() {
        let rows = ThreadTree.rows(for: [thread("fork", parent: "deleted")])
        #expect(rows.map(\.id) == ["fork"])
        #expect(rows[0].depth == 0)
    }

    @Test func parentCycleDoesNotHangOrDropThreads() {
        let rows = ThreadTree.rows(for: [thread("a", parent: "b"), thread("b", parent: "a"), thread("c")])
        #expect(Set(rows.map(\.id)) == ["a", "b", "c"])
        #expect(rows.count == 3)
    }

    @Test func mockFixtureProjectTree() {
        let state = MockFixture.standard(now: base).state
        let rows = ThreadTree.rows(for: state.threads(inProject: MockFixture.IDs.undercut))
        typealias I = MockFixture.IDs
        // The recovery thread has a fork that needs input, so it leads, with that fork first beneath it.
        #expect(rows.prefix(3).map(\.id) == [I.recovery, I.lazyResumeFork, I.launchdFork])
        #expect(rows.prefix(3).map(\.depth) == [0, 1, 1])
    }
}

@Suite("Design tokens")
struct DesignTokenTests {
    @Test func everyProtocolStatusMapsToTheSharedStatusMap() {
        #expect(ThreadStatus.needsInput.ccxStatus == .needsInput)
        #expect(ThreadStatus.dormant.ccxStatus == .idle)
        #expect(ThreadStatus.exited.ccxStatus == .interrupted)
        #expect(AgentStatus.starting.ccxStatus == .idle)
        #expect(AgentStatus.stopped.ccxStatus == .interrupted)
        #expect(PermissionStatus.cancelled.ccxStatus == .idle)
        #expect(CCXStatus.allCases.map(\.priority).sorted() == Array(0..<CCXStatus.allCases.count))
        #expect(CCXTerminal.ansi.count == 16)
        #expect(CCXTerminal.ansiHex.count == 16)
    }
}

@Suite("ChatItem pairing")
struct ChatItemTests {
    private func msg(_ uuid: String, _ kind: TranscriptMessageKind, toolUse: String? = nil) -> TranscriptMessage {
        Make.message(kind, uuid: uuid, session: "s", agentId: nil, ts: 0, text: uuid,
                     name: kind == .toolUse ? "Bash" : nil, toolUseId: toolUse,
                     content: kind == .toolResult ? uuid : nil, isError: kind == .toolResult ? false : nil)
    }

    @Test func toolUseCollapsesWithItsResult() {
        let items = ChatItem.items(from: [
            msg("u1", .user),
            msg("tu", .toolUse, toolUse: "x"),
            msg("think", .thinking),
            msg("tr", .toolResult, toolUse: "x"),
            msg("orphan", .toolResult, toolUse: "missing"),
            msg("a1", .assistantText),
            msg("cb", .compactBoundary),
        ])
        #expect(items.map(\.id) == ["u1", "tu", "think", "orphan", "a1", "cb"])
        guard case .tool(_, let result) = items[1] else { Issue.record("expected tool row"); return }
        #expect(result?.uuid == "tr")
        guard case .orphanResult = items[3] else { Issue.record("expected orphan result"); return }
    }

    @Test func pendingToolHasNoResult() {
        let items = ChatItem.items(from: [msg("tu", .toolUse, toolUse: "x")])
        guard case .tool(_, let result) = items[0] else { Issue.record("expected tool row"); return }
        #expect(result == nil)
    }

    @Test func toolSummaries() {
        #expect(ToolSummary.summary(toolName: "Bash", input: .object(["command": .string("ls -la")])) == "ls -la")
        #expect(ToolSummary.summary(toolName: "Read", input: .object(["file_path": .string("/a/b/c/d.swift")])) == "…/c/d.swift")
        #expect(ToolSummary.summary(toolName: "Grep", input: .object(["pattern": .string("foo")])) == "\"foo\"")
    }
}

@Suite("Formatting")
struct FormatTests {
    @Test func statuslineOrderMatchesSpec() {
        let s = Make.statusline("t", model: "Opus 5.6", ctx: 42, h5: 31, d7: 12.4, cost: 3.84, updatedAt: 0)
        #expect(Format.statusline(s) == "Opus 5.6 · ctx 42% · 5h 31% · 7d 12% · $3.84")
        // Fields Claude Code did not report are left out, never shown as 0.
        let partial = Make.statusline("t", model: "Sonnet", ctx: 10, h5: nil, d7: nil, cost: 0.5, updatedAt: 0)
        #expect(Format.statusline(partial) == "Sonnet · ctx 10% · $0.50")
    }

    @Test func durations() {
        #expect(Format.duration(12) == "12s")
        #expect(Format.duration(240) == "4m")
        #expect(Format.duration(7500) == "2h 5m")
        #expect(Format.duration(3 * 86400) == "3d")
        #expect(Format.countdown(581) == "9:41")
    }
}

@Suite("Nesting candidates")
struct NestingCandidateTests {
    private func thread(_ id: String, parent: String? = nil, updated: TimeInterval = 0, project: String = "p") -> CcxThread {
        Make.thread(id: id, project: project, title: id, kind: parent == nil ? .issue : .fork, status: .idle,
                    createdAt: 0, updatedAt: Int(updated) * 1000, parent: parent, branch: id)
    }

    /// S4: the Nest Under… candidates are the threads `canNest` allows, computed in one pass (thousands of threads).
    @Test func nestingCandidatesMatchCanNestAndScale() {
        var threads: [CcxThread] = []
        for i in 0..<300 {
            let parent = i < 10 ? nil : "t\((i * 7919) % i)"
            threads.append(thread("t\(i)", parent: parent, updated: TimeInterval(i), project: i % 3 == 0 ? "q" : "p"))
        }
        threads.append(thread("loop-a", parent: "loop-b"))
        threads.append(thread("loop-b", parent: "loop-a"))
        for moved in threads.prefix(40) + threads.suffix(2) {
            let fast = ThreadNesting.candidates(for: moved, in: threads).map(\.id)
            let slow = ThreadTree.rows(for: threads.filter { $0.projectID == moved.projectID }).map(\.thread)
                .filter { ThreadNesting.canNest(moved, under: $0, in: threads) && $0.id != moved.parentThreadID }.map(\.id)
            #expect(fast == slow, "\(moved.id)")
        }
        // 5,000 threads, 1,000 in the project: one evaluation is linear (it was ~5M dictionary entries).
        var many: [CcxThread] = []
        for i in 0..<5000 {
            let parent: String? = i % 5 == 0 || i < 5 ? nil : "m\(i - 5)"
            let project = i % 5 == 0 ? "p" : "z\(i % 7)"
            many.append(thread("m\(i)", parent: parent, updated: TimeInterval(i), project: project))
        }
        let clock = ContinuousClock()
        let took = clock.measure { _ = ThreadNesting.candidates(for: many[0], in: many) }
        #expect(took < .seconds(1), "\(took)")
    }
}
