import Foundation
import Observation

/// Which daemon the app talks to: the mock (launch argument), the endpoint saved in the Keychain, or none yet
/// (pairing screen). It talks to one Mac at a time; switching builds a fresh `AppStore`, nothing else carries over.
@MainActor
@Observable
final class AppModel {
    private(set) var store: AppStore?
    private(set) var endpoint: DaemonEndpoint?
    /// Every paired Mac, the one in use among them.
    private(set) var macs: [DaemonEndpoint] = []
    /// The pairing screen is open over the threads, for one more Mac.
    private(set) var isAddingMac = false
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
            macs = options.mockMacs
            endpoint = macs.first
            store = makeStore(client: options.makeMockClient())
            if options.mockError {
                store?.lastError = AppError(message: "Couldn't rename the thread. Your Mac didn't answer in time.",
                                            details: "The request timed out.")
            }
        } else {
            loadSaved()
        }
        wirePairing()
    }

    private func loadSaved() {
        guard let saved = configStore.load() else { return }
        configStore.keepReadable()
        endpoint = saved
        macs = configStore.macs()
        store = makeStore(client: LiveDaemonClient(endpoint: saved))
    }

    /// On screen without a Mac: iOS may have started the app while the iPhone was locked and the key unreadable.
    func becameActive() {
        if store == nil, !isMock { loadSaved() }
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
        let folder = DraftStore.folder(mac: isMock ? nil : endpoint?.baseURL)
        if isMock, !options.keepDrafts { try? FileManager.default.removeItem(at: folder) }
        let drafts = DraftStore(client: client, folder: folder)
        drafts.sweepFiles()
        MacFile.sweep()
        let store = AppStore(client: client, drafts: drafts)
        store.onRevoked = { [weak self] in self?.revoked() }
        store.onAttention = { Notifier.shared.post($0) }
        return store
    }

    /// The paired screen's Continue: switch to the daemon whose device token was just saved.
    func finishPairing(_ endpoint: DaemonEndpoint) {
        open(endpoint)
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
        open(candidate)
    }

    // MARK: Several Macs

    var canChangeMac: Bool { !isMock || !options.mockMacs.isEmpty }

    /// Show another paired Mac's threads.
    func use(_ mac: DaemonEndpoint) {
        guard mac.baseURL != endpoint?.baseURL else { return }
        if !isMock { try? configStore.save(mac) }
        open(mac)
    }

    func addMac() {
        pairing.reset()
        isAddingMac = true
    }

    /// Closed without Continue: a Mac that is paired already is used all the same.
    func stopAddingMac() {
        if case .paired(let mac) = pairing.phase { return finishPairing(mac) }
        pairing.reset()
        isAddingMac = false
    }

    private func open(_ mac: DaemonEndpoint) {
        store?.stop()
        notice = nil
        isAddingMac = false
        endpoint = mac
        macs = isMock ? macs : configStore.macs()
        store = makeStore(client: isMock ? options.makeMockClient() : LiveDaemonClient(endpoint: mac))
    }

    /// Forget the Mac in use: on to another paired one, else back to pairing.
    func disconnect() {
        guard let gone = endpoint else { return }
        store?.stop()
        if !isMock { configStore.remove(gone) }
        macs.removeAll { $0.baseURL == gone.baseURL }
        if let next = macs.first { return open(next) }
        store = nil
        endpoint = nil
        pairing.reset()
    }

    /// The Mac revoked this iPhone's device token: forget it and say so.
    private func revoked() {
        let name = endpoint?.macName
        disconnect()
        if let next = endpoint {
            store?.lastError = AppError(message: "\(name ?? "Your Mac") unpaired this iPhone. These are the threads on \(next.name).")
        } else {
            notice = .revoked(macName: name)
        }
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
