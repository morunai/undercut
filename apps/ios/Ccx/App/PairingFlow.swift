import Foundation
import Observation

/// Why pairing stopped, with what to do next. Every case maps to a screen with actions (`PairingView`).
enum PairingFailure: Equatable, Sendable {
    /// The code is not 8 characters of the Mac's alphabet.
    case invalidCode
    /// No address to try (manual entry left empty or invalid).
    case noAddress
    /// Nothing answered, and this iPhone has no Tailscale address.
    case tailscaleOff(tried: [String])
    /// Nothing answered on any address (Mac asleep, ccx not running, different tailnet).
    case unreachable(tried: [String])
    /// 403: the Mac said the code is wrong.
    case wrongCode
    /// 404 / `expired`: no pairing window, or it timed out.
    case codeExpired
    /// The Mac clicked Don't Allow.
    case denied
    /// 429.
    case rateLimited
    /// The answer came from a different Mac than the QR code's (fingerprint mismatch).
    case wrongMac
    /// 403 "from this Mac": only the simulator on the Mac itself can hit this.
    case fromThisMac
    /// 403 `peer_forbidden`: the Mac allows only devices of its own Tailscale account.
    case otherAccount
    case other(String)

    /// A Mac pairs with another Mac through the same flow: its messages name it, not an iPhone.
    #if os(macOS)
    static let onMac = true
    #else
    static let onMac = false
    #endif
    static let thisDevice = onMac ? "this Mac" : "this iPhone"

    var title: String {
        switch self {
        case .invalidCode: "Check the code"
        case .noAddress: "Enter your Mac's address"
        case .tailscaleOff: "Tailscale isn't connected"
        case .unreachable: "Can't reach your Mac"
        case .wrongCode: "That code didn't match"
        case .codeExpired: "The code expired"
        case .denied: "Your Mac said no"
        case .rateLimited: "Too many attempts"
        case .wrongMac: "That's a different Mac"
        case .fromThisMac: Self.onMac ? "That's this Mac's own link" : "Pair from your iPhone"
        case .otherAccount: "Different Tailscale account"
        case .other: "Pairing didn't work"
        }
    }

    var message: String {
        switch self {
        case .invalidCode:
            "The code has 8 letters and digits, like K7Q2-M9XD. It's next to the QR code in \(Brand.name) on your Mac."
        case .noAddress:
            "Type your Mac's Tailscale name (like studio.tail1234.ts.net) or its 100.x address. \(Brand.name) on the Mac shows it under the QR code."
        case .tailscaleOff(let tried):
            "\(Brand.name) reaches your Mac only over Tailscale, and \(Self.thisDevice) isn't connected to it. Open Tailscale, turn it on, then try again. (Tried \(Self.list(tried)).)"
        case .unreachable(let tried):
            "Tried \(Self.list(tried)). Check that your Mac is awake, \(Brand.name) is running, and both devices are signed in to the same tailnet."
        case .wrongCode:
            "Check the code on your Mac and type it again. After 5 wrong tries the Mac closes the code."
        case .codeExpired:
            "Codes work once and last 5 minutes. On your Mac, choose Pair Device… (Shift-Command-P) for a new one."
        case .denied:
            "Someone chose Don't Allow on the Mac. Start again if that was a mistake."
        case .rateLimited:
            "Your Mac stopped answering pairing requests from \(Self.thisDevice) for a few minutes. Wait, then try again."
        case .wrongMac:
            "The Mac that answered isn't the one whose code you scanned. Check that you're on the right tailnet, then scan again."
        case .fromThisMac:
            Self.onMac ? "To work on another Mac from here, choose Pair Device… on that Mac, copy its link and paste it here."
                : "This request came from the Mac itself. Pair from the iPhone over Tailscale."
        case .otherAccount:
            "\(Self.onMac ? "This Mac" : "This iPhone") is signed in to Tailscale with another account than the Mac you want to reach. Sign in with the same one on both, then try again."
        case .other(let why):
            why
        }
    }

    /// Whether "Open Tailscale" is offered.
    var suggestsTailscale: Bool {
        switch self {
        case .tailscaleOff, .unreachable, .otherAccount: true
        default: false
        }
    }

    /// A new code is needed (the old one is spent or closed).
    var needsNewCode: Bool {
        switch self {
        case .codeExpired, .denied, .wrongMac: true
        default: false
        }
    }

    private static func list(_ hosts: [String]) -> String {
        hosts.isEmpty ? "no address" : hosts.joined(separator: ", ")
    }
}

enum PairingPhase: Equatable, Sendable {
    /// Choose Scan code / Enter code.
    case start
    /// Sending the code to `host`.
    case claiming(host: String)
    /// "Approve on your Mac".
    case waiting(Waiting)
    /// Approved: the device token is saved.
    case paired(DaemonEndpoint)
    case failed(PairingFailure)

    struct Waiting: Equatable, Sendable {
        var macName: String
        var deviceName: String
        var fingerprint: String
        var expiresAt: Date
        /// The last poll failed to reach the Mac (still waiting, retrying).
        var reconnecting = false
    }
}

/// Phone side of pairing (api-changes §Q1): claim the code on the first address that answers, then poll about once
/// a second until the Mac approves, denies or the claim expires. The device token arrives once and is handed to
/// `onApproved` (the Keychain) before anything else happens.
@MainActor
@Observable
final class PairingFlow {
    private(set) var phase: PairingPhase = .start
    /// The last target tried (Try again, the host picker).
    private(set) var target: PairingTarget?

