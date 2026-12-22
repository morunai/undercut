import Foundation
import Testing
@testable import Ccx

@Suite("Chat model")
@MainActor
struct ChatModelTests {
    private func m(_ kind: TranscriptMessageKind, _ uuid: String, at seconds: TimeInterval, text: String? = nil,
                   tool: String? = nil, id: String? = nil, input: [String: JSONValue]? = nil,
                   content: String? = nil) -> TranscriptMessage {
        Make.message(kind, uuid: uuid, session: "s", agentId: nil, ts: Int(seconds * 1000), text: text, name: tool,
                     toolUseId: id, input: input, content: content, isError: kind == .toolResult ? false : nil)
    }

    @Test func whatACommandPrintedIsLaidOutAndAModelListReadIsNotShown() {
        func command(_ uuid: String, _ fields: [String: JSONValue]) -> TranscriptMessage { m(.localCommand, uuid, at: 1).patched(fields) }
        let context = command("c", ["output": .string("\nContext usage\n⛁ ⛁ ⛶\n")])
        #expect(context.printedLines == "Context usage\n⛁ ⛁ ⛶")
        let set = command("s", ["output": .string("Set model to `Sonnet` for this session only")])
        #expect(set.printedLines == nil)
        #expect(set.noteText == "Set model to Sonnet for this session only")
        let quiet = [command("m", ["command": .string("/model")]), command("k", ["output": .string("Kept model as `Opus`")])]
        #expect(quiet.map(\.isUnseen) == [true, true])
        #expect(!set.isUnseen && !command("h", ["command": .string("/model haiku")]).isUnseen)
    }

    @Test func groupsToolsSeparatesAgentsAndAddsTimestampsAndTurnActions() {
        let items = ChatItem.grouped(from: [
            m(.user, "u1", at: 0, text: "hi"),
            m(.toolUse, "t1", at: 1, tool: "Bash", id: "b1", input: ["command": .string("ls"), "description": .string("Listed files")]),
            m(.toolResult, "r1", at: 2, id: "b1", content: "a"),
            m(.assistantText, "a1", at: 3, text: "Done."),
            m(.toolUse, "t2", at: 4, tool: "Task", id: "agent1", input: ["description": .string("Review")]),
            m(.assistantText, "a2", at: 5, text: "Started a reviewer."),
            m(.user, "u2", at: 6000, text: "next"),
        ])
        let ids = items.map(\.id)
        #expect(ids == ["time-u1", "u1", "activity-t1", "a1", "t2", "a2", "turn-a2", "time-u2", "u2"])
        if case .activity(_, let group) = items[2] {
            #expect(ChatItem.activityTitle(group) == "Listed files")
        } else {
            Issue.record("expected an activity group")
        }
        if case .turnActions(_, let text, _) = items[6] {
            #expect(text == "Done.\n\nStarted a reviewer.")
        }
    }

    @Test func noTimestampWithinTenMinutes() {
        let items = ChatItem.grouped(from: [
            m(.user, "u1", at: 0, text: "a"),
            m(.assistantText, "a1", at: 10, text: "b"),
            m(.user, "u2", at: 60, text: "c"),
        ])
        #expect(items.filter { if case .timestamp = $0 { true } else { false } }.count == 1)
    }

    @Test func activityTitleCountsSeveralCalls() {
        let items = ChatItem.items(from: [
            m(.toolUse, "t1", at: 1, tool: "Bash", id: "b1", input: ["command": .string("ls")]),
            m(.toolUse, "t2", at: 2, tool: "Bash", id: "b2", input: ["command": .string("pwd")]),
            m(.toolUse, "t3", at: 3, tool: "Read", id: "r", input: ["file_path": .string("/a/b.swift")]),
            m(.toolResult, "r3", at: 4, id: "r", content: "ok"),
        ])
        #expect(ChatItem.activityTitle(items) == "Ran 2 commands, read 1 file")
        #expect(ToolSummary.title(toolName: "Read", input: .object(["file_path": .string("/a/b.swift")])) == "Read b.swift")
    }

    @Test func feedUpsertsByUuidAndMergesFetchedHistory() {
        let feed = TranscriptFeed()
        feed.append([m(.user, "u1", at: 0, text: "a"), m(.assistantText, "a1", at: 1, text: "b")])
        feed.append([m(.assistantText, "a1", at: 1, text: "b2")])
        #expect(feed.messages.map(\.text) == ["a", "b2"])
        // A fetched page keeps anything that streamed in meanwhile.
        feed.merge(fetched: [m(.user, "u0", at: -1, text: "z"), m(.user, "u1", at: 0, text: "a")])
        #expect(feed.messages.map(\.uuid) == ["u0", "u1", "a1"])
        feed.append([m(.assistantText, "a1", at: 1, text: "b3")])
        #expect(feed.messages.last?.text == "b3")
        #expect(feed.items.contains { $0.id == "turn-a1" })
    }

    @Test func markdownBlocks() {
        let blocks = MarkdownParser.parse("Intro:\n\n- one\n- two `x`\n\n1. first\n2. second\n\n```sh\nls -la\n```\n## Head")
        let kinds = blocks.map { block -> String in
            switch block.kind {
            case .paragraph: "p"
            case .list(let items): "list\(items.count)\(items.first?.ordered == true ? "o" : "u")"
            case .code(let lang, let code): "code:\(lang ?? ""):\(code)"
            case .heading(let level, _): "h\(level)"
            case .quote: "q"
            case .table: "table"
            case .rule: "hr"
            }
        }
        #expect(kinds == ["p", "list2u", "list2o", "code:sh:ls -la", "h2"])
    }

