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
    /// Which try this is: a report of an earlier one says nothing about it.
    var attempt = 0
    /// A small file is there before its card could be read: shown only once it takes a moment, or failed.
    var visible = false

    var fraction: Double { total > 0 ? min(1, Double(sent) / Double(total)) : 0 }

    var status: String {
        switch phase {
        case .sending: sent == 0 && total > 0 ? "Connecting to the other Mac…" : "\(Self.size(sent)) of \(Self.size(total))"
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
    /// How long a try may go without sending a byte before a new connection is made, and the pause after one that broke.
    /// The try after the last of them has all the time it wants.
    @ObservationIgnored var patience: [Duration] = [.seconds(4), .seconds(8), .seconds(15)]
    @ObservationIgnored var pause: Duration = .seconds(1)
    @ObservationIgnored private var tasks: [UUID: Task<String, any Error>] = [:]
    @ObservationIgnored private var cancelled: Set<UUID> = []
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
            cancelled.remove(id)
            items.removeAll { $0.id == id }
        }
        var tries = 0, attempt = 0, timedOut = false
        while true {
            attempt += 1
            update(id) { [attempt] in $0.attempt = attempt; $0.phase = .sending; $0.sent = 0 }
            let task = Task { @MainActor in
                try await sender(file) { [weak self, attempt] sent, total in
                    Task { @MainActor in self?.progress(id, attempt: attempt, sent: sent, total: total) }
                }
            }
            tasks[id] = task
            // A connection over a relay can hang before it carries anything; another one usually gets through.
            var stuck = false
            let watch = size > 0 && tries < patience.count ? Task { @MainActor [patience] in
                try await Task.sleep(for: patience[tries])
                guard let item = items.first(where: { $0.id == id }), item.phase == .sending, item.sent == 0 else { return }
                stuck = true
                task.cancel()
            } : nil
            let result = await task.result
            watch?.cancel()
            tasks[id] = nil
            switch result {
            case .success(let path):
                return path
            case .failure(let error):
                if cancelled.contains(id) || !stuck && (task.isCancelled || error is CancellationError) { return nil }
                // Silence has cost its time already: once more, and only for what is small.
                let isSilence = (error as? URLError)?.code == .timedOut && !timedOut && size < 1_000_000
                if tries < patience.count, stuck || isSilence || Self.isBroken(error) {
                    tries += 1
                    if isSilence { timedOut = true }
                    if !stuck { try? await Task.sleep(for: pause) }
                    if cancelled.contains(id) { return nil }
                    continue
                }
                (tries, timedOut) = (0, false)
                update(id) { $0.phase = .failed(Self.explain(error)); $0.visible = true }
                guard await withCheckedContinuation({ decisions[id] = $0 }) else { return nil }
            }
        }
    }

    /// Stops a send, or dismisses one that failed.
    func cancel(_ id: UUID) {
        cancelled.insert(id)
        tasks[id]?.cancel()
        decisions.removeValue(forKey: id)?.resume(returning: false)
    }

    func retry(_ id: UUID) {
        decisions.removeValue(forKey: id)?.resume(returning: true)
    }

    private func progress(_ id: UUID, attempt: Int, sent: Int64, total: Int64) {
        update(id) {
            // A report that arrives after the failure or out of order changes nothing.
            guard $0.attempt == attempt, $0.phase == .sending, sent >= $0.sent else { return }
            $0.sent = sent
            if total > 0 { $0.total = total }
            if $0.total > 0, sent >= $0.total { $0.phase = .confirming }
        }
    }

    private func update(_ id: UUID, _ change: (inout FileSend) -> Void) {
        guard let i = items.firstIndex(where: { $0.id == id }) else { return }
        change(&items[i])
    }

    /// The network's fault, not the file's or the other Mac's: worth another try without asking.
    private static func isBroken(_ error: any Error) -> Bool {
        switch (error as? URLError)?.code {
        case .networkConnectionLost?, .cannotConnectToHost?, .cannotFindHost?, .dnsLookupFailed?, .notConnectedToInternet?: true
        default: false
        }
    }

    static func explain(_ error: any Error) -> String {
        if let error = error as? DaemonClientError, error.status == 413 { return "Too big: at most 50 MB can be sent." }
        switch (error as? URLError)?.code {
        case .timedOut?: return "The other Mac stopped answering."
        case .networkConnectionLost?, .notConnectedToInternet?: return "The connection was lost."
        case .cannotConnectToHost?, .cannotFindHost?, .dnsLookupFailed?: return "Can't reach the other Mac."
        default: return error.localizedDescription
        }
    }
}