    @ObservationIgnored private let api: any PairingAPI
    @ObservationIgnored private let pollInterval: Duration
    @ObservationIgnored private let hasTailnet: @Sendable () -> Bool
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private var task: Task<Void, Never>?
    /// Save the device token (Keychain). Throwing fails the pairing (nothing saved means nothing paired).
    @ObservationIgnored var onApproved: (DaemonEndpoint) throws -> Void = { _ in }

    /// Poll failures in a row before giving up as unreachable.
    static let maxPollFailures = 15

    init(api: any PairingAPI, pollInterval: Duration = .seconds(1),
         hasTailnet: @escaping @Sendable () -> Bool = { TailnetProbe.hasTailscaleAddress() },
         now: @escaping () -> Date = { .now }) {
        self.api = api
        self.pollInterval = pollInterval
        self.hasTailnet = hasTailnet
        self.now = now
    }

    func start(_ target: PairingTarget, deviceName: String) {
        task?.cancel()
        self.target = target
        task = Task { await run(target, deviceName: deviceName) }
    }

    /// Back to the start (Cancel, Start over). A claim already made simply expires on the Mac.
    func reset() {
        task?.cancel()
        task = nil
        phase = .start
    }

    /// Runs to completion (tests await this instead of `start`).
    func run(_ target: PairingTarget, deviceName rawName: String) async {
        self.target = target
        let deviceName = rawName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "iPhone" : rawName
        guard PairingCode.isComplete(target.code) else { return phase = .failed(.invalidCode) }
        let urls = target.hosts.compactMap { host in target.baseURL(host: host).map { (host, $0) } }
        guard !urls.isEmpty else { return phase = .failed(.noAddress) }

        // 1. Claim on the first address that answers.
        var claimed: (url: URL, response: PairingClaimResponse)?
        for (host, url) in urls {
            if Task.isCancelled { return }
            phase = .claiming(host: host)
            do {
                let response = try await api.claim(baseURL: url, code: PairingCode.normalize(target.code), deviceName: deviceName)
                claimed = (url, response)
                break
            } catch let error as DaemonClientError {
                if Task.isCancelled { return }
                return phase = .failed(Self.failure(error))
            } catch {
                if Task.isCancelled { return }
                continue // not reachable on this address: try the next one
            }
        }
        guard let (baseURL, claim) = claimed else {
            let tried = urls.map(\.0)
            let viaTailnet = tried.contains(where: TailnetProbe.isTailnetHost)
            return phase = .failed(viaTailnet && !hasTailnet() ? .tailscaleOff(tried: tried) : .unreachable(tried: tried))
        }
        if let expected = target.fingerprint, expected != claim.fingerprint { return phase = .failed(.wrongMac) }

        // 2. Wait for the Mac.
        var waiting = PairingPhase.Waiting(macName: claim.name ?? target.macName ?? "your Mac", deviceName: deviceName,
                                           fingerprint: claim.fingerprint, expiresAt: Date(epochMs: claim.expiresAt))
        phase = .waiting(waiting)
        var failures = 0
        while !Task.isCancelled {
            try? await Task.sleep(for: pollInterval)
            if Task.isCancelled { return }
            if now() >= waiting.expiresAt { return phase = .failed(.codeExpired) }
            let answer: PairingPollResponse
            do {
                answer = try await api.poll(baseURL: baseURL, pollToken: claim.pollToken)
            } catch let error as DaemonClientError {
                if Task.isCancelled { return }
                return phase = .failed(error.status == 404 ? .codeExpired : Self.failure(error))
            } catch {
                if Task.isCancelled { return }
                failures += 1
                if failures >= Self.maxPollFailures { return phase = .failed(.unreachable(tried: [baseURL.host() ?? ""])) }
                waiting.reconnecting = true
                phase = .waiting(waiting)
                continue
            }
            failures = 0
            if answer.fingerprint != claim.fingerprint { return phase = .failed(.wrongMac) }
            switch answer.status {
            case .pending:
                waiting.reconnecting = false
                waiting.expiresAt = Date(epochMs: answer.expiresAt)
                phase = .waiting(waiting)
            case .approved:
                guard let token = answer.token, !token.isEmpty else { return phase = .failed(.other("The Mac approved, but no key arrived. Pair again.")) }
                let endpoint = DaemonEndpoint(baseURL: baseURL, token: token, deviceId: answer.deviceID, macName: waiting.macName)
                do {
                    try onApproved(endpoint)
                } catch {
                    return phase = .failed(.other(PairingFailure.onMac ? "Paired, but this Mac couldn't save the key. Pair again."
                        : "Paired, but this iPhone couldn't save the key in its Keychain. Pair again."))
                }
                return phase = .paired(endpoint)
            case .denied:
                return phase = .failed(.denied)
            case .expired:
                return phase = .failed(.codeExpired)
            }
        }
    }

    static func failure(_ error: DaemonClientError) -> PairingFailure {
        switch error.status {
        case 403:
            let message = error.localizedDescription.lowercased()
            // Older daemons say it only in words.
            if error.code == ErrorCode.peerForbidden.rawValue || message.contains("tailscale peer") { return .otherAccount }
            return message.contains("this mac") ? .fromThisMac : .wrongCode
        case 404: return .codeExpired
        case 429: return .rateLimited
        default: return .other(HumanError.describe(error).sentence)
        }
    }
}
