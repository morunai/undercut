import Foundation

/// Applies an event stream in batches: everything that arrived while the main actor was busy goes in at once, then at most
/// one batch per `interval`. QA P1: applied one event per run-loop turn, each with a full SwiftUI update, a burst (195
/// terminals created, exited, their project deleted) left the Mac's sidebar 80 s behind the daemon at 90% CPU. Decoding stays
/// off the main actor (the client).
enum EventBatches {
    /// `prepare` runs off the main actor on each event before it is queued: work a view would otherwise do on it.
    @MainActor
    static func drain<Event: Sendable>(_ stream: AsyncStream<Event>, interval: @MainActor () -> Duration,
                                       prepare: (@Sendable (Event) -> Void)? = nil, apply: @MainActor ([Event]) -> Void) async {
        let inbox = EventQueue<Event>()
        let (wake, waker) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        let pump = Task.detached {
            for await event in stream {
                prepare?(event)
                if inbox.push(event) { waker.yield() }
            }
            waker.finish()
        }
        defer { pump.cancel() }
        for await _ in wake {
            apply(inbox.take())
            // Leading edge: a lone event is applied at once; during a burst the next batch collects meanwhile.
            let interval = interval()
            if interval > .zero { try? await Task.sleep(for: interval) }
        }
        apply(inbox.take())
    }
}

/// Events received off the main actor, taken by the store as one batch.
final class EventQueue<Event: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var pending: [Event] = []

    /// Adds an event; true when the inbox was empty (the consumer has to be woken).
    func push(_ event: Event) -> Bool {
        lock.withLock {
            pending.append(event)
            return pending.count == 1
        }
    }

    /// Everything received so far, oldest first.
    func take() -> [Event] {
        lock.withLock {
            let taken = pending
            pending = []
            return taken
        }
    }
}
