import AppKit
import CryptoKit
import Observation

/// A published version of the app, from GitHub's release API.
struct AppRelease: Equatable, Sendable {
    var version: String
    var page: URL
    var dmg: URL
    /// GitHub's own checksum of the file, 64 hex digits.
    var sha256: String

    static let repository = "/morunai/undercut/"
    static let latest = URL(string: "https://api.github.com/repos\(repository)releases/latest")!

    private struct Wire: Decodable {
        struct Asset: Decodable { var name: String; var digest: String?; var browser_download_url: URL }
        var tag_name: String
        var html_url: URL
        var assets: [Asset]
    }

    /// nil: not a version, or without a file that can be checked. Files from anywhere but this repository don't count.
    static func parse(_ data: Data, host: String = "github.com") -> AppRelease? {
        guard let wire = try? JSONDecoder().decode(Wire.self, from: data),
              let version = wire.tag_name.wholeMatch(of: /v(\d+\.\d+\.\d+)/)?.1,
              let asset = wire.assets.first(where: { $0.name == "Undercut-\(version)-arm64.dmg" }),
              let sha = asset.digest?.wholeMatch(of: /sha256:([0-9a-f]{64})/)?.1,
              [wire.html_url, asset.browser_download_url].allSatisfy({ $0.host() == host && $0.path().hasPrefix(repository) })
        else { return nil }
        guard host != "github.com" || (wire.html_url.scheme == "https" && asset.browser_download_url.scheme == "https") else { return nil }
        return AppRelease(version: String(version), page: wire.html_url, dmg: asset.browser_download_url, sha256: String(sha))
    }

    func isNewer(than running: String) -> Bool { DaemonVersion.compare(running, version) == .orderedAscending }
}

/// Looks for a newer version now and then and replaces the app with it when asked, never by itself: every merge is
/// released, and the app is not signed with a Developer ID, so a person decides. What runs in the terminals goes on.
@MainActor
@Observable
final class AppUpdates {
    enum Phase: Equatable {
        case idle
        case checking
        case downloading(Double)
        /// Checked and copied; the app quits and the new one opens.
        case installing
        case failed(String)
    }

    struct Failure: Error, Equatable { var message: String }

    static let shared = AppUpdates()
    /// Between two looks without being asked.
    static let interval: TimeInterval = 6 * 3600

    private(set) var phase: Phase = .idle
    private(set) var available: AppRelease?
    private(set) var lastCheck: Date?
    /// The version whose notice was closed: the next one shows again.
    private(set) var dismissed: String?
    var automatic: Bool { didSet { defaults.set(automatic, forKey: Self.automaticKey) } }

    let running: String
    @ObservationIgnored let app: URL
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let config: DaemonConfig
    @ObservationIgnored private let feed: URL
    @ObservationIgnored private let runner = ProcessRunner()
    @ObservationIgnored private var loop: Task<Void, Never>?
    /// Tests replace these.
    @ObservationIgnored var load: @Sendable (URL) async throws -> Data = AppUpdates.get
    @ObservationIgnored var quit: @MainActor () -> Void = { NSApp.terminate(nil) }

    private static let automaticKey = "ccx.updates.automatic", lastKey = "ccx.updates.lastCheck", dismissedKey = "ccx.updates.dismissed"

    init(running: String = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0",
         app: URL = Bundle.main.bundleURL, config: DaemonConfig = .fromEnvironment(), defaults: UserDefaults = AppModel.sharedDefaults,
         environment: [String: String] = ProcessInfo.processInfo.environment) {
        self.running = running
        self.app = app
        self.config = config
        self.defaults = defaults
        // An isolated test copy may be pointed at a pretend release on this Mac; the real app never can.
        let pretend = environment["CCX_UPDATE_FEED"].flatMap(URL.init(string:))
        feed = config.isIsolated && pretend?.host() == "127.0.0.1" ? pretend! : AppRelease.latest
        automatic = defaults.object(forKey: Self.automaticKey) as? Bool ?? true
        lastCheck = defaults.object(forKey: Self.lastKey) as? Date
        dismissed = defaults.string(forKey: Self.dismissedKey)
    }

    // MARK: Looking

    var isBusy: Bool {
        switch phase {
        case .checking, .downloading, .installing: true
        case .idle, .failed: false
        }
    }

    /// What the sidebar offers.
    var notice: AppRelease? { available.flatMap { $0.version == dismissed && !isBusy ? nil : $0 } }