    @Test func markdownStepsWithCodeAndTasks() {
        let blocks = MarkdownParser.parse("1. Install:\n\n   ```bash title=x\n   bun install\n     --frozen\n   ```\n\n2. Run\n\n   it\n\n3. End")
        guard blocks.count == 3, case .code("bash", let code) = blocks[1].kind, case .list(let rest) = blocks[2].kind else {
            Issue.record("expected list, code, list")
            return
        }
        #expect(code == "bun install\n  --frozen")
        #expect(rest.map { String($0.text.characters) } == ["Run\nit", "End"])
        guard case .list(let tasks)? = MarkdownParser.parse("- [ ] todo\n\n- [X] done").first?.kind else {
            Issue.record("expected a list")
            return
        }
        #expect(tasks.map(\.marker) == ["☐", "☑"])
        #expect(tasks.map { String($0.text.characters) } == ["todo", "done"])
    }

    @Test func linksInYourMessagesAreDetected() {
        let s = LinkText.attributed("check https://example.com/a now")
        #expect(s.runs.contains { $0.link?.absoluteString == "https://example.com/a" })
    }
}

@Suite("Manage threads and projects")
@MainActor
struct ManageTests {
    typealias I = MockFixture.IDs

    private func store() async -> (AppStore, Task<Void, Never>) {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)), autoReconnect: false)
        let task = Task { await store.run() }
        for _ in 0..<100 where store.state.projects.isEmpty { try? await Task.sleep(for: .milliseconds(10)) }
        return (store, task)
    }

    @Test func pickAnIconAndGoBackToAutomatic() async {
        let (store, task) = await store()
        defer { task.cancel() }
        let derived = store.state.icon(I.iosShell)
        #expect(derived == .kind(.mobile))
        #expect(await store.setIcon(I.iosShell, .game))
        for _ in 0..<100 where store.state.icon(I.iosShell) == derived { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(store.state.icon(I.iosShell) == .kind(.game))
        #expect(store.state.thread(I.iosShell)?.pickedIconLabel == "Games")
        #expect(await store.setIcon(I.iosShell, nil))
        for _ in 0..<100 where store.state.icon(I.iosShell) != derived { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(store.state.icon(I.iosShell) == derived)
        #expect(store.state.thread(I.iosShell)?.icon == nil)
    }

    @Test func renameAndDeleteThread() async {
        let (store, task) = await store()
        defer { task.cancel() }
        #expect(await store.renameThread(I.iosShell, to: "  Renamed  "))
        for _ in 0..<100 where store.state.thread(I.iosShell)?.title != "Renamed" { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(store.state.thread(I.iosShell)?.title == "Renamed")

        guard case .deleted(let receipt) = await store.deleteThread(I.iosShell) else {
            Issue.record("expected a delete")
            return
        }
        #expect(receipt.title == "Renamed")
        #expect(store.state.thread(I.iosShell) == nil)
    }

    /// Final delete design: an unmerged fork is deleted at once; its worktree goes, its branch stays (the receipt
    /// says so). A dirty worktree is only removed when the changes are discarded on purpose.
    @Test func unmergedForkKeepsItsBranchAndDirtyWorktreeNeedsDiscard() async {
        let (store, task) = await store()
        defer { task.cancel() }
        guard case .deleted(let receipt) = await store.deleteThread(I.redisFork) else {
            Issue.record("expected a delete")
            return
        }
        #expect(receipt.removedPaths.count == 1)
        #expect(receipt.deletedBranches.isEmpty)
        #expect(store.state.thread(I.redisFork) == nil)

        let remove = DeleteThreadRequest.make(deleteBranch: false, discardChanges: false, removeWorktree: true)
        guard case .failed(let why) = await store.deleteThread(I.passkeys, request: remove) else {
            Issue.record("a dirty worktree must not be removed without discardChanges")
            return
        }
        #expect(why.contains("uncommitted"))
        let discard = DeleteThreadRequest.make(deleteBranch: true, discardChanges: true, removeWorktree: true)
        guard case .deleted(let r2) = await store.deleteThread(I.passkeys, request: discard) else {
            Issue.record("expected a delete")
            return
        }
        #expect(r2.removedPaths.count == 1)
        #expect(r2.deletedBranches == ["feat/auth-passkeys"])
    }

    @Test func projectWithThreadsNeedsForceAndTakesItsThreads() async {
        let (store, task) = await store()
        defer { task.cancel() }
        guard case .needsForce = await store.deleteProject(I.storefront) else {
            Issue.record("expected a refusal without force")
            return
        }
        #expect(await store.renameProject(I.storefront, to: "shop"))
        for _ in 0..<100 where store.state.project(I.storefront)?.name != "shop" { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(store.state.project(I.storefront)?.name == "shop")
        guard case .deleted(let receipt) = await store.deleteProject(I.storefront, force: true) else {
            Issue.record("expected a delete")
            return
        }
        // passkeys has uncommitted changes: its worktree is kept and listed.
        #expect(receipt.keptPaths.contains { $0.hasSuffix("feat/auth-passkeys") })
        #expect(store.state.project(I.storefront) == nil)
        #expect(store.state.threads(inProject: I.storefront).isEmpty)
    }

    @Test func activityEventsSetAndClearTheWorkingLine() {
        var state = DaemonState(snapshot: MockFixture.standard().state.snapshot)
        #expect(state.activities[I.recovery]?.verb == "Ideating")
        state.apply(.threadActivity(threadId: I.recovery, activity: nil))
        #expect(state.activities[I.recovery] == nil)
    }
}
