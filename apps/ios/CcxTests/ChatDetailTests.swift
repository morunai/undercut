import SwiftUI
import Testing
import UIKit
@testable import Ccx

@Suite("What the chat's sheets and cards show")
@MainActor
struct ChatDetailTests {
    // MARK: Diffs

    @Test func aChangedLineKeepsWhatIsAroundIt() {
        let diff = LineDiff(old: "a\nb\nc", new: "a\nB\nc\n")
        #expect(diff.rows == [.context("a"), .removed("b"), .added("B"), .context("c")])
        #expect(diff.added == 1)
        #expect(diff.removed == 1)
        #expect(diff.text == "  a\n- b\n+ B\n  c")
    }

    @Test func anInsertLeavesTheRestAlone() {
        #expect(LineDiff(old: "a\nb", new: "a\nx\nb").rows == [.context("a"), .added("x"), .context("b")])
        #expect(LineDiff(old: "", new: "a\n").rows == [.added("a")])
        #expect(LineDiff(old: "a", new: "").rows == [.removed("a")])
    }

    @Test func longUnchangedRunsAreCounted() {
        let old = (1...30).map(String.init)
        var new = old
        new[9] = "ten"
        new[25] = "twenty-six"
        let rows = LineDiff(old: old.joined(separator: "\n"), new: new.joined(separator: "\n")).rows
        #expect(rows.first == .unchanged(6))
        #expect(rows.contains(.unchanged(9)))
        #expect(rows.last == .context("30"), "one more line is not worth a gap")
        #expect(rows.filter { if case .context = $0 { true } else { false } }.count == 13)
    }

