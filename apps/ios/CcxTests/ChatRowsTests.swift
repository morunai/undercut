import Foundation
import Testing
@testable import Ccx

private func m(_ kind: TranscriptMessageKind, _ uuid: String, at seconds: TimeInterval = 0, text: String? = nil, tool: String? = nil,
               id: String? = nil, input: [String: JSONValue]? = nil, content: String? = nil, failed: Bool = false,
               _ more: [String: JSONValue?] = [:]) -> TranscriptMessage {
    let message = Make.message(kind, uuid: uuid, session: "s", agentId: nil, ts: Int(seconds * 1000), text: text, name: tool,
                               toolUseId: id, input: input, content: content, isError: kind == .toolResult ? failed : nil)
    return more.isEmpty ? message : message.patched(more)
}

private func call(_ n: Int, _ tool: String, _ input: [String: String] = [:], at seconds: TimeInterval = 0) -> TranscriptMessage {
    m(.toolUse, "t\(n)", at: seconds, tool: tool, id: "c\(n)", input: input.mapValues(JSONValue.string))
}

private func result(_ n: Int, _ content: String = "ok", at seconds: TimeInterval = 0, failed: Bool = false) -> TranscriptMessage {
    m(.toolResult, "r\(n)", at: seconds, id: "c\(n)", content: content, failed: failed)
}

private func boxes(_ messages: [TranscriptMessage]) -> [ChatRowBox] {
    ChatItem.grouped(from: messages).filter { if case .turnActions = $0 { false } else { true } }.map(ChatRowBox.init)
}

@Suite("Finished turns fold")
struct TurnFoldTests {
    /// You, a sentence, a command, a sentence, a command, the answer.
    private func turn(_ n: Int, at start: TimeInterval) -> [TranscriptMessage] {
        [m(.user, "u\(n)", at: start, text: "do it"),
         m(.assistantText, "a\(n)", at: start + 1, text: "Let me look."),
         call(n * 10, "Bash", ["command": "ls"], at: start + 2), result(n * 10, at: start + 3),
         m(.assistantText, "b\(n)", at: start + 4, text: "Now the fix."),
         call(n * 10 + 1, "Edit", ["file_path": "/a.swift"], at: start + 5), result(n * 10 + 1, at: start + 6),
         m(.assistantText, "c\(n)", at: start + 252, text: "Done.")]
    }

    private func fold(_ rows: [ChatRowBox]) -> TurnFold? {
        rows.lazy.compactMap { if case .fold(let f) = $0.item { f } else { nil } }.first
    }

    @Test func theWorkFoldsAndTheAnswerStays() {
        let all = boxes(turn(1, at: 0))
        let rows = TurnFold.rows(all, working: false)
        #expect(rows.map(\.id) == ["time-u1", "u1", "fold-c1", "c1"])
        #expect(fold(rows)?.title == "Worked for 4m 12s")
        let open = TurnFold.rows(all, working: false, open: ["fold-c1"])
        #expect(open.map(\.id) == ["time-u1", "u1", "fold-c1", "a1", "activity-t10", "b1", "activity-t11", "c1"])
        #expect(open.last === all.last, "rows keep their boxes")
    }

    @Test func theRunningTurnIsLeftAlone() {
        let all = boxes(turn(1, at: 0) + turn(2, at: 300))
        let rows = TurnFold.rows(all, working: true)
        #expect(rows.map(\.id) == ["time-u1", "u1", "fold-c1", "c1", "u2", "a2", "activity-t20", "b2", "activity-t21", "c2"])
    }

    @Test func anAgentStillAtWorkStays() {
        var messages = turn(1, at: 0)
        messages.insert(call(90, "Task"), at: 4)
        #expect(TurnFold.rows(boxes(messages), working: false).map(\.id) == ["time-u1", "u1", "fold-c1", "t90", "c1"])
    }

    @Test func aShortTurnDoesNotFold() {
        let all = boxes(Array(turn(1, at: 0).prefix(5)))
        #expect(TurnFold.rows(all, working: false).map(\.id) == all.map(\.id))
    }

    @Test func aStoppedTurnSaysSo() {
        let all = boxes(Array(turn(1, at: 0).prefix(7)) + [m(.user, "x", at: 63, text: "[Request interrupted by user]")])
        let rows = TurnFold.rows(all, working: false)
        #expect(rows.map(\.id) == ["time-u1", "u1", "fold-b1", "b1"])
        #expect(fold(rows)?.title == "Stopped after 1m 03s")
        #expect(TurnFold.rows(all, working: false, open: ["fold-b1"]).last?.id == "x")
    }

