import Foundation

/// One file on its way to another Mac.
struct FileSend: Identifiable, Equatable {
    enum Phase: Equatable {
        case sending
        /// Handed over whole; the other Mac has not confirmed it yet (on a slow link much of it may still be in transit).
        case confirming
        case failed(String)
    }

    let id: UUID
    var name: String
    var sent: Int64 = 0
    var total: Int64
    var phase: Phase = .sending
    /// A small file is there before its card could be read: shown only once it takes a moment, or failed.
    var visible = false

    var fraction: Double { total > 0 ? min(1, Double(sent) / Double(total)) : 0 }

    var status: String {
        switch phase {
        case .sending: "\(Self.size(sent)) of \(Self.size(total))"
        case .confirming: "Waiting for the other Mac…"
        case .failed(let why): why
        }
    }

    private static func size(_ bytes: Int64) -> String { bytes.formatted(.byteCount(style: .file)) }
}

/// Files dropped or pasted into another Mac's terminals, while they are sent (`FileSendsView`): progress, Cancel, and
/// Retry when one failed. A quick send never shows (`FileSend.visible`).
@MainActor
@Observable
final class FileSends {
    /// Sends one file, reporting (sent, total) bytes; returns its path on the other Mac.
    typealias Sender = @MainActor (URL, @escaping @Sendable (Int64, Int64) -> Void) async throws -> String

    private(set) var items: [FileSend] = []
    static let quietTime: Duration = .milliseconds(300)
    @ObservationIgnored private var tasks: [UUID: Task<String, any Error>] = [:]
    @ObservationIgnored private var decisions: [UUID: CheckedContinuation<Bool, Never>] = [:]

    /// Sends `file`, waiting for Retry or Cancel after a failure. nil: cancelled.
    func send(_ file: URL, with sender: @escaping Sender) async -> String? {
        let size = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? Int64) ?? 0
        let id = UUID()
        items.append(FileSend(id: id, name: file.lastPathComponent, total: size))
        let reveal = Task { [weak self] in
            try await Task.sleep(for: Self.quietTime)
            self?.update(id) { $0.visible = true }
        }
        defer {
            reveal.cancel()
            items.removeAll { $0.id == id }
        }
        while true {
            let task = Task { @MainActor in
                try await sender(file) { [weak self] sent, total in
                    Task { @MainActor in self?.progress(id, sent: sent, total: total) }
                }
            }
            tasks[id] = task
            let result = await task.result
            tasks[id] = nil
            switch result {
            case .success(let path):
                return path
            case .failure(let error):
                if task.isCancelled || error is CancellationError { return nil }
                update(id) { $0.phase = .failed(Self.explain(error)); $0.visible = true }
                guard await withCheckedContinuation({ decisions[id] = $0 }) else { return nil }
                update(id) { $0.phase = .sending; $0.sent = 0 }
            }
        }
    }

    /// Stops a send, or dismisses one that failed.
    func cancel(_ id: UUID) {
        tasks[id]?.cancel()
        decisions.removeValue(forKey: id)?.resume(returning: false)
    }

    func retry(_ id: UUID) {
        decisions.removeValue(forKey: id)?.resume(returning: true)
    }

    private func progress(_ id: UUID, sent: Int64, total: Int64) {
        update(id) {
            // A report that arrives after the failure or out of order changes nothing.
            guard $0.phase == .sending, sent >= $0.sent else { return }
            $0.sent = sent
            if total > 0 { $0.total = total }
            if $0.total > 0, sent >= $0.total { $0.phase = .confirming }
        }
    }

    private func update(_ id: UUID, _ change: (inout FileSend) -> Void) {
        guard let i = items.firstIndex(where: { $0.id == id }) else { return }
        change(&items[i])
    }

    static func explain(_ error: any Error) -> String {
        if let error = error as? DaemonClientError, error.status == 413 { return "Too big: at most 50 MB can be sent." }
        switch (error as? URLError)?.code {
        case .timedOut?: return "The other Mac stopped answering."
        case .networkConnectionLost?, .notConnectedToInternet?: return "The connection was lost."
        case .cannotConnectToHost?, .cannotFindHost?: return "Can't reach the other Mac."
        default: return error.localizedDescription
        }
    }
}
