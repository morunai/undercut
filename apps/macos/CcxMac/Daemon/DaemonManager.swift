import AppKit
import Observation

/// Brings the daemon up without the user running anything (docs/api-changes-2026-12.md §5): on launch it checks
/// `GET /v1/health`; when the daemon is missing or is not the one inside the app (version/build differ) it runs the
/// bundled `ccxd setup --json`, which installs or upgrades the LaunchAgent and waits until the daemon answers.
/// First launch shows the onboarding while that runs. A daemon that launchd did not start (e.g. `ccx daemon` in a
/// terminal) is left alone unless the user chooses "Switch Over".
@MainActor
@Observable
final class DaemonManager {
    enum StepState: Equatable { case pending, running, done, failed }

    enum Step: String, CaseIterable, Sendable {
        case check = "Checking this Mac"
        case install = "Installing the background service"
        case start = "Starting it"
    }

    enum Phase: Equatable {
        case checking
        /// First launch: onboarding is up while setup runs.
        case onboarding
        /// Silent install/upgrade/repair.
        case upgrading
        case ready
        /// Could not reach or start the daemon.
        case unavailable(String)
    }

    /// A daemon not started by launchd holds the port.
    struct ForeignDaemon: Equatable {
        var pid: Int
        var version: String?
        var url: String
        /// The kernel's view of that pid when it was found: Switch Over signals only this same process.
        var identity: KernelProcess?

        init(pid: Int, version: String?, url: String, identity: KernelProcess? = nil) {
            self.pid = pid
            self.version = version
            self.url = url
            self.identity = identity
        }
    }

    private(set) var phase: Phase = .checking
    private(set) var steps: [(Step, StepState)] = Step.allCases.map { ($0, .pending) }
    private(set) var prerequisites: LocalTools?
    private(set) var installError: String?
    /// Setup finished and the daemon answers: onboarding shows "Get started".
    private(set) var installComplete = false
    private(set) var runningVersion: String?
    private(set) var runningBuild: String?
    private(set) var capabilities: [String] = []
    private(set) var foreign: ForeignDaemon?
    private(set) var switchingOver = false
    /// The running service is newer than this copy of the app ships: it is used as it is, and replaced only when asked.
    private(set) var newerService = false
    /// Protected folders holding projects (health `folderAccess`); the onboarding step / banner shows those not `ok`.
    private(set) var folderAccess: [FolderAccess] = []
    /// Full Disk Access of this Mac's helper app (health `fullDiskAccess`); nil: nothing to turn on.
    private(set) var fullDiskAccess: FullDiskAccess?
    private(set) var requestingFolderAccess = false
    @ObservationIgnored private var folderPoll: Task<Void, Never>?
    private(set) var lastReport: SetupReport?
    /// "Service running" / "Ready to start Claude" and the tools as the daemon runs them (Q9).
    private(set) var readiness: Readiness?
    private(set) var daemonTools: Prerequisites?
    private(set) var rechecking = false
    /// In-app tool install (Homebrew): which tool, its live output, and how it ended.
    private(set) var installingTool: String?
    private(set) var installOutput = ""
    private(set) var installFailure: String?

    @ObservationIgnored let config: DaemonConfig
    @ObservationIgnored let installer: DaemonInstaller
    @ObservationIgnored private let api: any DaemonAPI
    @ObservationIgnored private let defaults: UserDefaults
    /// Kernel lookups (tests replace them).
    @ObservationIgnored var processLookup: (Int32) -> KernelProcess? = KernelProcess.of
    @ObservationIgnored var listenerCheck: (Int32, Int) -> Bool = KernelProcess.listens
    @ObservationIgnored var environmentLookup: (Int32) -> [String: String]? = KernelProcess.environment
    /// The login-shell probe (tests replace it).
    @ObservationIgnored var shellProbe: (() async -> LocalTools)?
    /// The PATH the service was last set up with from here.
    @ObservationIgnored private var installedPath: [String]?