    @Test func filesPlansErrorsAndBoundariesStay() {
        var messages = turn(1, at: 0)
        messages.insert(contentsOf: [call(90, "SendUserFile"), call(91, "ExitPlanMode", ["plan": "# A"]), m(.compactBoundary, "cb"),
                                     m(.system, "e", text: "API Error: overloaded", ["subtype": .string("api_error")])], at: 4)
        #expect(TurnFold.rows(boxes(messages), working: false).map(\.id)
            == ["time-u1", "u1", "fold-c1", "files-t90", "t91", "cb", "e", "c1"])
    }

    /// Claude answered, then a background task woke it: the answer is not work.
    @Test func aBackgroundTaskStartsATurnOfItsOwn() {
        let wake = m(.taskNotification, "w", at: 5000, ["summary": .string("Tests"), "status": .string("completed")])
        let rows = TurnFold.rows(boxes(turn(1, at: 0) + [wake] + turn(2, at: 5000).dropFirst()), working: false)
        #expect(rows.map(\.id) == ["time-u1", "u1", "fold-c1", "c1", "w", "fold-c2", "c2"])
        #expect(rows.compactMap { if case .fold(let f) = $0.item { f.title } else { nil } } == ["Worked for 4m 12s", "Worked for 4m 12s"])
    }

    /// The page starts inside the turn: the fold keeps its id when the rest arrives.
    @Test func earlierMessagesKeepTheFold() {
        let all = turn(1, at: 0)
        let cut = TurnFold.rows(boxes([call(5, "Bash"), result(5)] + all.dropFirst()), working: false)
        #expect(cut.map(\.id) == ["fold-c1", "c1"])
        #expect(fold(cut)?.title == "Worked")
        #expect(fold(TurnFold.rows(boxes(all), working: false))?.id == "fold-c1")
    }

    /// 32 rows of work in the last turn: opening it keeps the fold line and your message among the 30 rows built.
    @MainActor @Test func openingALongTurnKeepsItsFoldLine() {
        var messages = [m(.user, "u1", at: 0, text: "do it")]
        for k in 0..<16 {
            messages += [m(.assistantText, "a\(k)", at: Double(k) * 10 + 1, text: "Step \(k)."),
                         call(k, "Bash", ["command": "ls"], at: Double(k) * 10 + 2), result(k, at: Double(k) * 10 + 3)]
        }
        messages.append(m(.assistantText, "done", at: 200, text: "Done."))
        let all = boxes(messages)
        let open = TurnFold.rows(all, working: false, open: ["fold-done"])
        #expect(open.count > 34)
        let shown = ChatTranscriptView.latest(30, of: open, folded: { TurnFold.rows(all, working: false) }, open: ["fold-done"])
        #expect(shown.map(\.id).contains("fold-done"))
        #expect(shown.map(\.id).contains("u1"))
        #expect(shown.last?.id == "done")
        #expect(ChatTranscriptView.latest(2, of: open, folded: { TurnFold.rows(all, working: false) }, open: ["fold-done"]).map(\.id)
            == ["fold-done"] + open.drop { $0.id != "fold-done" }.dropFirst().map(\.id))
    }

    @Test func thousandsOfRowsFoldFast() {
        let all = boxes((0..<2_000).flatMap { turn($0, at: Double($0) * 300) })
        #expect(all.count > 12_000)
        let clock = ContinuousClock()
        let times = (0..<20).map { _ in clock.measure { _ = TurnFold.rows(all, working: false) } }.sorted()
        #expect(times[10] < .milliseconds(50))
    }
}

@Suite("What chat rows say")
struct ChatRowTextTests {
    @Test func aRunningGroupSaysTheStepItIsAt() {
        let first = [call(1, "Bash", ["command": "bun test\nls"])]
        #expect(ChatItem.activityTitle(ChatItem.items(from: first)) == "Running bun test")
        let second = first + [result(1), call(2, "Read", ["file_path": "/a/Cart.swift"])]
        #expect(ChatItem.activityTitle(ChatItem.items(from: second)) == "Reading Cart.swift · step 2")
        #expect(ChatItem.activityTitle(ChatItem.items(from: second + [result(2)])) == "Ran 1 command, read 1 file")
        let described = [call(1, "Bash", ["command": "ls", "description": "List files"])]
        #expect(ChatItem.activityTitle(ChatItem.items(from: described)) == "List files")
    }

