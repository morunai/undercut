import Foundation
import Observation

/// Which daemon the app talks to: the mock (launch argument), the endpoint saved in the Keychain, or none yet
/// (pairing screen). Switching daemons builds a fresh `AppStore`; nothing else carries over.
@MainActor
@Observable
final class AppModel {
    private(set) var store: AppStore?
    private(set) var endpoint: DaemonEndpoint?
    /// Why the pairing screen is showing again (this iPhone was unpaired on the Mac).
    private(set) var notice: Notice?
    /// This iPhone has no network at all.
    private(set) var phoneOffline: Bool
    /// Notifications were refused on this iPhone.
    private(set) var notificationsDenied = false
    let options: LaunchOptions
    /// The pairing state machine (one per pairing screen visit).
    private(set) var pairing: PairingFlow

    enum Notice: Equatable {
        case revoked(macName: String?)

        var title: String { "This iPhone was unpaired" }
        var message: String {
            switch self {
            case .revoked(let name):
                "\(name ?? "Your Mac") removed this iPhone from its devices, so its key no longer works. Pair again to reconnect."
            }
        }
    }

    @ObservationIgnored private let configStore: DaemonConfigStore

    init(options: LaunchOptions, configStore: DaemonConfigStore = DaemonConfigStore()) {
        self.options = options
        self.configStore = configStore
        phoneOffline = options.phoneOffline
        pairing = Self.makePairing(options)
        if options.resetConfig { configStore.delete() }
        if options.mockPairing != nil {
            // Pairing screen first; the mock daemon once paired.
        } else if options.usesMock {
            store = makeStore(client: options.makeMockClient())
            if options.mockError {
                store?.lastError = AppError(message: "Couldn't rename the thread. Your Mac didn't answer in time.",
                                            details: "The request timed out.")
            }
        } else if let saved = configStore.load() {
            endpoint = saved
            store = makeStore(client: LiveDaemonClient(endpoint: saved))
        }
        wirePairing()
    }

    var isMock: Bool { options.usesMock || options.mockPairing != nil }

    private static func makePairing(_ options: LaunchOptions) -> PairingFlow {
        if let outcome = options.mockPairing {
            return PairingFlow(api: MockPairingAPI(outcome: outcome), pollInterval: .milliseconds(700), hasTailnet: { true })
        }
        return PairingFlow(api: LivePairingAPI())
    }

    private func wirePairing() {
        pairing.onApproved = { [weak self] endpoint in
            guard let self else { return }
            if self.options.mockPairing == nil { try self.configStore.save(endpoint) }
        }
    }

    private func makeStore(client: any DaemonClient) -> AppStore {
        let folder = DraftStore.folder(mock: isMock)
        if isMock, !options.keepDrafts { try? FileManager.default.removeItem(at: folder) }
        let drafts = DraftStore(client: client, folder: folder)
        drafts.sweepFiles()
        let store = AppStore(client: client, drafts: drafts)
        store.onRevoked = { [weak self] in self?.revoked() }
        store.onAttention = { Notifier.shared.post($0) }
        return store
    }

    /// The paired screen's Continue: switch to the daemon whose device token was just saved.
    func finishPairing(_ endpoint: DaemonEndpoint) {
        notice = nil
        store?.stop()
        self.endpoint = endpoint
        if options.mockPairing != nil {
            store = makeStore(client: options.makeMockClient())
        } else {
            store = makeStore(client: LiveDaemonClient(endpoint: endpoint))
        }
        Task {
            await Notifier.shared.requestAuthorization()
            await checkNotifications()
        }
    }

    func hasNetwork(_ online: Bool) { phoneOffline = !online || options.phoneOffline }

    func checkNotifications() async {
        let denied = await Notifier.shared.isDenied()
        notificationsDenied = denied || options.notificationsDenied
    }

    /// Checks the URL + token against the daemon (`GET /v1/state`), then saves them and switches to it.
    func connect(urlText: String, token rawToken: String) async throws {
        let url = try DaemonURLPolicy.parse(urlText)
        let token = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !token.isEmpty else { throw ConnectError.missingToken }
        let candidate = DaemonEndpoint(baseURL: url, token: token)
        let client = LiveDaemonClient(endpoint: candidate)
        do {
            _ = try await client.fetchState()
        } catch let error as DaemonClientError {
            throw error.status == 401 ? ConnectError.badToken : ConnectError.daemon(HumanError.describe(error).sentence)
        } catch {
            throw ConnectError.unreachable(HumanError.describe(error).sentence)
        }
        try configStore.save(candidate)
        store?.stop()
        notice = nil
        endpoint = candidate
        store = makeStore(client: client)
    }

    /// Forget the saved daemon and go back to pairing.
    func disconnect() {
        store?.stop()
        store = nil
        endpoint = nil
        configStore.delete()
        pairing.reset()
    }

    /// The Mac revoked this iPhone's device token: forget it and explain on the pairing screen.
    private func revoked() {
        let name = endpoint?.macName
        disconnect()
        notice = .revoked(macName: name)
    }

    enum ConnectError: Error, LocalizedError, Equatable {
        case missingToken
        case badToken
        case unreachable(String)
        case daemon(String)

        var errorDescription: String? {
            switch self {
            case .missingToken: "Paste the token: run ccx token on your Mac (it prints the token itself)."
            case .badToken: "Your Mac didn't accept this token. Run ccx token on the Mac and paste exactly what it prints."
            case .unreachable(let why): why
            case .daemon(let why): why
            }
        }
    }
}
