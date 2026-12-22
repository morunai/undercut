import Foundation
import Testing
@testable import Ccx

@Suite("Model and effort of a thread")
@MainActor
struct ModelChoiceTests {
    private let id = MockFixture.IDs.iosShell

    private func connected() async throws -> (AppStore, ModelChoice) {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)), autoReconnect: false)
        Task { await store.run() }
        for _ in 0..<200 where !store.hasLoaded { try await Task.sleep(for: .milliseconds(20)) }
        let choice = ModelChoice(list: { try await store.client.listModels() },
                                 set: { try await store.client.setModel(threadId: id, $0.request(confirmed: $1)) },
                                 current: { store.state.statusline(id) })
        await choice.load()
        return (store, choice)
    }

    @Test func anotherModelIsSwitchedToOnlyAfterTheQuestion() async throws {
        let (store, choice) = try await connected()
        #expect(choice.models.map(\.id) == ["opus", "sonnet", "haiku"]) // the default is Opus
        #expect(ModelChoice.inUse(choice.models, store.state.statusline(id))?.id == "opus")

        await choice.choose(.init(model: "sonnet"))
        let question = try #require(choice.question)
        #expect(store.state.statusline(id)?.model == "Opus 4.5")

        await choice.choose(question.pick, confirmed: true)
        #expect(choice.question == nil && choice.setting == nil && choice.problem == nil)
        #expect(store.state.statusline(id)?.model == "Sonnet 4.5")
        #expect(ModelChoice.inUse(choice.models, store.state.statusline(id))?.id == "sonnet")
    }

    @Test func effortAloneAsksNothing() async throws {
        let (store, choice) = try await connected()
        await choice.choose(.init(effort: "max"))
        #expect(choice.question == nil)
        #expect(store.state.statusline(id)?.effort == "max")
        #expect(store.state.statusline(id)?.model == "Opus 4.5")
    }

    @Test func anOlderDaemonSaysWhatToDo() async {
        let choice = ModelChoice(list: { throw DaemonClientError.http(status: 404, code: "not_found", message: "no route GET /v1/models") },
                                 set: { _, _ in SetModelResponse(applied: true, confirm: nil) }, current: { nil })
        await choice.load()
        #expect(choice.models.isEmpty && !choice.isLoading)
        #expect(choice.problem == "Update Undercut on your Mac to choose the model from here.")
    }

    @Test func words() {
        let opus = ClaudeModel(description: "Opus 5.6 · For complex work · $5", efforts: [], id: "opus", modelID: nil, name: "Opus")
        #expect(ModelChoice.words(opus).title == "Opus 5.6" && ModelChoice.words(opus).detail == "For complex work")
        let plain = ClaudeModel(description: nil, efforts: [], id: "x", modelID: nil, name: "Custom")
        #expect(ModelChoice.words(plain).title == "Custom" && ModelChoice.words(plain).detail == nil)
        #expect(ModelChoice.short("Opus 5.6 (1M context)") == "Opus 5.6")
        #expect(ModelChoice.effort("xhigh") == "X-High" && ModelChoice.effort("low") == "Low")
    }
}
