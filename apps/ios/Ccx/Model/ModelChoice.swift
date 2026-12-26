import Foundation
import Observation

/// Choosing the Claude model and effort of a running thread (capability `thread.model`), for this session only.
@MainActor
@Observable
final class ModelChoice {
    struct Pick: Equatable, Sendable {
        var model: String?
        var effort: String?

        func request(confirmed: Bool) -> SetModelRequest {
            SetModelRequest(confirm: confirmed ? true : nil, effort: effort, model: model)
        }
    }

    /// Claude Code asks before it switches: the next reply reads the whole conversation again.
    struct Question: Equatable, Sendable {
        let pick: Pick
        let text: String
    }

    private(set) var models: [ClaudeModel] = []
    private(set) var isLoading = false
    /// Sent, and not yet in the statusline.
    private(set) var setting: Pick?
    private(set) var problem: String?
    var question: Question?

    @ObservationIgnored private let list: () async throws -> [ClaudeModel]
    @ObservationIgnored private let set: (Pick, _ confirmed: Bool) async throws -> SetModelResponse
    /// What the thread uses now.
    @ObservationIgnored private let current: () -> Statusline?
    @ObservationIgnored private let tooOld: String

    init(list: @escaping () async throws -> [ClaudeModel], set: @escaping (Pick, _ confirmed: Bool) async throws -> SetModelResponse,
         current: @escaping () -> Statusline?,
         tooOld: String = "Update \(Brand.name) on your Mac to choose the model from here.") {
        self.list = list
        self.set = set
        self.current = current
        self.tooOld = tooOld
    }

    func load() async {
        guard models.isEmpty, !isLoading else { return }
        isLoading = true
        problem = nil
        defer { isLoading = false }
        do { models = Self.distinct(try await list()) } catch { problem = sentence(error) }
    }

    func choose(_ pick: Pick, confirmed: Bool = false) async {
        guard setting == nil else { return }
        setting = pick
        problem = nil
        question = nil
        defer { setting = nil }
        let before = (current()?.modelID, current()?.effort)
        do {
            let answer = try await set(pick, confirmed)
            guard answer.applied else {
                question = Question(pick: pick, text: answer.confirm ?? "Claude Code asks whether to switch.")
                return
            }
            // The statusline follows within half a second.
            for _ in 0..<20 where before == (current()?.modelID, current()?.effort) { try? await Task.sleep(for: .milliseconds(100)) }
        } catch {
            problem = sentence(error)
        }
    }

    private func sentence(_ error: any Error) -> String {
        if let e = error as? DaemonClientError, e.status == 404, e.localizedDescription.contains("no route") {
            return tooOld
        }
        return HumanError.describe(error).sentence
    }

    // MARK: Words

    /// `default` is one of the others under another name: shown only when it is not.
    nonisolated static func distinct(_ models: [ClaudeModel]) -> [ClaudeModel] {
        models.filter { m in m.id != "default" || !models.contains { $0.id != m.id && $0.modelID != nil && $0.modelID == m.modelID } }
    }

    nonisolated static func inUse(_ models: [ClaudeModel], _ line: Statusline?) -> ClaudeModel? {
        guard let id = line?.modelID else { return nil }
        return models.first { $0.modelID == id }
    }

    /// "Opus 5.6" and "For complex work", from "Opus" and "Opus 5.6 · For complex work · $5 / $25".
    nonisolated static func words(_ model: ClaudeModel) -> (title: String, detail: String?) {
        let parts = (model.description ?? "").components(separatedBy: " · ").filter { !$0.isEmpty }
        if let first = parts.first, first.hasPrefix(model.name) { return (first, parts.dropFirst().first) }
        return (model.name, parts.first)
    }

    nonisolated static func effort(_ level: String) -> String { level == "xhigh" ? "X-High" : level.prefix(1).uppercased() + level.dropFirst() }

    /// Beside each other, whole words on a phone and in the Mac's popover. More are a menu.
    nonisolated static func fitsInARow(_ levels: [String]) -> Bool { levels.count <= 5 }

    /// "Opus 5.6" for the pill: without "(1M context)".
    nonisolated static func short(_ name: String) -> String {
        name.firstIndex(of: "(").map { name[..<$0].trimmingCharacters(in: .whitespaces) } ?? name
    }
}