    /// A copy in Applications is the user's app; one just built, or still on the disk image, is not replaced.
    var isInstalled: Bool {
        if config.isIsolated { return feed != AppRelease.latest }
        let folder = app.deletingLastPathComponent().standardizedFileURL.path
        return ["/Applications", config.userHome.appending(path: "Applications").standardizedFileURL.path].contains(folder)
    }

    func start() {
        guard loop == nil, isInstalled else { return }
        loop = Task { [weak self] in
            try? await Task.sleep(for: .seconds(10))
            while !Task.isCancelled {
                guard let self else { return }
                if self.isDue(at: .now) { await self.check(asked: false) }
                try? await Task.sleep(for: .seconds(15 * 60))
            }
        }
    }

    func isDue(at now: Date) -> Bool {
        guard automatic, !isBusy else { return false }
        guard let lastCheck, lastCheck <= now else { return true }
        return now.timeIntervalSince(lastCheck) >= Self.interval
    }

    /// `asked`: by a person, who is told when it did not work and sees a notice closed before.
    func check(asked: Bool) async {
        guard !isBusy else { return }
        let before = phase
        phase = .checking
        do {
            guard let release = AppRelease.parse(try await load(feed), host: feed == AppRelease.latest ? "github.com" : "127.0.0.1") else {
                throw Failure(message: "GitHub's answer could not be read.")
            }
            lastCheck = .now
            defaults.set(lastCheck, forKey: Self.lastKey)
            available = release.isNewer(than: running) ? release : nil
            if asked { setDismissed(nil) }
            phase = .idle
        } catch {
            phase = asked ? .failed((error as? Failure)?.message ?? "Couldn't reach GitHub to look for a new version.") : before
        }
    }

    func dismiss() {
        setDismissed(available?.version)
        if case .failed = phase { phase = .idle }
    }

    private func setDismissed(_ version: String?) {
        dismissed = version
        defaults.set(version, forKey: Self.dismissedKey)
    }

    // MARK: Installing

    /// Downloads, checks and puts the new version in the app's place, then quits; the new one opens by itself.
    func install() async {
        guard let release = available, !isBusy else { return }
        guard isInstalled else { NSWorkspace.shared.open(release.page); return }
        phase = .downloading(0)
        do {
            try await install(release)
        } catch {
            phase = .failed((error as? Failure)?.message ?? "The download didn't finish. Try again.")
        }
    }

    private func install(_ release: AppRelease) async throws {
        let folder = app.deletingLastPathComponent()
        guard FileManager.default.isWritableFile(atPath: folder.path) else {
            throw Failure(message: "This account can't change \(folder.path). Download the new version and install it by hand.")
        }
        let dmg = try await MacFile.fetch(URLRequest(url: release.dmg), name: "Undercut.dmg") { [weak self] done in
            Task { @MainActor in
                guard let self, case .downloading(let shown) = self.phase, done > shown else { return }
                self.phase = .downloading(done)
            }
        }
        defer { MacFile.discard(dmg) }
        guard try await Self.sha256(of: dmg) == release.sha256 else {
            throw Failure(message: "The downloaded file isn't the one GitHub lists. Nothing was changed.")
        }
        phase = .installing
        // Not named .app: macOS must not take the copy for another Undercut to open.
        let id = UUID().uuidString.prefix(8), new = folder.appending(path: ".ccx-update-\(id)"), old = folder.appending(path: ".ccx-old-\(id)")
        do {
            try await unpack(dmg, version: release.version, to: new)
            try await swapAfterQuit(new: new, old: old)
        } catch {
            try? FileManager.default.removeItem(at: new)
            throw error
        }
    }

    private func unpack(_ dmg: URL, version: String, to new: URL) async throws {
        let mount = dmg.deletingLastPathComponent().appending(path: "image", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: mount, withIntermediateDirectories: true)
        let attached = await runner.run("/usr/bin/hdiutil", ["attach", "-nobrowse", "-noautoopen", "-readonly", "-mountpoint", mount.path, dmg.path], timeout: 120)
        guard attached.ok else { throw Failure(message: "The new version couldn't be opened. Nothing was changed.") }
        let source = mount.appending(path: "ccx.app")
        let problem = await copy(source, version: version, to: new)
        let detached = await runner.run("/usr/bin/hdiutil", ["detach", mount.path], timeout: 30)
        if !detached.ok { _ = await runner.run("/usr/bin/hdiutil", ["detach", "-force", mount.path], timeout: 30) }
        if let problem { throw problem }
    }

