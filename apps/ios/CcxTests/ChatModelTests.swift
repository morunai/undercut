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
        if case .turnActions(_, let text) = items[6] {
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
            case .rule: "hr"
            }
        }
        #expect(kinds == ["p", "list2u", "list2o", "code:sh:ls -la", "h2"])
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

    @Test func renameAndDeleteThread() async {
        let (store, task) = await store()
        defer { task.cancel() }
        #expect(await store.renameThread(I.iosShell, to: "  Renamed  "))
        for _ in 0..<100 where store.state.thread(I.iosShell)?.title != "Renamed" { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(store.state.thread(I.iosShell)?.title == "Renamed")

        #expect(await store.deleteThread(I.iosShell) == .deleted)
        #expect(store.state.thread(I.iosShell) == nil)
    }

    @Test func unmergedForkNeedsASecondConfirmation() async {
        let (store, task) = await store()
        defer { task.cancel() }
        guard case .needsForce = await store.deleteThread(I.redisFork) else {
            Issue.record("expected a refusal without force")
            return
        }
        #expect(store.state.thread(I.redisFork) != nil)
        #expect(await store.deleteThread(I.redisFork, force: true) == .deleted)
        #expect(store.state.thread(I.redisFork) == nil)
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
        #expect(await store.deleteProject(I.storefront, force: true) == .deleted)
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
