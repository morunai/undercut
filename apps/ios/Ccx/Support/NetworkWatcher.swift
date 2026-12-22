import Foundation
import Network

/// Tells when the phone moved to another network (Wi-Fi to cellular, a VPN coming up) or got one back, and at once
/// whether it has any.
@MainActor
final class NetworkWatcher {
    struct Path: Equatable, Sendable {
        var online: Bool
        var interfaces: [String]
    }

    private let monitor = NWPathMonitor()
    private var last: Path?
    private var settling: Task<Void, Never>?

    init(online: @escaping @MainActor (Bool) -> Void, changed: @escaping @MainActor () -> Void) {
        monitor.pathUpdateHandler = { [weak self] path in
            let new = Path(online: path.status == .satisfied, interfaces: path.availableInterfaces.map(\.name))
            Task { @MainActor in
                online(new.online)
                self?.update(new, changed)
            }
        }
        monitor.start(queue: DispatchQueue(label: "ccx.network"))
    }

    deinit { monitor.cancel() }

    private func update(_ new: Path, _ changed: @escaping @MainActor () -> Void) {
        defer { last = new }
        guard Self.isWorthReconnecting(from: last, to: new) else { return }
        // A change comes as a burst of updates.
        settling?.cancel()
        settling = Task {
            try? await Task.sleep(for: .milliseconds(300))
            if !Task.isCancelled { changed() }
        }
    }

    /// Not the first report (the app is connecting anyway), and not losing the network: nothing to connect with.
    nonisolated static func isWorthReconnecting(from old: Path?, to new: Path) -> Bool {
        guard let old, new.online else { return false }
        return !old.online || old.interfaces != new.interfaces
    }
}