    init(config: DaemonConfig, api: any DaemonAPI, bundled: BundledDaemon? = BundledDaemon.locate(),
         defaults: UserDefaults = .standard) {
        self.config = config
        self.api = api
        installer = DaemonInstaller(config: config, bundled: bundled)
        self.defaults = defaults
    }

    var bundledVersion: String? { installer.bundled.map { "\($0.version) (\($0.build))" } }
    var onboarded: Bool { defaults.bool(forKey: "ccx.onboarded") }
    var showsOnboarding: Bool { phase == .onboarding }

    func supports(_ capability: String) -> Bool { capabilities.contains(capability) }

    /// Another Mac's daemon (a remote window): nothing is installed or started from here, only checked.
    @ObservationIgnored var remoteName: String?
    @ObservationIgnored private var remoteRetry: Task<Void, Never>?

    /// Try Again is asking the other Mac.
    private(set) var retrying = false
    @ObservationIgnored private var remoteStopped = false

    /// Another Mac's window closed, or that Mac removed this one.
    func stopRemote() {
        remoteStopped = true
        remoteRetry?.cancel()
    }
    var isRemote: Bool { remoteName != nil }
    /// The daemon inside this Mac's app, to tell whether the other Mac's is behind.
    @ObservationIgnored var ownDaemon: BundledDaemon?
    private(set) var remoteIsOlder = false

    func start() async {
        if let remoteName {
            guard !retrying else { return }
            remoteStopped = false
            // The page that says why stays up while it is asked again.
            if case .unavailable = phase {} else { phase = .checking }
            retrying = true
            defer { retrying = false }
            if let health = await probe(attempts: 2) {
                note(health)
                phase = .ready
            } else {
                phase = .unavailable("\(remoteName) doesn't answer. Check that it's awake, that \(Brand.name) runs on it, and that Tailscale is on on both Macs. Another VPN beside Tailscale can block it.")
                // Asleep or offline now: ready as soon as it answers (the store reconnects by itself).
                remoteRetry?.cancel()
                guard !remoteStopped else { return }
                remoteRetry = Task { [weak self] in
                    while !Task.isCancelled {
                        try? await Task.sleep(for: .seconds(5))
                        guard let self, !Task.isCancelled else { return }
                        if self.phase == .ready { return }
                        await self.refreshHealth()
                    }
                }
            }
            return
        }
        phase = .checking
        let health = await probe(attempts: 2)
        if let health { note(health) }
        if let health, isManagedAndCurrent(health) {
            phase = .ready
            if !onboarded { defaults.set(true, forKey: "ccx.onboarded") }
            // Signed out as the service sees it: the shell profile may hold the key. Asked beside the launch, not in it.
            if daemonTools?.claude.signInState == .signedOut, daemonTools?.claude.ok == true {
                Task { [weak self] in
                    guard let self, self.prerequisites == nil else { return }
                    self.prerequisites = await (self.shellProbe ?? self.installer.prerequisites)()
                }
            }
            return
        }
        if let health, isManaged(health), installer.bundled?.isOlder(than: health) == true {
            // An older copy of the app was opened: never put its service over a newer one unasked.
            // (A newer daemon that launchd did not start goes to setup, which offers the switch-over.)
            newerService = true
            phase = .ready
            return
        }
        // Missing, stale or foreign: let setup sort it out. Visible on first launch, silent afterwards.
        await runSetup(showOnboarding: !onboarded, daemonWasUp: health != nil)
    }

    /// "Replace" on the notice of a newer service: install this copy's after all.
    func replaceNewerService() async {
        guard newerService else { return }
        await runSetup(showOnboarding: false, daemonWasUp: true)
        // It did not work: the notice stays, and says why.
        if installError != nil { newerService = true }
    }

    /// "Not Now" on that notice (asked again next launch).
    func dismissNewerService() { newerService = false }

