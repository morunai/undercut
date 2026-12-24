import AppKit
import CoreImage
import CoreImage.CIFilterBuiltins
import Observation

/// "Pair iPhone" (Q1): the pairing window (QR code, the code to type, reachability), the phones waiting for Allow,
/// and the paired devices list.
@MainActor
@Observable
final class PairingModel {
    private(set) var offer: PairingOffer?
    private(set) var loading = false
    private(set) var problem: String?
    private(set) var devices: [Device] = []
    private(set) var devicesLoaded = false
    /// The device just approved (success state in the sheet).
    private(set) var justPaired: Device?

    @ObservationIgnored private let api: any DaemonAPI
    @ObservationIgnored private var refreshTask: Task<Void, Never>?

    init(api: any DaemonAPI) {
        self.api = api
    }

    /// Open (or replace) the pairing window.
    func start() async {
        loading = true
        problem = nil
        justPaired = nil
        defer { loading = false }
        do {
            offer = try await api.createPairingOffer()
            scheduleReachabilityRefresh()
        } catch DaemonClientError.http(404, _, _) {
            offer = nil
            problem = "This \(Brand.name) background service can't pair phones yet. Update it in Settings › Background Service."
        } catch {
            offer = nil
            problem = ErrorText.humanize(error).sentence
        }
    }

    /// Waits for the code to run out, then replaces it. Without an answer the old one stays, marked expired.
    func renewWhenExpired() async {
        guard let offer else { return }
        let left = Double(offer.expiresAt) / 1000 - Date.now.timeIntervalSince1970
        if left > 0 { try? await Task.sleep(for: .seconds(left)) }
        guard !Task.isCancelled, self.offer?.expiresAt == offer.expiresAt else { return }
        loading = true
        defer { loading = false }
        if let next = try? await api.createPairingOffer(), self.offer != nil {
            self.offer = next
            scheduleReachabilityRefresh()
        }
    }

    /// The sheet closed: close the window (claims already made stay answerable).
    func cancel() {
        refreshTask?.cancel()
        refreshTask = nil
        guard offer != nil else { return }
        offer = nil
        Task { try? await api.cancelPairing() }
    }

    func expired(now: Date) -> Bool {
        guard let offer else { return false }
        return Double(offer.expiresAt) / 1000 <= now.timeIntervalSince1970
    }

    func secondsLeft(now: Date) -> Int {
        guard let offer else { return 0 }
        return max(0, Int((Double(offer.expiresAt) / 1000 - now.timeIntervalSince1970).rounded(.up)))
    }

    /// Tailscale connected but the daemon not listening yet (it binds within 30 s): ask again until it is.
    private func scheduleReachabilityRefresh() {
        refreshTask?.cancel()
        guard let offer, !offer.reachability.ok,
              offer.reachability.problems.contains(where: { $0.code == .tailscaleNotListening }) else { return }
        refreshTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            guard let self, !Task.isCancelled, self.offer != nil else { return }
            await self.start()
        }
    }

    func noteApproved(_ device: Device?) {
        justPaired = device
        Task { await loadDevices() }
    }

    func loadDevices() async {
        if let list = try? await api.listDevices() {
            devices = list.sorted { $0.createdAt > $1.createdAt }
            devicesLoaded = true
        }
    }

    func revoke(_ id: String) async -> String? {
        do {
            try await api.revokeDevice(id: id)
            devices.removeAll { $0.id == id }
            return nil
        } catch {
            return ErrorText.humanize(error).sentence
        }
    }

    func dropDevice(_ id: String) {
        devices.removeAll { $0.id == id }
    }

    // MARK: Presentation helpers

    /// "K7Q2-M9XD"
    static func formattedCode(_ code: String) -> String {
        let plain = code.replacingOccurrences(of: "-", with: "").uppercased()
        guard plain.count == 8 else { return code.uppercased() }
        return "\(plain.prefix(4))-\(plain.suffix(4))"
    }

    /// The QR code of `PairingOffer.qr` (crisp: integer scaling of the module grid).
    static func qrImage(_ text: String, size: CGFloat) -> NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let scale = max(1, floor(size / output.extent.width))
        let scaled = output.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        let rep = NSCIImageRep(ciImage: scaled)
        let image = NSImage(size: rep.size)
        image.addRepresentation(rep)
        return image
    }

    /// One plain-language explanation and action per reachability problem.
    struct Advice: Equatable {
        enum Action: Equatable { case openTailscale, downloadTailscale, none }
        var title: String
        var detail: String
        var action: Action
    }

    static func advice(_ r: PairingReachability) -> [Advice] {
        // It listens, but cannot ask Tailscale who connects, and so refuses everyone. The daemon has no code for it:
        // an app that does not know a code would lose the whole answer.
        if !r.ok, r.problems.isEmpty, r.tailscale.listening, !r.tailscale.installed {
            return [Advice(title: "Tailscale's command is missing",
                           detail: "Tailscale is connected, but \(Brand.name) needs its command-line tool to check who connects. Open Tailscale's settings on this Mac, install the CLI there, then come back.",
                           action: .openTailscale)]
        }
        return r.problems.map { p in
            switch p.code {
            case .tailscaleMissing:
                Advice(title: "Tailscale isn't installed on this Mac",
                       detail: "Your iPhone reaches this Mac through Tailscale, a free private network between your own devices. Install it here and on the iPhone, sign in with the same account on both, then come back.",
                       action: .downloadTailscale)
            case .tailscaleStopped:
                Advice(title: "Tailscale is installed but not connected",
                       detail: "Open Tailscale and connect. \(Brand.name) picks it up by itself within a few seconds.",
                       action: .openTailscale)
            case .tailscaleNotListening:
                Advice(title: "Almost there",
                       detail: "Tailscale is connected. \(Brand.name) starts listening on it within 30 seconds; this updates by itself.",
                       action: .none)
            case .tailscaleDisabled:
                Advice(title: "Phone access is turned off for this \(Brand.name)",
                       detail: "This copy of \(Brand.name)'s background service runs with Tailscale switched off, so no phone can reach it. The code below works once it is turned on.",
                       action: .none)
            }
        }
    }

    static let tailscaleDownload = URL(string: "https://tailscale.com/download/mac")!

    static func openTailscale() {
        for id in ["io.tailscale.ipn.macsys", "io.tailscale.ipn.macos"] {
            if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) {
                NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
                return
            }
        }
        NSWorkspace.shared.open(tailscaleDownload)
    }
}
