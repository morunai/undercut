import Foundation
import Observation

/// Which daemon the app talks to: the mock (launch argument), the endpoint saved in the Keychain, or none yet
/// (connect screen). Switching daemons builds a fresh `AppStore`; nothing else carries over.
@MainActor
@Observable
final class AppModel {
    private(set) var store: AppStore?
    private(set) var endpoint: DaemonEndpoint?
    let options: LaunchOptions

    @ObservationIgnored private let configStore: DaemonConfigStore

    init(options: LaunchOptions, configStore: DaemonConfigStore = DaemonConfigStore()) {
        self.options = options
        self.configStore = configStore
        if options.resetConfig { configStore.delete() }
        if options.usesMock {
            store = AppStore(client: options.makeMockClient())
        } else if let saved = configStore.load() {
            endpoint = saved
            store = AppStore(client: LiveDaemonClient(endpoint: saved))
        }
    }

    var isMock: Bool { options.usesMock }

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
            throw error.status == 401 ? ConnectError.badToken : ConnectError.daemon(error.localizedDescription)
        } catch {
            throw ConnectError.unreachable(error.localizedDescription)
        }
        try configStore.save(candidate)
        store?.stop()
        endpoint = candidate
        store = AppStore(client: client)
    }

    /// Forget the saved daemon and go back to the connect screen.
    func disconnect() {
        store?.stop()
        store = nil
        endpoint = nil
        configStore.delete()
    }

    enum ConnectError: Error, LocalizedError, Equatable {
        case missingToken
        case badToken
        case unreachable(String)
        case daemon(String)

        var errorDescription: String? {
            switch self {
            case .missingToken: "Paste the token from $CCX_HOME/token on your Mac (ccx token)."
            case .badToken: "The daemon rejected this token."
            case .unreachable(let why): "Can't reach the daemon: \(why)"
            case .daemon(let why): why
            }
        }
    }
}