    private func copy(_ source: URL, version: String, to new: URL) async -> Failure? {
        let info = NSDictionary(contentsOf: source.appending(path: "Contents/Info.plist"))
        guard info?["CFBundleIdentifier"] as? String == "dev.ccx.mac", info?["CFBundleShortVersionString"] as? String == version else {
            return Failure(message: "The downloaded app isn't \(Brand.name) \(version). Nothing was changed.")
        }
        guard await runner.run("/usr/bin/ditto", [source.path, new.path], timeout: 180).ok else {
            return Failure(message: "The new version couldn't be copied. Is the disk full? Nothing was changed.")
        }
        guard await runner.run("/usr/bin/codesign", ["--verify", "--deep", "--strict", new.path], timeout: 120).ok else {
            return Failure(message: "The downloaded app is damaged. Nothing was changed.")
        }
        return nil
    }

    /// Waits for the app to quit, swaps the two and opens what is there: the new one, or the old one when that failed.
    /// Each step is a rename, so there is a whole app in place at any time but one instant.
    static let swapScript = """
    pid=$1 app=$2 new=$3 old=$4 reopen=$5 n=0
    while kill -0 "$pid" 2>/dev/null; do
      n=$((n+1)); [ $n -gt 100 ] && { rm -rf "$new"; exit 1; }
      sleep 0.1
    done
    if mv "$app" "$old"; then
      if mv "$new" "$app"; then rm -rf "$old"; else mv "$old" "$app"; fi
    fi
    rm -rf "$new"
    [ "$reopen" = 1 ] && exec /usr/bin/open "$app"
    exit 0
    """

    private func swapAfterQuit(new: URL, old: URL) async throws {
        let helper = Process()
        helper.executableURL = URL(fileURLWithPath: "/bin/sh")
        // A test copy is not opened again: without its settings it would be the user's real app.
        helper.arguments = ["-c", Self.swapScript, "ccx-update", String(ProcessInfo.processInfo.processIdentifier), app.path, new.path, old.path,
                            config.isIsolated ? "0" : "1"]
        helper.environment = ["PATH": "/usr/bin:/bin"]
        helper.currentDirectoryURL = URL(fileURLWithPath: "/")
        helper.standardInput = FileHandle.nullDevice
        helper.standardOutput = FileHandle.nullDevice
        helper.standardError = FileHandle.nullDevice
        do { try helper.run() } catch { throw Failure(message: "The new version couldn't be put in place. Nothing was changed.") }
        quit()
        // Still here: an open dialog can hold the app.
        try? await Task.sleep(for: .seconds(5))
        helper.terminate()
        throw Failure(message: "\(Brand.name) couldn't quit. Close its open dialogs, then try again.")
    }

    // MARK: Helpers

    nonisolated static func sha256(of file: URL) async throws -> String {
        try await Task.detached {
            let handle = try FileHandle(forReadingFrom: file)
            defer { try? handle.close() }
            var hash = SHA256()
            while let part = try handle.read(upToCount: 1 << 20), !part.isEmpty { hash.update(data: part) }
            return hash.finalize().map { String(format: "%02x", $0) }.joined()
        }.value
    }

    /// Says nothing about this Mac but that it asks.
    nonisolated static func get(_ url: URL) async throws -> Data {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 20
        c.urlCache = nil
        c.httpCookieStorage = nil
        c.httpAdditionalHeaders = ["User-Agent": Brand.name, "Accept": "application/vnd.github+json"]
        let session = URLSession(configuration: c)
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(from: url)
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200?: return data
        case 403?, 429?: throw Failure(message: "GitHub is limiting requests from this network. Try again in an hour.")
        default: throw Failure(message: "GitHub couldn't say which version is the newest. Try again later.")
        }
    }
}

/// Another Mac that runs an older Undercut than this one: fixes made since are missing there.
enum RemoteAge {
    /// Builds of one change differ only in when they were made; an hour allows for the time a release takes to build.
    static func isOlder(_ theirs: HealthInfo, than ours: BundledDaemon) -> Bool {
        guard let mine = ours.builtAt, commit(theirs.build) != commit(ours.build) else { return false }
        guard let built = theirs.builtAt else { return theirs.build != nil }
        return built < mine - 3_600_000
    }

    /// "449dea1.1365dcf0e76a" → "449dea1".
    private static func commit(_ build: String?) -> Substring? { build?.prefix { $0 != "." } }
}
