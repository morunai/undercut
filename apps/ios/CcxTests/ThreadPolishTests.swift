import Foundation
import Testing
@testable import Ccx

@Suite("Small states of a thread")
@MainActor
struct ThreadPolishTests {
    private func thread(_ id: String) -> CcxThread { MockFixture.standard().state.thread(id)! }

    @Test func aGlyphIsDrawnAsTextNotAsAnEmoji() {
        #expect("✳".asTextGlyph.unicodeScalars.map(\.value) == [0x2733, 0xFE0E])
        #expect("✻".asTextGlyph.count == 1) // one character with its selector
    }

    @Test func aPromptIsHeldBackWithTheReason() throws {
        let idle = thread("thr_shell").patched(["claudeRunning": .bool(true)])
        #expect(SendBlock.reason(idle, offline: false, permission: false) == nil)
        #expect(try #require(SendBlock.reason(idle, offline: true, permission: true)).hasPrefix("Offline"))
        #expect(try #require(SendBlock.reason(idle, offline: false, permission: true)).contains("card above"))
        let working = idle.patched(["status": .string("working")])
        #expect(try #require(SendBlock.reason(working, offline: false, permission: false)).hasPrefix("Claude is working"))
        // The daemon starts these on send.
        #expect(SendBlock.reason(idle.patched(["status": .string("dormant")]), offline: false, permission: false) == nil)
        let asking = idle.patched(["status": .string("needs_input"),
                                   "pendingInput": .object(["kind": .string("terminal"), "text": .string("Pick one"), "since": .number(1)])])
        #expect(try #require(SendBlock.reason(asking, offline: false, permission: false)).contains("terminal"))
    }

    @Test func aTabRunningAnotherProgramIsLeftAlone() {
        let shell = thread("thr_shell")
        #expect(ShellState.program(shell) == nil)
        let codex = shell.patched(["title": .string("codex")])
        #expect(ShellState.program(codex) == "codex")
        #expect(ShellState.program(codex.patched(["claudeRunning": .bool(true)])) == nil)
        #expect(ShellState.program(codex.patched(["status": .string("exited")])) == nil)
        // Claude ended here before: resuming would type into the program that runs now.
        let after: [String: JSONValue?] = ["lastExit": .object(["what": .string("claude"), "at": .number(1)]), "resumable": .bool(true)]
        #expect(ExitState.of(shell.patched(after)) != nil)
        #expect(ExitState.of(codex.patched(after)) == nil)
    }

    @Test func aClosedExitCardStaysClosedForThatExitOnly() async {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)), autoReconnect: false)
        let first = thread("thr_shell_exited").patched(["lastExit": .object(["what": .string("shell"), "at": .number(1)])])
        store.apply(.threadUpserted(first))
        #expect(!store.isExitClosed(first))
        store.closeExit(first)
        #expect(store.isExitClosed(first))
        #expect(AppStore(client: MockDaemonClient()).isExitClosed(first)) // also after a relaunch
        #expect(!store.isExitClosed(first.patched(["lastExit": .object(["what": .string("shell"), "at": .number(2)])])))
        UserDefaults.standard.removeObject(forKey: "ccx.exits.closed")
    }
}

struct PromptQueueTests {
    private func message(_ uuid: String, _ kind: String, _ text: String) throws -> TranscriptMessage {
        let json: [String: Any] = ["kind": kind, "uuid": uuid, "sessionId": "s", "ts": 1, "text": text]
        return try JSONDecoder().decode(TranscriptMessage.self, from: JSONSerialization.data(withJSONObject: json))
    }

    @MainActor @Test func aQueuedPromptWaitsForItsOwnMessage() throws {
        let feed = TranscriptFeed()
        feed.append([try message("1", "user", "go on")])
        let earlier = feed.said("go on")
        feed.queue("go on", earlier: earlier)
        feed.queue("go on", earlier: earlier)
        #expect(feed.queued.count == 2)
        feed.append([try message("2", "user", "go on")])
        #expect(feed.queued.count == 1)
        feed.append([try message("3", "user", " go on ")])
        #expect(feed.queued.isEmpty)
        // Its message came before the daemon's answer.
        let before = feed.said("next")
        feed.append([try message("4", "user", "next")])
        feed.queue("next", earlier: before)
        #expect(feed.queued.isEmpty)
    }

    @MainActor @Test func aStoppedTurnReadsAsANote() throws {
        let feed = TranscriptFeed()
        feed.append([try message("1", "user", "hi"), try message("2", "user", "[Request interrupted by user]")])
        guard case .note(let m)? = feed.rows.last?.item else { Issue.record("not a note"); return }
        #expect(m.noteText == "Stopped")
    }
}
