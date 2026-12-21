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

    func testAWholeCommandOrPathNeedsNoReview() {
        let bash = detail("Bash", ["command": "bun test\n", "description": "Run the tests"], summary: "Bash: bun test")
        XCTAssertFalse(bash.omitted)
        XCTAssertEqual(bash.full, "bun test\n")
        XCTAssertEqual(bash.note, "Run the tests")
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
