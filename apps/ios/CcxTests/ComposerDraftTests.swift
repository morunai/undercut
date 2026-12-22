import Foundation
import Testing
@testable import Ccx

@Suite("Drafts, the queue and Stop")
@MainActor
struct ComposerDraftTests {
    private let id = MockFixture.IDs.iosShell // working
    private let folder = FileManager.default.temporaryDirectory.appending(path: "drafts-\(UUID().uuidString)", directoryHint: .isDirectory)

    private func staged(_ name: String = "notes.txt") throws -> Staged {
        Staged(file: try StagedFile.write(Data("x".utf8), name: name), name: name, thumbnail: Data([1, 2]))
    }

    private func eventually(_ what: Comment, _ holds: () async -> Bool) async {
        for _ in 0..<200 {
            if await holds() { return }
            try? await Task.sleep(for: .milliseconds(20))
        }
        Issue.record(what)
    }

    /// A store connected to its mock.
    private func connected(_ client: MockDaemonClient, _ drafts: DraftStore? = nil) async -> AppStore {
        let store = AppStore(client: client, drafts: drafts, autoReconnect: false)
        store.offlineGrace = .zero
        Task { await store.run() }
        await eventually("connected") { store.hasLoaded }
        return store
    }

    // MARK: Drafts

    @Test func aDraftOutlivesTheAppWithItsAttachments() async throws {
        let client = MockDaemonClient(options: .init(script: .none))
        let first = DraftStore(client: client, folder: folder)
        first[id].edit("/")
        first[id].edit("/review")
        first["thr_other"].edit("something else")
        first[id].attach(try staged())
        await eventually("uploaded") { first[id].attachments.first?.path != nil }
        first.flush()

        let second = DraftStore(client: client, folder: folder)
        #expect(second[id].text == "/review")
        #expect(second[id].isCommand)
        #expect(second[id].attachments == first[id].attachments)
        #expect(second[id].attachments.first?.thumbnail == Data([1, 2]))
        #expect(second["thr_other"].text == "something else")

        second.remove(id)
        second["thr_other"].edit("")
        second.flush()
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).isEmpty)
    }

    @Test func anUploadTheAppsEndCutOffGoesOnWhenConnected() async throws {
        let slow = DraftStore(client: MockDaemonClient(options: .init(script: .none, uploadDelay: .seconds(60))), folder: folder)
        slow[id].attach(try staged())
        let copy = try #require(slow[id].attachments.first?.stagedFile)
        slow.close()

        let client = MockDaemonClient(options: .init(script: .none))
        let drafts = DraftStore(client: client, folder: folder)
        #expect(drafts[id].attachments.count == 1)
        #expect(!drafts[id].isReady)
        let store = await connected(client, drafts)
        await eventually("sent after the launch") { store.drafts[id].isReady }
        #expect(await client.uploads.map(\.name) == ["notes.txt"])
        #expect(!FileManager.default.fileExists(atPath: copy.path))
    }

    @Test func aBrokenConnectionKeepsTheAttachmentToSendAgain() async throws {
        let client = MockDaemonClient(options: .init(script: .none))
        await client.failUploads(Array(repeating: URLError(.networkConnectionLost), count: 3))
        let draft = ComposerDraft(threadId: id, client: client)
        draft.retryDelay = .zero
        draft.attach(try staged())
        await eventually("given up for now") { draft.attachments.first?.state == .failed }
        #expect(draft.problem == nil)
        draft.resume()
        await eventually("sent") { draft.isReady }
    }

    @Test func whatTheMacRefusesIsTakenOutWithTheReason() async throws {
        let client = MockDaemonClient(options: .init(script: .none))
        await client.failUploads([DaemonClientError.http(status: 413, code: nil)])
        let draft = ComposerDraft(threadId: id, client: client)
        draft.attach(try staged())
        await eventually("removed") { draft.attachments.isEmpty }
        #expect(draft.problem == "Couldn't send notes.txt: it's over 50 MB.")
    }

    @Test func aFileTheMacHasDeletedIsNotSent() async throws {
        let draft = ComposerDraft(threadId: id, client: MockDaemonClient(options: .init(script: .none)))
        draft.edit("look")
        draft.attach(try staged())
        await eventually("uploaded") { draft.isReady }
        draft.resume(now: .now + 6 * 24 * 3600)
        #expect(draft.attachments.count == 1)
        draft.resume(now: .now + 7 * 24 * 3600)
        #expect(draft.attachments.isEmpty)
        #expect(draft.text == "look")
        #expect(draft.problem?.contains("notes.txt") == true)
    }

    @Test func onlyTheNewestDraftsAreKept() throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        for n in 0..<(DraftStore.maxSaved + 5) {
            let draft = SavedDraft(threadId: "t\(n)", text: "\(n)", isCommand: false, attachments: [], changedAt: Date(timeIntervalSince1970: Double(n)))
            try JSONEncoder().encode(draft).write(to: folder.appending(path: "t\(n).json"))
        }
        let drafts = DraftStore(client: MockDaemonClient(options: .init(script: .none)), folder: folder)
        #expect(drafts["t4"].text.isEmpty)
        #expect(drafts["t5"].text == "5")
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).count == DraftStore.maxSaved)
    }

    @Test func aDeletedThreadTakesItsDraftAlong() async throws {
        let client = MockDaemonClient(options: .init(script: .none))
        let store = AppStore(client: client, drafts: DraftStore(client: client, folder: folder), autoReconnect: false)
        store.drafts[id].edit("never sent")
        store.drafts.flush()
        store.apply(.threadRemoved(id: id))
        #expect(store.drafts[id].text.isEmpty)
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).isEmpty)
    }

    // MARK: Queue and Stop

    @Test func aPromptWhileClaudeWorksIsQueuedAndTheDraftIsEmpty() async {
        let store = await connected(MockDaemonClient(options: .init(script: .none)))
        #expect(store.isWorking(id))
        store.drafts[id].edit("next, the icon")
        #expect(await store.drafts[id].send(through: store) == .sent(.queued))
        #expect(store.drafts[id].isEmpty)
        #expect(store.feed(threadId: id, agentId: nil).queued.map(\.text) == ["next, the icon"])
    }

    @Test func aRefusedPromptStaysInTheDraft() async {
        let store = await connected(MockDaemonClient(options: .init(script: .none)))
        store.drafts["thr_nowhere"].edit("hello")
        _ = await store.drafts["thr_nowhere"].send(through: store)
        #expect(store.drafts["thr_nowhere"].text == "hello")
        #expect(store.drafts["thr_nowhere"].problem != nil)
        #expect(!store.drafts["thr_nowhere"].sending)
    }

    @Test func stopIsUnderWayUntilTheThreadStops() async {
        let client = MockDaemonClient(options: .init(script: .none))
        let store = await connected(client)
        #expect(await store.interrupt(id))
        await eventually("stopped") { store.stopping.isEmpty && !store.isWorking(id) }
    }

    @Test func aStopThatChangesNothingCanBePressedAgain() async {
        // Not connected: no event ever says that it stopped.
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)), autoReconnect: false)
        store.stopGrace = .milliseconds(100)
        #expect(await store.interrupt(id))
        #expect(store.stopping == [id])
        #expect(await store.interrupt(id) == false) // one Esc at a time
        await eventually("free again") { store.stopping.isEmpty }
        // One that fails is over at once.
        #expect(await store.interrupt("thr_nowhere") == false)
        #expect(store.stopping.isEmpty)
        #expect(store.lastError != nil)
    }
}