    @Test func onlyTheOpenTurnHasStepsThatRun() {
        let cut = [m(.user, "u1", text: "go"), call(1, "Bash", ["command": "sleep 9"]), result(1), call(2, "Bash", ["command": "sleep 9"])]
        #expect(ChatItem.unfinished(boxes(cut), turnOpen: true) == ["t2", "activity-t1"])
        #expect(ChatItem.unfinished(boxes(cut), turnOpen: false).isEmpty, "Claude quit in the middle of it")
        let next = cut + [m(.user, "u2", at: 60, text: "again"), call(3, "Task")]
        #expect(ChatItem.unfinished(boxes(next), turnOpen: true) == ["t3"], "a turn before this one is over")
        #expect(ChatItem.unfinished(boxes(next + [result(3)]), turnOpen: true).isEmpty)
        // The answer of the second of two calls at once came first: the row does not say it runs, the first call's sheet does.
        let both = [call(4, "Read"), call(5, "Read"), result(5)]
        #expect(ChatItem.unfinished(boxes(both), turnOpen: true) == ["t4"])
    }

    @Test func aStepCutOffDoesNotSayItRuns() {
        let items = ChatItem.items(from: [call(1, "Bash"), result(1, "exit 1", failed: true), call(2, "Read", ["file_path": "/a/Cart.swift"])])
        #expect(ChatItem.activityTitle(items) == "Reading Cart.swift · step 2")
        #expect(ChatItem.activityTitle(items, isOver: true) == "Ran 1 command, read 1 file")
        #expect(!ChatItem.activityRunning(items, isOver: true))
        #expect(ChatItem.failures(items, isOver: true) == 1)
    }

    @MainActor
    @Test func sheetsFindTheirCall() {
        let feed = TranscriptFeed()
        feed.append([m(.user, "u1", text: "go"), call(1, "Bash"), result(1), call(2, "Read"), m(.assistantText, "a1", text: "so"), call(3, "Task")])
        #expect(feed.toolCalls.map(\.use.uuid) == ["t1", "t2", "t3"])
        #expect(feed.toolCall(useId: "t1")?.result?.uuid == "r1")
        #expect(feed.toolCall(toolUseId: "c3")?.use.uuid == "t3")
        #expect(feed.toolCall(useId: "t9") == nil)
        #expect(feed.group("activity-t1")?.count == 2)
        #expect(feed.group("t3") == nil)
    }

