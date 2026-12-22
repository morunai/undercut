import XCTest
@testable import Ccx

/// What the permission banner may leave out: the full text and when it has to be read before Allow.
final class PermissionDetailTests: XCTestCase {
    private func detail(_ tool: String, _ input: [String: Any], summary: String?) -> PermissionDetail {
        var j: [String: Any] = ["id": "prm_1", "threadId": "thr_1", "toolName": tool, "toolInput": input, "inputDigest": "d",
                                "createdAt": 1, "expiresAt": 2, "status": "pending"]
        j["summary"] = summary
        return PermissionDetail(Fixtures.decode(PermissionRequest.self, j))
    }

    func testAQuestionAndAPlanAreNotAskedAsATool() {
        func ask(_ tool: String, _ input: [String: Any]) -> PermissionAsk {
            PermissionAsk(Fixtures.decode(PermissionRequest.self, ["id": "prm_1", "threadId": "thr_1", "toolName": tool, "toolInput": input,
                                                                   "inputDigest": "d", "createdAt": 1, "expiresAt": 2, "status": "pending"]))
        }
        let question = ask("AskUserQuestion", ["questions": [["question": "Which database?",
                                                              "options": [["label": "Postgres", "description": "The one in use"]]]]])
        XCTAssertEqual(question, .question([ClaudeQuestion(text: "Which database?", options: [.init(label: "Postgres", detail: "The one in use")])]))
        XCTAssertEqual(question.title, "Claude has a question")
        XCTAssertEqual(ask("ExitPlanMode", ["plan": "# Move the cart"]).title, "Approve this plan?")
        XCTAssertEqual(ask("Bash", ["command": "ls"]).title, "Allow Bash?")
        XCTAssertEqual(ask("AskUserQuestion", [:]), .tool("AskUserQuestion"), "nothing to read: the request as it is")
    }

    func testAWholeCommandOrPathNeedsNoReview() {
        let bash = detail("Bash", ["command": "bun test\n", "description": "Run the tests"], summary: "Bash: bun test")
        XCTAssertFalse(bash.omitted)
        XCTAssertEqual(bash.full, "bun test\n")
        XCTAssertEqual(bash.note, "Run the tests")
        XCTAssertNil(bash.rest)
        XCTAssertFalse(detail("Edit", ["file_path": "/r/a.ts", "old_string": "x"], summary: "Edit: /r/a.ts").omitted)
        XCTAssertFalse(detail("WebSearch", ["query": "swift popover"], summary: "WebSearch: swift popover").omitted)
        XCTAssertFalse(detail("ListMcpResources", [:], summary: "ListMcpResources").omitted)
    }

    func testAShortenedCommandIsReviewedInFull() {
        let long = "echo " + String(repeating: "a", count: 300) + " && rm -rf build"
        let cut = detail("Bash", ["command": long], summary: String("Bash: \(long)".prefix(199)) + "…")
        XCTAssertTrue(cut.omitted)
        XCTAssertEqual(cut.full, long)
        // The summary joins lines: two commands read as one.
        let lines = detail("Bash", ["command": "cd /tmp #\nrm -rf x"], summary: "Bash: cd /tmp # rm -rf x")
        XCTAssertTrue(lines.omitted)
        XCTAssertEqual(lines.full, "cd /tmp #\nrm -rf x")
        XCTAssertTrue(detail("Bash", ["command": "ls"], summary: nil).omitted)
    }

    func testACommandOrPathComesWithItsOtherInputs() {
        let edit = detail("Edit", ["file_path": "/r/a.ts", "old_string": "/r/a.ts", "new_string": "b\nc"], summary: "Edit: /r/a.ts")
        XCTAssertEqual(edit.full, "/r/a.ts")
        XCTAssertEqual(edit.rest, "new_string:\n  b\n  c\nold_string: /r/a.ts")
        func bash(_ more: [String: Any]) -> PermissionDetail {
            detail("Bash", ["command": "make", "description": "Build"].merging(more) { a, _ in a }, summary: "Bash: make")
        }
        XCTAssertEqual(bash(["timeout": 5000]).rest, "timeout: 5000")
        XCTAssertFalse(bash(["timeout": 5000, "run_in_background": false]).omitted)
        let unsafe = bash(["dangerouslyDisableSandbox": true])
        XCTAssertTrue(unsafe.omitted, "the banner's line does not say it")
        XCTAssertEqual(unsafe.full, "make")
        XCTAssertEqual(unsafe.rest, "dangerouslyDisableSandbox: true")
        XCTAssertTrue(bash(["run_in_background": true]).omitted)
    }