    @Test func eachToolSaysWhatItChanges() {
        #expect(LineDiff(toolName: "Bash", input: .object(["command": .string("ls")])) == nil)
        #expect(LineDiff(toolName: "Write", input: .object(["content": .string("a\nb\n")]))?.added == 2)
        let edits = JSONValue.object(["edits": .array([("a", "b"), ("c", "d")].map {
            .object(["old_string": .string($0.0), "new_string": .string($0.1)])
        })])
        #expect(LineDiff(toolName: "MultiEdit", input: edits)?.rows
            == [.removed("a"), .added("b"), .unchanged(0), .removed("c"), .added("d")])
    }

    /// The permission card starts at the change, not at the lines above it.
    @Test func thePreviewStartsAtTheChange() {
        let diff = LineDiff(old: "a\nb\nc\nd", new: "a\nb\nc\nD\nE")
        #expect(Array(diff.preview(3)) == [.context("c"), .removed("d"), .added("D")])
    }

    // MARK: Permissions

    /// The card shows every input of a request, not only the command.
    @Test func aPermissionCardShowsAllThatIsAsked() {
        func ask(_ tool: String, _ input: [String: JSONValue]) -> PermissionDetail {
            PermissionDetail(Make.permission(id: "p", thread: "t", tool: tool, input: input, summary: tool, createdAt: 0))
        }
        let unsafe: [String: JSONValue] = ["command": .string("rm -rf build"), "dangerouslyDisableSandbox": .bool(true)]
        #expect(ask("Bash", unsafe).full == "rm -rf build")
        #expect(ask("Bash", unsafe).rest == "dangerouslyDisableSandbox: true")
        #expect(PermissionCard.howItRuns(.object(unsafe)) == "Runs outside the sandbox.")
        #expect(PermissionCard.howItRuns(.object(["command": .string("ls"), "run_in_background": .bool(false)])) == nil)
        #expect(ask("mcp__db__query", ["sql": .string("drop table a"), "db": .string("prod")]).full == "db: prod\nsql: drop table a")
        #expect(ask("Bash", ["command": .string("echo \u{202E}fdp.exe")]).full == "echo ‹U+202E›fdp.exe")
    }

    // MARK: Output

    @Test func longOutputStartsWithThePartThatMatters() {
        let long = (1...100).map(String.init).joined(separator: "\n") + "\n\n"
        let end = ToolOutput(long, fromEnd: true)
        #expect(end.lineCount == 100)
        #expect(end.excerpt?.hasPrefix("61\n") == true)
        #expect(end.excerpt?.hasSuffix("\n100") == true)
        #expect(ToolOutput(long, fromEnd: false).excerpt?.hasSuffix("\n40") == true)
        #expect(end.pieces.joined(separator: "\n") == long)
        #expect(ToolOutput("one\ntwo\n", fromEnd: true).excerpt == nil)
    }

    @Test func terminalColoursAreLeftOut() {
        #expect(ToolOutput.withoutEscapes("\u{1B}[1;32m✓\u{1B}[0m ok\u{1B}[K [1]") == "✓ ok [1]")
    }

    @Test func aCutInputOrOutputSaysSo() {
        let input = JSONValue.object(["file_path": .string("/a"), "old_string": .string("a"), "new_string": .string("b")])
        #expect(ToolSections.sections(name: "Edit", input: input, result: nil, isCut: true)[1].footnote == "Long edit, shown in part")
        let result = Make.message(.toolResult, uuid: "r", session: "s", agentId: nil, ts: 1, content: "x").patched(["truncated": .bool(true)])
        #expect(ToolSections.sections(name: "Bash", input: nil, result: result).last?.footnote == "Long output, shown in part")
    }

    @Test func aCallCutOffHasNoResult() {
        let open = ToolSections.sections(name: "Bash", input: nil, result: nil).last
        #expect(open?.body == .placeholder("Running…"))
        #expect(open?.isRunning == true)
        let over = ToolSections.sections(name: "Bash", input: nil, result: nil, isOver: true).last
        #expect(over?.body == .placeholder("No result"))
        #expect(over?.isRunning == false)
    }

    /// Equal ones are not drawn again, so their diff is not worked out again.
    @Test func aCallIsDrawnAgainOnlyWhenItChanged() {
        func use(_ new: String) -> TranscriptMessage {
            Make.message(.toolUse, uuid: "t", session: "s", agentId: nil, ts: 1, name: "Edit", toolUseId: "c",
                         input: ["file_path": .string("/a"), "old_string": .string("a"), "new_string": .string(new)])
        }
        func result(_ content: String) -> TranscriptMessage {
            Make.message(.toolResult, uuid: "r", session: "s", agentId: nil, ts: 2, toolUseId: "c", content: content)
        }
        let detail = ToolDetail(use: use("b"), result: nil, isOver: false)
        #expect(detail == ToolDetail(use: use("b"), result: nil, isOver: false))
        #expect(detail != ToolDetail(use: use("c"), result: nil, isOver: false))
        #expect(detail != ToolDetail(use: use("b"), result: nil, isOver: true))
        #expect(detail != ToolDetail(use: use("b"), result: result("ok"), isOver: false))
        // The same message, now with all of its text.
        #expect(ToolDetail(use: use("b"), result: result("o"), isOver: false) != ToolDetail(use: use("b"), result: result("ok"), isOver: false))
        let cut = result("ok").patched(["truncated": .bool(true)])
        #expect(ToolDetail(use: use("b"), result: cut, isOver: false) != ToolDetail(use: use("b"), result: result("ok"), isOver: false))
    }

    // MARK: Links

    @Test(arguments: [("src/a%20b.swift", "src/a b.swift"), ("src/cart.ts#L12", "src/cart.ts"), ("Cart.swift:12", "Cart.swift"),
                      ("/Users/me/x.ts:12:3", "/Users/me/x.ts"), ("file:///tmp/a.txt", "/tmp/a.txt")])
    func aLinkToAFileGivesItsPath(_ link: String, _ path: String) throws {
        #expect(try FileLink(#require(URL(string: link)))?.path == path)
    }

    @Test(arguments: ["https://example.com/a:12", "http://localhost:3000", "mailto:me@example.com"])
    func aPageIsTheSystems(_ link: String) throws { #expect(try FileLink(#require(URL(string: link))) == nil) }

    // MARK: Files of the Mac

    @Test func aFileIsLookedForInTheThreadsFolder() async throws {
        #expect(MacFile.candidates("out/a.png", in: "/Users/me/shop") == ["/Users/me/shop/out/a.png"])
        #expect(MacFile.candidates("/tmp/a.png", in: "/Users/me/shop") == ["/tmp/a.png"])
        #expect(MacFile.candidates("~/a.png", in: nil) == ["~/a.png"])
        #expect(MacFile.candidates("a.png", in: nil).isEmpty)
        let there = { @Sendable (path: String) async throws -> PathStatResponse in
            if path == "/gone" { throw DaemonClientError.http(status: 404, code: "not_found", message: nil) }
            if path == "/shut" { throw DaemonClientError.http(status: 403, code: "forbidden", message: nil) }
            return PathStatResponse(kind: path == "/dir" ? .dir : .file, modifiedAt: 0, path: path, size: 1)
        }
        #expect(try await MacFile.find(["/gone", "/a"], stat: there).path == "/a")
        await #expect(throws: MacFile.Failure.missing) { try await MacFile.find(["/gone"], stat: there) }
        await #expect(throws: MacFile.Failure.folder) { try await MacFile.find(["/dir"], stat: there) }
        await #expect(throws: DaemonClientError.self) { try await MacFile.find(["/shut", "/a"], stat: there) }
    }

    @Test func picturesAndVideosOpenAtOnceAndCodeAsks() {
        for name in ["a.png", "a.HEIC", "a.mp4", "a.MOV", "a.m4a", "a.pdf"] { #expect(MacFile.isMedia(name), "\(name)") }
        for name in ["cart.ts", "a.swift", "notes.md", "Makefile", "a.zip"] { #expect(!MacFile.isMedia(name), "\(name)") }
        #expect(MacFile.isVideo("a.mov") && !MacFile.isVideo("a.png") && !MacFile.isVideo("cart.ts"))
    }

    @Test func aTextFileGetsAnEndingQuickLookKnows() throws {
        let text = Data("let a = 1 // chào".utf8)
        for name in ["a.swift", "cart.ts", "notes.md", "Makefile", ".env", "a.zzz"] {
            #expect(MacFile.shownName(name, head: text) == name + ".txt")
        }
        #expect(MacFile.shownName("a.swift", head: text.dropLast()) == "a.swift.txt") // cut in the middle of a letter
        for name in ["a.mp4", "a.png", "a.pdf", "a.csv", "a.html", "a.txt"] { #expect(MacFile.shownName(name, head: text) == name) }
        #expect(MacFile.shownName("core", head: Data([0xCF, 0, 0, 1])) == "core")
        let from = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try text.write(to: from)
        let kept = try MacFile.keep(from, name: "a.swift")
        #expect(try Data(contentsOf: kept) == text && kept.lastPathComponent == "a.swift.txt")
        #expect(!FileManager.default.fileExists(atPath: from.path))
        MacFile.discard(kept)
        #expect(!FileManager.default.fileExists(atPath: kept.deletingLastPathComponent().path))
    }

    @Test func aPathIsShownFromTheThreadsFolder() {
        #expect(Format.relativePath("/Users/me/shop/src/a.ts", to: "/Users/me/shop") == "src/a.ts")
        #expect(Format.relativePath("/Users/me/shop2/a.ts", to: "/Users/me/shop") == "~/shop2/a.ts")
    }

    // MARK: Questions

    @Test func aQuestionShowsItsOptions() {
        let input = JSONValue.object(["questions": .array([.object([
            "question": .string("Which one?"),
            "options": .array([.object(["label": .string("A"), "description": .string("the first")]), .object(["label": .string("B")])]),
        ])])])
        #expect(ClaudeQuestion.all(toolName: "AskUserQuestion", input: input)
            == [ClaudeQuestion(text: "Which one?", options: [.init(label: "A", detail: "the first"), .init(label: "B", detail: nil)])])
        #expect(ClaudeQuestion.all(toolName: "Bash", input: input).isEmpty)
    }

    @Test func answersAreGivenPerQuestion() {
        let one = ClaudeQuestion(text: "Which one?", options: [.init(label: "A", detail: nil), .init(label: "B", detail: nil)])
        let any = ClaudeQuestion(text: "Which ones?", options: [.init(label: "C", detail: nil), .init(label: "D", detail: nil)], multiple: true)
        let questions = [one, any]
        var answers = QuestionAnswers()
        #expect(answers.all(questions) == nil)
        answers.choose(0, of: 0, in: questions)
        answers.choose(1, of: 0, in: questions)
        #expect(answers.answer(to: 0, in: questions) == "B", "one takes the place of the other")
        answers.write("  neither ", for: 0, in: questions)
        #expect(answers.answer(to: 0, in: questions) == "neither")
        #expect(!answers.isChosen(1, of: 0))
        answers.choose(0, of: 0, in: questions)
        #expect(answers.words(for: 0).isEmpty)
        #expect(answers.all(questions) == nil, "the second is open")
        answers.choose(1, of: 1, in: questions)
        answers.choose(0, of: 1, in: questions)
        answers.write("and E", for: 1, in: questions)
        #expect(answers.all(questions) == ["Which one?": "A", "Which ones?": "C, D, and E"])
        answers.choose(0, of: 1, in: questions)
        #expect(answers.answer(to: 1, in: questions) == "D, and E")
        answers.write(" ", for: 1, in: questions)
        answers.choose(1, of: 1, in: questions)
        #expect(answers.answer(to: 1, in: questions) == nil)
    }

    /// Answers a question with the error it is given.
    private struct AnswerClient: DaemonClient {
        let label = "Answer"
        let inner: MockDaemonClient
        let error: DaemonClientError?
        func fetchState() async throws -> StateSnapshot { try await inner.fetchState() }
        func events() async -> AsyncStream<DaemonEvent> { await inner.events() }
        func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage] { [] }
        func fetchMedia(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async throws -> Data { Data() }
        func sendPrompt(threadId: String, text: String) async throws -> PromptResponse { PromptResponse(delivery: .submitted, ok: true) }
        func decide(_ request: PermissionRequest, decision: PermissionDecision) async throws { if let error { throw error } }
        func answer(_ request: PermissionRequest, _ answers: [String: String]) async throws { if let error { throw error } }
        func openThread(threadId: String) async throws {}
        func trustThread(threadId: String) async throws {}
        func adoptThread(threadId: String, force: Bool) async throws {}
        func openLaneShell(laneId: String) async throws {}
        nonisolated func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int, role: PtyRole) -> URLRequest? { nil }
    }

    @MainActor @Test func whatWasPickedStaysUntilItArrived() async throws {
        let old = DaemonClientError.http(status: 400, code: "bad_request", message: "body: unknown property \"answers\"")
        for error in [old, nil] {
            let store = AppStore(client: AnswerClient(inner: MockDaemonClient(options: .init(script: .none)), error: error))
            store.apply(.snapshot(try await store.client.fetchState()))
            let id = try #require(store.state.permissions.first?.id)
            store.answering[id] = QuestionAnswers()
            #expect(await store.answer(id, ["Which one?": "A"]) == (error == nil))
            #expect((store.answering[id] == nil) == (error == nil))
            #expect(store.lastError?.message == (error == nil ? nil : "Update Undercut on your Mac to answer from here, or answer in the terminal."))
        }
    }

    /// Answered on the Mac a moment before the tap arrived: no error when it went the same way, a plain word when not.
    @MainActor @Test func aRequestAnsweredOnTheMacMeanwhileIsNoError() async throws {
        for (word, held) in [("allowed", PermissionDecision.allow), ("denied", .deny)] {
            let error = DaemonClientError.http(status: 409, code: "conflict", message: "permission already \(word)")
            let store = AppStore(client: AnswerClient(inner: MockDaemonClient(options: .init(script: .none)), error: error))
            store.apply(.snapshot(try await store.client.fetchState()))
            let id = try #require(store.state.permissions.first?.id)
            #expect(await store.resolve(id, .allow) == held)
            #expect(store.lastError?.message == (held == .allow ? nil : "Already answered on your Mac: denied."))
        }
    }

    // MARK: The end of a turn

    @Test func aTurnFoldsOnlyWhenTheReaderIsAtTheEnd() {
        let turn = RunningTurn()
        #expect(turn.isOpen(true, atEnd: false))
        #expect(turn.isOpen(false, atEnd: false), "being read")
        #expect(!turn.isOpen(false, atEnd: true))
        #expect(!turn.isOpen(false, atEnd: false), "folded once, it stays so")
    }

    @Test func thePhoneIsFeltOnlyWhenItMatters() {
        #expect(TurnHaptic.of(from: .working, to: .idle, worked: 60, stopped: false) == .finished)
        #expect(TurnHaptic.of(from: .working, to: .needsInput, worked: 1, stopped: false) == .needsYou)
        #expect(TurnHaptic.of(from: .working, to: .idle, worked: 60, stopped: true) == nil)
        #expect(TurnHaptic.of(from: .working, to: .idle, worked: 2, stopped: false) == nil)
        #expect(TurnHaptic.of(from: .idle, to: .idle, worked: 60, stopped: false) == nil)
        #expect(TurnHaptic.of(from: nil, to: .idle, worked: 60, stopped: false) == nil)
    }

    // MARK: Terminals

    @Test func stoppingAsksOnlyWhenSomethingRuns() throws {
        let dev = try #require(MockFixture.standard().state.terminals.first { $0.id == "trm_dev" })
        #expect(dev.stopWarning == "This stops \(try #require(dev.command)) (ports 5173, 47811).")
        let idle = dev.patched(["command": nil, "ports": .array([])])
        #expect(idle.stopWarning == nil)
        #expect(dev.patched(["exited": .bool(true)]).stopWarning == nil)
    }

    // MARK: Pictures

    @Test func aRowDecodesOnlyWhatItShows() throws {
        func png(_ width: CGFloat, _ height: CGFloat) -> Data {
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            return UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).pngData { ctx in
                UIColor.red.setFill()
                ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
            }
        }
        let large = png(2000, 1000)
        let small = try #require(ChatPicture.thumbnail(large, side: 300))
        #expect(small.size == CGSize(width: 300, height: 150))
        #expect(ChatPicture.cost(small) >= 300 * 150 * 3)
        #expect(ChatPicture.full(large)?.size == CGSize(width: 2000, height: 1000))
        #expect(ChatPicture.thumbnail(png(40, 20), side: 300)?.size == CGSize(width: 40, height: 20), "never made larger")
        #expect(ChatPicture.thumbnail(Data("no picture".utf8), side: 300) == nil)
    }

    /// The viewer opens with the row's thumbnail.
    @Test func theFullPictureTakesThePlaceOfTheThumbnail() {
        func picture(_ width: CGFloat, _ height: CGFloat) -> UIImage {
            UIGraphicsImageRenderer(size: CGSize(width: width, height: height)).image { _ in }
        }
        let view = ZoomingImageView(image: picture(40, 20)) {}
        view.frame = CGRect(x: 0, y: 0, width: 400, height: 800)
        view.layoutIfNeeded()
        let full = picture(800, 400)
        view.show(full)
        view.layoutIfNeeded()
        #expect(view.picture.image === full)
        #expect(view.picture.frame == CGRect(x: 0, y: 300, width: 400, height: 200))
        view.toggleZoom(at: CGPoint(x: 400, y: 200), animated: false)
        view.show(picture(1600, 800))
        view.layoutIfNeeded()
        #expect(abs(view.zoomScale - 2.5) < 0.01, "stays zoomed")
    }

    @Test func aZoomedPictureReachesItsEdges() {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 400, height: 200)).image { _ in }
        let view = ZoomingImageView(image: image) {}
        view.frame = CGRect(x: 0, y: 0, width: 400, height: 800)
        view.layoutIfNeeded()
        #expect(view.picture.frame == CGRect(x: 0, y: 300, width: 400, height: 200))
        view.toggleZoom(at: CGPoint(x: 400, y: 200), animated: false)
        view.layoutIfNeeded()
        #expect(abs(view.zoomScale - 2.5) < 0.01)
        #expect(abs(view.contentSize.width - 1000) < 1)
        #expect(view.picture.frame.minX <= 0.5)
        view.toggleZoom(at: .zero, animated: false)
        #expect(view.zoomScale == 1)
    }

    // MARK: Composer

    /// Typing with an input method (Vietnamese Telex and others keep the word being built as marked text) goes on while the
    /// field grows to several lines: same view, same focus, same marked text.
    @Test func markedTextSurvivesTheFieldGrowing() async throws {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)), autoReconnect: false)
        let thread = MockFixture.standard().state.thread(MockFixture.IDs.redisFork)!
        store.apply(.threadUpserted(thread))
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: ComposerArea(thread: thread, selection: .main).environment(store))
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        try await Task.sleep(for: .milliseconds(300))
        let field = try #require(Self.textView(in: window))
        #expect(field.becomeFirstResponder())
        let low = field.bounds.height
        field.insertText("xin chào, hôm nay mình muốn sửa lại phần giỏ hàng, rồi tới trang thanh toán ")
        field.setMarkedText("nhieu", selectedRange: NSRange(location: 5, length: 0))
        try await Task.sleep(for: .milliseconds(500))
        #expect(field.bounds.height > low + 10, "a second line")
        #expect(Self.textView(in: window) === field)
        #expect(field.isFirstResponder)
        #expect(field.markedTextRange.flatMap(field.text(in:)) == "nhieu")
        field.setMarkedText("nhiều", selectedRange: NSRange(location: 5, length: 0))
        field.unmarkText()
        try await Task.sleep(for: .milliseconds(200))
        #expect(store.drafts[thread.id].text.hasSuffix("trang thanh toán nhiều"))
    }

    private static func textView(in view: UIView) -> UITextView? {
        if let field = view as? UITextView { return field }
        return view.subviews.lazy.compactMap { textView(in: $0) }.first
    }
}