    @Test func filesAreCountedOnceAndTheSummaryStaysShort() {
        func title(_ calls: [(String, [String: String])]) -> String {
            ChatItem.activitySummary(ChatItem.items(from: calls.enumerated().map { call($0, $1.0, $1.1) }))
        }
        let edit = ("Edit", ["file_path": "/a/ChatItems.swift"])
        #expect(title([edit, edit, edit]) == "Edited ChatItems.swift")
        #expect(title([edit, edit, ("Write", ["file_path": "/b.swift"]), ("Edit", [:])]) == "Edited 3 files")
        #expect(title([("Read", ["file_path": "/a"]), ("Grep", [:]), ("Bash", [:]), ("Glob", [:]), edit, ("WebFetch", [:]), ("Read", ["file_path": "/a"])])
            == "Ran 1 command, edited ChatItems.swift and 5 more")
        #expect(title([("NotebookEdit", ["notebook_path": "/n.ipynb"]), ("Bash", [:])]) == "Edited n.ipynb, ran 1 command")
    }

    @Test func failedStepsAreCountedOnceTheGroupIsDone() {
        let messages = [call(1, "Bash"), result(1, "exit 1", failed: true), call(2, "Bash"),
                        result(2, "The user doesn't want to proceed with this tool use.", failed: true)]
        #expect(ChatItem.failures(ChatItem.items(from: messages)) == 1, "a refused step did not fail")
        #expect(ChatItem.failures(ChatItem.items(from: messages + [call(3, "Bash")])) == 0)
    }

    @Test func thoughtsSayTheirFirstSentence() {
        func think(_ text: String, ms: Double? = nil) -> ChatItem { .thinking(m(.thinking, "x", text: text, ["durationMs": ms.map(JSONValue.number)])) }
        #expect(ChatItem.activityTitle([think("The cart keeps the *old* total in `Cart.swift`. So reload it.")]) == "The cart keeps the old total in Cart.swift")
        #expect(ChatItem.activityTitle([think("First."), think("\n**Checking the tests**\n\nThey fail.")]) == "Checking the tests")
        #expect(ChatItem.activityTitle([think("snake_case_name stays")]) == "snake_case_name stays")
        #expect(ChatItem.activityTitle([think(String(repeating: "word ", count: 40))]).count <= 90)
        #expect(ChatItem.activityTitle([think("", ms: 12_400)]) == "Thought for 12s")
        #expect(ChatItem.activityTitle([think(" ")]) == "Thought")
        #expect(!ChatItem.hasSteps([think(""), think("\n")]))
        #expect(ChatItem.hasSteps([think(""), think("a")]))
    }

    @Test func apiErrorsAndLimitsAreErrorsAndRetriesAreLeftOut() throws {
        func rows(_ text: String?) -> [ChatItem] { ChatItem.grouped(from: [m(.system, "e", text: text, ["subtype": .string("api_error")])]) }
        func error(_ text: String) -> ChatError? { if case .error(let m)? = rows(text).first { m.chatError } else { nil } }
        #expect(rows(nil).isEmpty)
        #expect(error("API Error: 529 Overloaded")?.title == "Claude hit an error")
        for text in ["Claude AI usage limit reached|1790000000", "5-hour limit reached ∙ resets 3pm", "You've hit your session limit · resets 3pm"] {
            #expect(error(text)?.title == "Usage limit reached", "\(text)")
        }
        #expect(error("Context limit reached · /compact or /clear to continue")?.isUsageLimit == false)
        #expect(error("API Error: Rate limit reached")?.isUsageLimit == false)
    }

    @Test func aPlanIsACardWithItsAnswer() throws {
        let use = call(1, "ExitPlanMode", ["plan": "# Move the cart\n\n1. Read it\n2. Move it"])
        let feed = ChatItem.grouped(from: [call(0, "Read"), use, result(1, "User has approved your plan.")])
        #expect(feed.map(\.id) == ["activity-t0", "t1"])
        guard case .plan(let u, let r)? = feed.last else { Issue.record("no plan"); return }
        let plan = ChatPlan(use: u, result: r)
        #expect(plan.title == "Move the cart")
        #expect(plan.body == "1. Read it\n2. Move it")
        #expect(plan.footnote == "Approved")
        #expect(ChatPlan(use: use, result: nil).footnote == nil)
        let cut = ChatPlan(use: use.patched(["truncated": .bool(true)]), result: result(1, failed: true))
        #expect(cut.footnote == "Not approved · Shown in part, the rest is in the terminal")
        #expect(ChatPlan(use: call(2, "ExitPlanMode", ["plan": "Just do it"]), result: nil).title == "Plan")
        if case .activity? = ChatItem.grouped(from: [call(3, "ExitPlanMode")]).first {} else { Issue.record("no text, no card") }
    }

    @Test func compactionSaysWhatItFreed() {
        #expect(m(.compactBoundary, "c", ["preTokens": .number(162_300), "postTokens": .number(18_020)]).compactionText
            == "Context compacted · 162k\u{A0}→\u{A0}18k tokens")
        #expect(m(.compactBoundary, "c", ["preTokens": .number(162_300)]).compactionText == "Context compacted")
    }
}

@Suite("Sent attachments")
struct SentAttachmentsTests {
    private let photo = "/Users/me/.ccx/uploads/thr_1/1797-ab/Photo 2.jpg"
    private let file = "/Users/me/.ccx/uploads/thr_1/1798-cd/notes (1)'s.pdf"

    @Test func whatWasSentComesApartAgain() {
        for text in ["look at these", "two\n\nparagraphs", ""] {
            let sent = SentAttachments(Attachments.prompt(text: text, paths: [photo, file]))
            #expect(sent.text == text)
            #expect(sent.files.map(\.path) == [photo, file])
            #expect(sent.files.map(\.symbol) == ["photo", "doc"])
        }
        #expect(SentAttachments("").files.isEmpty)
        #expect(SentAttachments(photo.replacingOccurrences(of: " ", with: "\\ ") + " /Users/me/.ccx/uploads/t/b.txt ").files.map(\.name)
            == ["Photo 2.jpg", "b.txt"], "dropped together on the Mac")
    }

    @Test func pathsYouWroteStay() {
        for text in ["see /Users/me/.ccx/uploads/t/a.png please", "look at /Users/me/.ccx/uploads/t/a.png", "/Users/me/notes.txt",
                     "/Users/me/.ccx/uploads/t/a.png\nwhat is this?  ", "it's in /Users/me/.ccx/uploads/t"] {
            #expect(SentAttachments(text).files.isEmpty)
            #expect(SentAttachments(text).text == text)
        }
    }
}
