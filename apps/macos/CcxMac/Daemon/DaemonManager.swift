import Foundation
import Observation

/// Brings the daemon up without the user running anything: on launch it checks `GET /v1/health`; installs the bundled
/// daemon as a launchd agent on first launch (with a friendly onboarding), restarts an installed agent that is down, and
/// upgrades an app-installed daemon that is older than the one inside the app.
@MainActor
@Observable
final class DaemonManager {
    enum StepState: Equatable { case pending, running, done, failed }

    enum Phase: Equatable {
        case checking
        /// First launch: the onboarding screen is up and the install runs.
        case onboarding
        case upgrading
        case ready
        /// Could not reach or start the daemon.
        case unavailable(String)
    }

    private(set) var phase: Phase = .checking
    private(set) var steps: [(DaemonInstaller.Step, StepState)] = DaemonInstaller.Step.allCases.map { ($0, .pending) }
    private(set) var prerequisites: Prerequisites?
    private(set) var installError: String?
    /// Install finished and the daemon answers: onboarding shows "Get started".
    private(set) var installComplete = false
    private(set) var runningVersion: String?
    /// The running daemon is older than the app's and was not installed by the app (we do not replace it).
    private(set) var staleNotice: String?

    @ObservationIgnored let config: DaemonConfig
    @ObservationIgnored let installer: DaemonInstaller
    @ObservationIgnored private let api: any DaemonAPI
    @ObservationIgnored private let defaults: UserDefaults

    init(config: DaemonConfig, api: any DaemonAPI, bundled: BundledDaemon? = BundledDaemon.locate(),
         defaults: UserDefaults = .standard) {
        self.config = config
        self.api = api
        self.installer = DaemonInstaller(config: config, bundled: bundled)
        self.defaults = defaults
    }

    var bundledVersion: String? { installer.bundled?.version }
    var bundledKind: String? { installer.bundled?.kind }

    /// Onboarding stays up until the user dismisses it after a successful install.
    var showsOnboarding: Bool { phase == .onboarding }

    func start() async {
        phase = .checking
        if let health = await probe(attempts: 2) {
            runningVersion = health.version
            await upgradeIfNeeded(running: health.version)
            return
        }
        if installer.isPlistInstalled {
            await installer.start()
            if let health = await waitForHealth(seconds: 12) {
                runningVersion = health.version
                await upgradeIfNeeded(running: health.version)
                return
            }
            if installer.isManagedByApp {
                // Broken install (copy deleted, crash loop): reinstall quietly.
                await install(showOnboarding: false)
                return
            }
            phase = .unavailable("The ccx background service is installed but does not answer. Check its log in \(Format.shortPath(config.logsDir.path)).")
            return
        }
        await install(showOnboarding: true)
    }

    /// First install (onboarding) or repair.
    func install(showOnboarding: Bool) async {
        installError = nil
        installComplete = false
        steps = DaemonInstaller.Step.allCases.map { ($0, .pending) }
        phase = showOnboarding ? .onboarding : .upgrading
        let prereq = await installer.prerequisites()
        prerequisites = prereq
        do {
            try await installer.install(prerequisites: prereq) { step in
                await MainActor.run { self.mark(step) }
            }
            for i in steps.indices { steps[i].1 = .done }
            guard let health = await waitForHealth(seconds: 25) else {
                throw InstallError.didNotStart(
                    prereq.missing.isEmpty
                        ? "The background service did not start. Its log is in \(Format.shortPath(config.logsDir.path))."
                        : "The background service needs \(prereq.missing.joined(separator: ", ")), which this Mac does not have yet.")
            }
            runningVersion = health.version
            installComplete = true
            defaults.set(true, forKey: "ccx.onboarded")
            if !showOnboarding { phase = .ready }
        } catch {
            if let i = steps.firstIndex(where: { $0.1 == .running }) { steps[i].1 = .failed }
            installError = error.localizedDescription
            if !showOnboarding { phase = .unavailable(error.localizedDescription) }
        }
    }

    func finishOnboarding() {
        phase = .ready
    }

    func retryInstall() async {
        await install(showOnboarding: phase == .onboarding || phase == .checking)
    }

    func restartDaemon() async {
        await installer.restart()
        _ = await waitForHealth(seconds: 10)
    }

    func uninstall(removeData: Bool) async -> String? {
        do {
            try await installer.uninstall(removeData: removeData)
            defaults.set(false, forKey: "ccx.onboarded")
            phase = .unavailable("ccx's background service was removed. Quit ccx, or reinstall it from Settings.")
            runningVersion = nil
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    // MARK: Internals

    private func mark(_ step: DaemonInstaller.Step) {
        for i in steps.indices {
            if steps[i].0 == step { steps[i].1 = .running } else if steps[i].1 == .running { steps[i].1 = .done }
        }
    }

    private func upgradeIfNeeded(running: String) async {
        guard let bundled = installer.bundled, DaemonVersion.isOlder(running, than: bundled.version) else {
            phase = .ready
            return
        }
        if installer.isManagedByApp {
            await install(showOnboarding: false)
        } else {
            staleNotice = "The running ccx daemon is version \(running); this app ships \(bundled.version). Quit the old daemon and reopen ccx to update it."
            phase = .ready
        }
    }

    private func probe(attempts: Int) async -> HealthInfo? {
        for i in 0..<attempts {
            if let h = try? await api.health() { return h }
            if i + 1 < attempts { try? await Task.sleep(for: .milliseconds(300)) }
        }
        return nil
    }

    private func waitForHealth(seconds: Double) async -> HealthInfo? {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if let h = try? await api.health() { return h }
            try? await Task.sleep(for: .milliseconds(400))
        }
        return nil
    }
}