    /// Where each line on screen starts, at the popover's width.
    private func starts(_ command: String) -> [(x: CGFloat, y: CGFloat)] {
        let storage = NSTextStorage(attributedString: PermissionText.styled(detail("Bash", ["command": command], summary: nil)))
        let layout = NSLayoutManager()
        let container = NSTextContainer(size: NSSize(width: 432, height: 10_000))
        container.lineFragmentPadding = 0
        layout.addTextContainer(container)
        storage.addLayoutManager(layout)
        var out: [(CGFloat, CGFloat)] = []
        layout.enumerateLineFragments(forGlyphRange: layout.glyphRange(for: container)) { _, used, _, _, _ in
            out.append((used.minX, used.minY))
        }
        return out
    }

    func testALineThatWrapsDoesNotLookLikeALineBreak() {
        let wrapped = starts("echo " + String(repeating: "word ", count: 14) + "end")
        XCTAssertEqual(wrapped.count, 2)
        XCTAssertGreaterThan(wrapped[1].x, wrapped[0].x, "the rest of a line is indented")
        // Spaces after a line break cannot imitate that: real breaks stand further apart.
        let broken = starts("echo word\n    rm -rf x")
        XCTAssertEqual(broken.count, 2)
        XCTAssertGreaterThan(broken[1].y - broken[0].y, wrapped[1].y - wrapped[0].y + 3)
    }

    func testTextTallerThanThePopoverIsKnown() {
        func text(_ command: String) -> NSAttributedString { PermissionText.styled(detail("Bash", ["command": command], summary: nil)) }
        XCTAssertLessThan(PermissionText.height(text("ls"), width: 452), 50)
        let long = text((0..<1500).map { "line \($0)" }.joined(separator: "\n"))
        XCTAssertGreaterThan(PermissionText.height(long, width: 452), 320)
        XCTAssertEqual(PermissionText.lineCount(long), 1500)
    }

    func testOtherToolsShowEveryInput() {
        let grep = detail("Grep", ["pattern": "x", "path": "/r"], summary: "Grep: x")
        XCTAssertTrue(grep.omitted, "the summary has the pattern only")
        XCTAssertEqual(grep.full, "path: /r\npattern: x")
        let mcp = detail("mcp__db__run", ["sql": "drop table a;\ndry_run: true", "limit": 5, "tags": ["a"]], summary: "mcp__db__run")
        XCTAssertTrue(mcp.omitted, "the summary has the name only")
        XCTAssertEqual(mcp.full, "limit: 5\nsql:\n  drop table a;\n  dry_run: true\ntags:\n  [\n    \"a\"\n  ]",
                       "a line inside a value cannot pass for another input")
        let crlf = detail("mcp__db__run", ["sql": "a\r\ndry_run: true"], summary: "mcp__db__run")
        XCTAssertEqual(crlf.full, "sql:\n  a‹U+000D›\n  dry_run: true")
    }

    func testNumbersKeepTheirValue() {
        let big = detail("mcp__pay__send", ["account": 9_007_199_254_740_993, "amount": 1e30], summary: "mcp__pay__send")
        XCTAssertTrue(big.full.hasPrefix("account: 9007199254740993\namount: 1e+30"), big.full)
    }

    func testHiddenCharactersAreSpelledOut() {
        // The daemon drops them from the summary (or leaves a zero-width space in it).
        let bidi = detail("Bash", ["command": "echo \u{202E}txt.exe"], summary: "Bash: echo txt.exe")
        XCTAssertTrue(bidi.omitted)
        XCTAssertEqual(bidi.full, "echo ‹U+202E›txt.exe")
        XCTAssertTrue(detail("Bash", ["command": "ls\u{200B}"], summary: "Bash: ls\u{200B}").omitted)
        XCTAssertEqual(PermissionDetail.visible("a\tb\n👩‍💻 é\u{1B}[2J"), "a\tb\n👩‍💻 é‹U+001B›[2J")
    }
}