    /// First install, upgrade or repair through `ccxd setup --json`. `inherited`: settings of a daemon being
    /// replaced (Switch Over).
    func runSetup(showOnboarding: Bool, daemonWasUp: Bool = false, inherited: [String: String] = [:]) async {
        installError = nil
        installComplete = false
        foreign = nil
        newerService = false
        steps = Step.allCases.map { ($0, .pending) }
        phase = showOnboarding ? .onboarding : .upgrading
        mark(.check)
        let prereq = await installer.prerequisites()
        prerequisites = prereq
        installedPath = prereq.path
        mark(.install)
        do {
            let report = try await installer.setup(prerequisites: prereq, inherited: inherited)
            lastReport = report
            mark(.start)
            if let f = report.foreignDaemon {
                // Usable as is: connect to it, and offer to switch over to the managed copy.
                foreign = ForeignDaemon(pid: f.pid ?? 0, version: f.version, url: f.url,
                                        identity: f.pid.flatMap { Int32(exactly: $0) }.flatMap(processLookup))
                runningVersion = f.version
                for i in steps.indices { steps[i].1 = .done }
                installComplete = true
                if !showOnboarding { phase = .ready }
                return
            }
            guard report.ok, let health = await waitForHealth(seconds: 20) else {
                throw InstallError.setupFailed(
                    prereq.missing.isEmpty ? report.problem
                        : "\(Brand.name) needs \(prereq.missing.joined(separator: ", ")), which this Mac does not have yet.")
            }
            note(health)
            for i in steps.indices { steps[i].1 = .done }
            installComplete = true
            defaults.set(true, forKey: "ccx.onboarded")
            if !showOnboarding { phase = .ready }
        } catch {
            if let i = steps.firstIndex(where: { $0.1 == .running }) { steps[i].1 = .failed }
            installError = error.localizedDescription
            if !showOnboarding {
                // A stale daemon that still answers is better than none.
                phase = daemonWasUp ? .ready : .unavailable(error.localizedDescription)
            }
        }
    }

    /// Stop the foreign daemon (tmux and claude keep running) and let setup start the managed one.
    func switchOver() async {
        guard let f = foreign, !switchingOver else { return }
        switchingOver = true
        defer { switchingOver = false }
        installError = nil
        // Re-probe now: the notice may have been up for a while, and its pid may since belong to something else.
        let health = try? await api.health()
        let pid: Int32
        let port = config.port
        switch ForeignDaemonCheck.verify(expectedPid: f.pid, retained: f.identity, health: health, process: processLookup,
                                         ownsListener: { listenerCheck($0, port) }) {
        case .success(let p): pid = p
        case .failure(let why):
            installError = why.message
            // Show what answers now; a second click re-verifies that one from scratch.
            if let h = health, let hp = h.pid {
                foreign = ForeignDaemon(pid: hp, version: h.version, url: f.url,
                                        identity: Int32(exactly: hp).flatMap(processLookup))
            }
            return
        }
        // Read before it stops: the managed copy keeps this daemon's settings (network exposure included).
        let inherited = ForeignDaemonCheck.inheritedSettings(environment: environmentLookup(pid))
        let stopped = await installer.stopForeignDaemon(pid: pid)
        guard stopped else {
            installError = "Couldn't stop the other copy (process \(f.pid)). Quit it, then try again."
            return
        }
        await runSetup(showOnboarding: phase == .onboarding, inherited: inherited)
    }

