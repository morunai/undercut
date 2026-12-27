import Foundation
import Observation

/// Giving a thread to another agent: the text that would be sent, then the request. Nothing changes before `send`.
@MainActor
@Observable
final class HandoffDraft {
    /// AgentInfo.id of the agent that takes over.
    let to: String
    private(set) var preview: HandoffPreview?
    private(set) var problem: String?
    private(set) var isSending = false
    var note: String
    @ObservationIgnored private let makePreview: () async throws -> HandoffPreview
    @ObservationIgnored private let handOver: (HandoffRequest) async throws -> Void
    @ObservationIgnored private let sentence: (any Error) -> String

    /// What the daemon takes, in bytes: a word in Vietnamese has more of them than letters.
    static let noteLimit = 4096
    /// Where to look when no answer came.
    nonisolated static let look = "The thread's mark changes when it is done."

    /// `note`: of a handoff that did not get through.
    init(to: String, note: String = "", load: @escaping () async throws -> HandoffPreview, handOver: @escaping (HandoffRequest) async throws -> Void,
         sentence: @escaping (any Error) -> String) {
        self.to = to
        self.note = note
        self.makePreview = load
        self.handOver = handOver
        self.sentence = sentence
    }

    private var trimmedNote: String { note.trimmingCharacters(in: .whitespacesAndNewlines) }
    var noteIsTooLong: Bool { trimmedNote.utf8.count > Self.noteLimit }
    var canSend: Bool { preview != nil && !isSending && !noteIsTooLong }

    func load() async {
        problem = nil
        await fetch()
    }

    private func fetch() async {
        do {
            preview = try await makePreview()
        } catch {
            preview = nil
            problem = sentence(error)
        }
    }

    /// True once the other agent has the thread. Refused (the conversation went on, its agent began to work): the new text
    /// is fetched and shown with the reason, and only another click sends it.
    func send() async -> Bool {
        guard canSend, let preview else { return false }
        isSending = true
        problem = nil
        defer { isSending = false }
        // Only a turn the sheet spoke of is stopped.
        let stops = preview.warnings.contains { $0.kind == "working" }
        do {
            try await handOver(HandoffRequest(digest: preview.digest, note: trimmedNote.isEmpty ? nil : trimmedNote, stopWork: stops ? true : nil, to: to))
            return true
        } catch {
            let refused = if case DaemonClientError.http(409, _, _) = error { true } else { false }
            let why = sentence(error)
            if refused { await fetch() }
            // The reason of the refusal, unless there is no text any more either.
            if self.preview != nil { problem = why }
            return false
        }
    }
}

extension HandoffPreview {
    /// "6 KB".
    var size: String { "\(max(1, (text.utf8.count + 512) / 1024)) KB" }

    var secrets: String {
        switch removedSecrets {
        case 0: "No passwords or keys were found in it. Some may have been missed."
        case 1: "1 password or key was removed. Others may have been missed."
        case let n: "\(n) passwords or keys were removed. Others may have been missed."
        }
    }

    /// What will happen, in the words of both apps.
    static func explained(from: String, to: String, place: String, resumes: Bool) -> String {
        "\(from) stops here. \(to) continues in the same \(place)."
            + (resumes ? " It goes back to its earlier conversation and gets what happened since." : "")
    }
}
