import Foundation
import Observation

/// What each thread's work changed, as the info panel last read it (`GET /v1/threads/:id/changes`). Asked for only by a
/// visible panel; the last answer stays while a newer one is read, so nothing jumps.
@MainActor
@Observable
final class ThreadChangesModel {
    private(set) var answers: [String: ThreadChanges] = [:]
    /// Threads whose last read failed (git timed out, no folder access).
    private(set) var failed: Set<String> = []
    @ObservationIgnored private let api: any DaemonAPI
    static let kept = 20

    init(api: any DaemonAPI) { self.api = api }

    func load(_ threadId: String) async {
        do {
            let changes = try await api.threadChanges(id: threadId)
            // Two requests can answer out of order.
            if let changes, let known = answers[threadId], changes.readAt < known.readAt { return }
            if answers.count >= Self.kept, answers[threadId] == nil { answers.removeAll() }
            answers[threadId] = changes
            failed.remove(threadId)
        } catch {
            // Another thread was selected, or the panel closed.
            if !Task.isCancelled { failed.insert(threadId) }
        }
    }
}

extension ThreadChanges {
    var isEmpty: Bool { fileCount == 0 && uncommitted.files == 0 }

    /// "12 files vs main · 3 not committed"; without a base all of it is uncommitted.
    var summary: String {
        let files = Self.files(fileCount)
        guard let base else { return "\(files) not committed" }
        return "\(files) vs \(base)" + (uncommitted.files == 0 ? "" : " · \(uncommitted.files.formatted()) not committed")
    }

    /// The numbers in words, for the tooltip.
    var details: String {
        var lines = [base == nil ? "Not committed yet: \(Self.lines(added, removed))"
                                 : "Since the branch left \(base ?? ""): \(Self.lines(added, removed))"]
        if base != nil, uncommitted.files > 0 {
            lines.append("Not committed yet: \(Self.files(uncommitted.files)), \(Self.lines(uncommitted.added, uncommitted.removed))")
        }
        if partial == true { lines.append("Some of it is too large to count: it is at least this much.") }
        return lines.joined(separator: "\n")
    }

    static func files(_ n: Int) -> String { "\(n.formatted()) file\(n == 1 ? "" : "s")" }
    static func lines(_ added: Int, _ removed: Int) -> String { "\(added.formatted()) added, \(removed.formatted()) removed" }
}

/// A port something in the thread listens on, and the command of the drawer terminal it runs in, when it does.
struct ThreadServer: Equatable, Identifiable {
    var port: Int
    var command: String?
    var id: Int { port }

    static func list(ports: [Int]?, terminals: [AuxTerminal]) -> [ThreadServer] {
        SidebarModel.userPorts(ports).map { port in
            ThreadServer(port: port, command: terminals.first { $0.ports.contains(port) }.map { $0.command ?? $0.title })
        }
    }
}