    #if DEBUG
    /// Screenshot aid: what a Mac without tmux and with Claude Code signed out looks like.
    func debugFakeMissingTools() {
        let json = #"{"tmux":{"name":"tmux","ok":false,"minVersion":"3.2","problem":"tmux is not installed.","fix":"brew install tmux"},"claude":{"name":"claude","ok":true,"path":"/Users/me/.local/bin/claude","version":"2.1.347","signedIn":false,"problem":"Claude Code is not signed in.","fix":"Run `claude` once in a terminal and sign in."},"git":{"name":"git","ok":true,"path":"/usr/bin/git","version":"2.50.1"},"checkedAt":1}"#
        daemonTools = try? JSONDecoder().decode(Prerequisites.self, from: Data(json.utf8))
        readiness = try? JSONDecoder().decode(Readiness.self, from: Data(#"{"service":true,"claude":false}"#.utf8))
    }

    /// Screenshot aid: claude installed, sign-in "unknown" (an API key in settings the daemon could not read).
    func debugFakeSignInUnknown() {
        let json = #"{"tmux":{"name":"tmux","ok":true,"version":"3.6a"},"claude":{"name":"claude","ok":true,"path":"/Users/me/.local/bin/claude","version":"2.1.347","signedIn":"unknown"},"git":{"name":"git","ok":true,"path":"/usr/bin/git","version":"2.50.1"},"checkedAt":2}"#
        daemonTools = try? JSONDecoder().decode(Prerequisites.self, from: Data(json.utf8))
        readiness = try? JSONDecoder().decode(Readiness.self, from: Data(#"{"service":true,"claude":true}"#.utf8))
    }

    /// Screenshot aid: show the onboarding over a running app.
    func debugShowOnboarding() {
        installComplete = true
        for i in steps.indices { steps[i].1 = .done }
        phase = .onboarding
    }
    #endif

    func finishOnboarding() {
        defaults.set(true, forKey: "ccx.onboarded")
        phase = .ready
    }

    func retrySetup() async {
        await runSetup(showOnboarding: phase == .onboarding || phase == .checking)
    }

    func restartDaemon() async {
        await installer.restart()
        if let h = await waitForHealth(seconds: 10) { note(h) }
    }

    /// What to tell the user: done (plus what setup left in the data folder), or why nothing was removed.
    func uninstall(removeData: Bool) async -> String {
        do {
            var prereq = prerequisites
            if prereq == nil { prereq = await installer.prerequisites() }
            let report = try await installer.uninstall(removeData: removeData, prerequisites: prereq ?? LocalTools(path: []))
            defaults.set(false, forKey: "ccx.onboarded")
            phase = .unavailable("\(Brand.name)'s background service was removed. Quit \(Brand.name), or reinstall it from Settings.")
            runningVersion = nil
            return (["Uninstalled. Your claude sessions keep running in tmux."] + report.dataNotes).joined(separator: "\n")
        } catch {
            return error.localizedDescription
        }
    }

    /// The running daemon is the app's own LaunchAgent copy (`$CCX_HOME/bin/ccx`) and the version/build it ships.
    func isManagedAndCurrent(_ h: HealthInfo) -> Bool {
        guard let bundled = installer.bundled else { return true }
        return bundled.matches(h) && isManaged(h)
    }

    /// The running daemon is the app's own copy. Older daemons do not say what they run: taken as managed.
    func isManaged(_ h: HealthInfo) -> Bool {
        h.executable.map { URL(fileURLWithPath: $0).standardizedFileURL.path == config.installedExecutable.standardizedFileURL.path } ?? true
    }

    /// "Not now" on the switch-over banner (asked again next launch).
    func dismissForeign() { foreign = nil }

    // MARK: Internals

    private func note(_ h: HealthInfo) {
        if let r = h.ready, readiness?.claude != r.claude || readiness?.service != r.service { readiness = r }
        if let p = h.prerequisites, p.checkedAt != daemonTools?.checkedAt { daemonTools = p }
        runningVersion = h.version
        runningBuild = h.build
        if isRemote, let ownDaemon { remoteIsOlder = RemoteAge.isOlder(h, than: ownDaemon) }
        capabilities = h.capabilities
        if folderAccess != h.folderAccess { folderAccess = h.folderAccess }
        let disk = isRemote ? nil : h.fullDiskAccess
        if fullDiskAccess?.status != disk?.status || fullDiskAccess?.sessions != disk?.sessions
            || fullDiskAccess?.helper != disk?.helper { fullDiskAccess = disk }
    }

    // MARK: Prerequisites (Q9)

    /// The tools that keep new Claude threads from starting (or claude signed out), as the daemon sees them.
    var blockingTools: [Prerequisite] { daemonTools?.all.filter { !$0.usable } ?? [] }

    /// claude runs but the daemon could not verify its sign-in ("unknown"): a small note, never a blocking banner.
    var signInUnverified: Bool { daemonTools?.claude.signInUnverified ?? false }

    /// Claude Code is not signed in for the service, and the shell profile sets an API key, Bedrock or Vertex: that is
    /// why, since the service does not read the profile.
    var backendOnlyInShell: Bool {
        !isRemote && prerequisites?.backendInShell == true && daemonTools?.claude.ok == true && daemonTools?.claude.signInState == .signedOut
    }

    /// Ready to start Claude: the daemon says so (older daemons: no missing local tools).
    var readyForClaude: Bool {
        if let readiness { return readiness.claude }
        return prerequisites.map { $0.missing.isEmpty } ?? true
    }

    /// Recheck: the daemon looks at tmux / claude / git again now. A tool it still misses may have been installed
    /// since setup, in a folder its PATH does not have: the login shell is asked again, and setup writes the new PATH.
    func recheckPrerequisites() async {
        rechecking = true
        defer { rechecking = false }
        await askDaemonTools()
        guard !isRemote, !blockingTools.isEmpty else { return }
        let found = await (shellProbe ?? installer.prerequisites)()
        prerequisites = found
        guard Self.shellFinds(found, missingFrom: daemonTools), found.path != installedPath, foreign == nil, !newerService,
              phase == .ready || phase == .onboarding else { return }
        installedPath = found.path
        // This restarts only the service; tmux and claude keep running.
        guard let report = try? await installer.setup(prerequisites: found), report.ok, report.foreignDaemon == nil,
              await waitForHealth(seconds: 20) != nil else { return }
        await askDaemonTools()
    }

    private func askDaemonTools() async {
        if let r = try? await api.recheckPrerequisites() {
            readiness = r.ready
            daemonTools = r.prerequisites
        } else if let h = try? await api.health() {
            note(h)
        }
    }

    /// The login shell finds a tool that the service does not.
    nonisolated static func shellFinds(_ found: LocalTools, missingFrom tools: Prerequisites?) -> Bool {
        guard let tools else { return false }
        return tools.tmux.path == nil && found.tmux != nil || tools.claude.path == nil && found.claude != nil
            || tools.git.path == nil && found.git != nil
    }

    /// Homebrew, if this Mac has it.
    nonisolated static func brewPath(fileExists: (String) -> Bool = FileManager.default.isExecutableFile(atPath:)) -> String? {
        ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"].first(where: fileExists)
    }

    /// `brew install <formula>` with its output shown live, then Recheck.
    func installWithHomebrew(_ formula: String) async {
        guard installingTool == nil, let brew = Self.brewPath() else { return }
        installingTool = formula
        installOutput = ""
        installFailure = nil
        let status = await Self.runStreaming(brew, ["install", formula]) { [weak self] chunk in
            guard let self else { return }
            self.installOutput = String((self.installOutput + chunk).suffix(4000))
        }
        installingTool = nil
        if status != 0 {
            installFailure = "Homebrew couldn't install \(formula) (exit \(status)). The output above says why."
        }
        await recheckPrerequisites()
    }

    /// git comes with Apple's Command Line Tools: this opens the system installer.
    func installCommandLineTools() {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/xcode-select")
        p.arguments = ["--install"]
        try? p.run()
    }

    /// Runs a program, handing its output to `onOutput` on the main actor as it arrives. Returns the exit status.
    nonisolated static func runStreaming(_ exe: String, _ args: [String],
                                         onOutput: @escaping @MainActor (String) -> Void) async -> Int32 {
        await withCheckedContinuation { (c: CheckedContinuation<Int32, Never>) in
            let once = ResumeOnce(c)
            let p = Process()
            p.executableURL = URL(fileURLWithPath: exe)
            p.arguments = args
            var env = ProcessInfo.processInfo.environment
            env["HOMEBREW_NO_AUTO_UPDATE"] = "1"
            env["NONINTERACTIVE"] = "1"
            p.environment = env
            let pipe = Pipe()
            p.standardOutput = pipe
            p.standardError = pipe
            pipe.fileHandleForReading.readabilityHandler = { h in
                let data = h.availableData
                guard !data.isEmpty, let s = String(data: data, encoding: .utf8) else { return }
                Task { @MainActor in onOutput(s) }
            }
            p.terminationHandler = { proc in
                pipe.fileHandleForReading.readabilityHandler = nil
                once.resume(proc.terminationStatus)
            }
            do { try p.run() } catch {
                pipe.fileHandleForReading.readabilityHandler = nil
                once.resume(-1)
            }
        }
    }

    /// Without a project to open a ccx terminal in: Terminal.app runs `claude` (sign in there).
    func signInInTerminalApp() {
        let script = FileManager.default.temporaryDirectory.appending(path: "ccx-sign-in.command")
        let body = "#!/bin/zsh -l\nclear\necho 'Sign in to Claude Code, then come back to \(Brand.name) and click Recheck.'\nclaude\n"
        try? body.write(to: script, atomically: true, encoding: .utf8)
        try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: script.path)
        NSWorkspace.shared.open(script)
    }

    // MARK: Folder access (docs/api-changes-2026-12.md §6)

    /// Folders the daemon cannot read yet: `pending` (macOS has not asked, or the prompt is up) or `denied`.
    /// Only this Mac's: another Mac's privacy prompts are answered on that Mac.
    var foldersNeedingAccess: [FolderAccess] { isRemote ? [] : folderAccess.filter { $0.status != .ok } }

    /// Re-read health (after a reconnect, a new project) so a new protected folder shows up.
    func refreshHealth() async {
        if let h = try? await api.health() {
            note(h)
            if isRemote { phase = .ready }
        }
        if !isRemote, !foldersNeedingAccess.isEmpty { pollFolderAccess() }
    }

    /// "Allow Access…": make the daemon probe again (the macOS prompt appears), then poll health until answered.
    func requestFolderAccess() async {
        requestingFolderAccess = true
        defer { requestingFolderAccess = false }
        if let list = try? await api.requestFolderAccess(), list != folderAccess { folderAccess = list }
        pollFolderAccess()
    }

    /// Denied folders only change in System Settings › Privacy & Security › Files & Folders.
    static let filesAndFoldersSettings = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders")!

    static let fullDiskAccessSettings = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")!

    /// macOS lets only the user turn this on, in System Settings.
    func openFullDiskAccessSettings() {
        NSWorkspace.shared.open(Self.fullDiskAccessSettings)
        if !foldersNeedingAccess.isEmpty { pollFolderAccess() }
    }

    /// The helper app itself, to drag into the list in System Settings when it is not there.
    var fullDiskAccessHelper: URL? {
        // …/Undercut Helper.app/Contents/MacOS/ccx-helper
        fullDiskAccess.map { URL(fileURLWithPath: $0.helper).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent() }
    }

    func openFolderAccessSettings() {
        NSWorkspace.shared.open(Self.filesAndFoldersSettings)
        pollFolderAccess()
    }

    /// Health every second (two minutes at most) while a folder still needs access.
    func pollFolderAccess(interval: Duration = .seconds(1), attempts: Int = 120) {
        folderPoll?.cancel()
        folderPoll = Task { [weak self] in
            for _ in 0..<attempts {
                try? await Task.sleep(for: interval)
                guard let self, !Task.isCancelled else { return }
                if let h = try? await self.api.health() { self.note(h) }
                if self.foldersNeedingAccess.isEmpty { return }
            }
        }
    }

    private func mark(_ step: Step) {
        for i in steps.indices {
            if steps[i].0 == step { steps[i].1 = .running } else if steps[i].1 == .running { steps[i].1 = .done }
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
