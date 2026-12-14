import XCTest
@testable import Ccx

final class InstallerTests: XCTestCase {
    var dir: URL!

    override func setUp() {
        dir = FileManager.default.temporaryDirectory.appending(path: "ccx-inst-\(UUID().uuidString)")
        try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    override func tearDown() { try? FileManager.default.removeItem(at: dir) }

    func config(_ extra: [String: String] = [:]) -> DaemonConfig {
        var env = ["CCX_HOME": dir.appending(path: "home").path, "CCX_LAUNCHD_LABEL": "dev.ccx.daemon.unittest",
                   "CCX_LAUNCH_AGENTS_DIR": dir.appending(path: "agents").path, "CCX_INSTALL_DIR": dir.appending(path: "install").path,
                   "CCX_BIN_DIR": dir.appending(path: "bin").path, "CCX_PORT": "47901"]
        for (k, v) in extra { env[k] = v }
        return DaemonConfig.fromEnvironment(env, userHome: dir)
    }

    func testConfigDefaultsAndOverrides() {
        let d = DaemonConfig.fromEnvironment([:], userHome: URL(fileURLWithPath: "/Users/me"))
        XCTAssertEqual(d.home.path, "/Users/me/.ccx")
        XCTAssertEqual(d.port, 47800)
        XCTAssertEqual(d.label, "dev.ccx.daemon")
        XCTAssertEqual(d.plistURL.path, "/Users/me/Library/LaunchAgents/dev.ccx.daemon.plist")
        XCTAssertEqual(d.installedExecutable.path, "/Users/me/.ccx/bin/ccx")
        XCTAssertNil(d.binDir)
        XCTAssertFalse(d.isIsolated)
        let c = config()
        XCTAssertTrue(c.isIsolated)
        XCTAssertEqual(c.baseURL.absoluteString, "http://127.0.0.1:47901")
        XCTAssertEqual(DaemonConfig.fromEnvironment(["CCX_PORT": "99999"]).port, 47800)
    }

    func testPlistKeepsTmuxAliveAndPassesEnv() throws {
        let c = config(["CCX_TMUX_SOCKET": "ccx-test"])
        let p = LaunchAgentPlist.render(config: c, executable: URL(fileURLWithPath: "/x/bin/ccx"), path: ["/opt/homebrew/bin", "/usr/bin"])
        XCTAssertEqual(p["Label"] as? String, "dev.ccx.daemon.unittest")
        XCTAssertEqual(p["ProgramArguments"] as? [String], ["/x/bin/ccx", "daemon"])
        XCTAssertEqual(p["KeepAlive"] as? Bool, true)
        XCTAssertEqual(p["AbandonProcessGroup"] as? Bool, true)
        let env = try XCTUnwrap(p["EnvironmentVariables"] as? [String: String])
        XCTAssertEqual(env["CCX_HOME"], c.home.path)
        XCTAssertEqual(env["CCX_PORT"], "47901")
        XCTAssertEqual(env["CCX_TMUX_SOCKET"], "ccx-test")
        XCTAssertEqual(env["PATH"], "/opt/homebrew/bin:/usr/bin")
        // Serializes as a real plist that launchd can read back.
        let data = try LaunchAgentPlist.data(config: c, executable: URL(fileURLWithPath: "/x/bin/ccx"), path: [])
        let url = dir.appending(path: "t.plist")
        try data.write(to: url)
        XCTAssertEqual(LaunchAgentPlist.program(at: url), "/x/bin/ccx")
    }

    func testVersionCompare() {
        XCTAssertTrue(DaemonVersion.isOlder("0.2.9", than: "0.2.10"))
        XCTAssertFalse(DaemonVersion.isOlder("0.3.0", than: "0.2.10"))
        XCTAssertFalse(DaemonVersion.isOlder("0.0.0", than: "0.0.0"))
        XCTAssertTrue(DaemonVersion.isOlder("0.0.0", than: "0.1.0-dev+abc"))
        XCTAssertEqual(DaemonVersion.compare("1.0", "1.0.0"), .orderedSame)
    }

    func testBundledDaemonReadsVersionStamp() throws {
        let exe = dir.appending(path: "ccxd")
        XCTAssertNil(BundledDaemon.read(exe))
        try "#!/bin/sh\n".write(to: exe, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: exe.path)
        try #"{"version":"0.2.0","build":"8740614"}"#.write(to: dir.appending(path: "ccxd.version.json"), atomically: true, encoding: .utf8)
        let b = try XCTUnwrap(BundledDaemon.read(exe))
        XCTAssertEqual(b.version, "0.2.0")
        XCTAssertEqual(b.build, "8740614")
        XCTAssertTrue(b.matches(HealthInfo(version: "0.2.0", build: "8740614")))
        XCTAssertFalse(b.matches(HealthInfo(version: "0.2.0", build: "other")))
        XCTAssertFalse(b.matches(HealthInfo(version: "0.1.0", build: "8740614")))
        XCTAssertEqual(BundledDaemon.locate(env: ["CCX_BUNDLED_DAEMON": exe.path])?.build, "8740614")
    }

    func testSetupReportParsing() throws {
        let ok = #"{"ok":true,"version":"0.2.0","build":"b1","executable":{"path":"/x","status":"created"},"hooksDir":"/h","cli":{"path":"/l","target":"/x","status":"created","onPath":true},"launchAgent":{"path":"/p","status":"created","action":"bootstrap"},"daemon":{"url":"http://127.0.0.1:47800","healthy":true,"version":"0.2.0","build":"b1","pid":42},"notes":[]}"#
        let r = try XCTUnwrap(DaemonInstaller.parseReport("some log line\n" + ok + "\n"))
        XCTAssertTrue(r.ok)
        XCTAssertEqual(r.launchAgent?.action, "bootstrap")
        XCTAssertNil(r.foreignDaemon)
        let foreign = #"{"ok":false,"version":"0.2.0","build":"b1","launchAgent":{"path":"/p","status":"unchanged","action":"none"},"daemon":{"url":"http://127.0.0.1:47800","healthy":true,"version":"0.0.0","pid":4242},"notes":["a daemon not started by launchd is serving http://127.0.0.1:47800 (pid 4242); stop it, then run setup again"]}"#
        let f = try XCTUnwrap(DaemonInstaller.parseReport(foreign))
        XCTAssertEqual(f.foreignDaemon?.pid, 4242)
        let failed = #"{"ok":false,"daemon":{"url":"u","healthy":false},"launchAgent":{"status":"created","action":"bootstrap"},"notes":["the daemon did not answer on u"]}"#
        let x = try XCTUnwrap(DaemonInstaller.parseReport(failed))
        XCTAssertNil(x.foreignDaemon)
        XCTAssertEqual(x.problem, "the daemon did not answer on u")
        XCTAssertNil(DaemonInstaller.parseReport("not json"))
    }

    func testSetupInvocationNeverTouchesTheRealAgentWhenIsolated() {
        let iso = DaemonInstaller(config: config(), bundled: nil)
        XCTAssertEqual(iso.setupArguments(), ["setup", "--json", "--no-start", "--bin-dir", dir.appending(path: "bin").path])
        let env = iso.setupEnvironment(prerequisites: Prerequisites(path: ["/opt/homebrew/bin", "/usr/bin"]))
        XCTAssertEqual(env["HOME"], dir.appending(path: "install").path, "setup's plist lands in a scratch HOME")
        XCTAssertEqual(env["CCX_PORT"], "47901")
        XCTAssertEqual(env["PATH"], "/opt/homebrew/bin:/usr/bin")
        let real = DaemonInstaller(config: DaemonConfig.fromEnvironment([:], userHome: URL(fileURLWithPath: "/Users/me")), bundled: nil)
        XCTAssertEqual(real.setupArguments(), ["setup", "--json"])
        XCTAssertEqual(real.setupEnvironment(prerequisites: Prerequisites(path: [])).keys.contains("CCX_PORT"), false)
        XCTAssertEqual(real.setupEnvironment(prerequisites: Prerequisites(path: []))["HOME"], "/Users/me")
    }

    func testSetupWithoutBundleFailsClearly() async {
        let installer = DaemonInstaller(config: config(), bundled: nil)
        do {
            _ = try await installer.setup(prerequisites: Prerequisites(path: []))
            XCTFail("expected failure")
        } catch {
            XCTAssertEqual(error.localizedDescription, InstallError.noBundledDaemon.localizedDescription)
        }
    }

    func testProcessRunnerCapturesOutput() async {
        let r = await ProcessRunner().run("/bin/echo", ["hi"])
        XCTAssertTrue(r.ok)
        XCTAssertEqual(r.stdout, "hi\n")
        let bad = await ProcessRunner().run("/nonexistent", [])
        XCTAssertFalse(bad.ok)
    }

    func testPrerequisitesMissingList() {
        XCTAssertEqual(Prerequisites(tmux: nil, git: "/usr/bin/git", claude: nil, bun: nil, path: []).missing, ["tmux", "claude"])
    }
}

@MainActor
final class DaemonManagerTests: XCTestCase {
    func testManagedAndCurrentRule() throws {
        let home = URL(fileURLWithPath: "/tmp/ccx-mgr-home")
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": home.path, "CCX_PORT": "47902"])
        let bundled = BundledDaemon(executable: URL(fileURLWithPath: "/x/ccxd"), version: "0.2.0", build: "b1")
        let m = DaemonManager(config: config, api: FakeAPI(), bundled: bundled,
                              defaults: UserDefaults(suiteName: "ccx-mgr-\(UUID().uuidString)")!)
        var h = HealthInfo(version: "0.2.0", build: "b1")
        h.executable = home.appending(path: "bin/ccx").path
        XCTAssertTrue(m.isManagedAndCurrent(h))
        h.executable = "/opt/homebrew/bin/bun"
        XCTAssertFalse(m.isManagedAndCurrent(h), "a daemon run from a terminal is offered a switch-over")
        h.executable = nil
        XCTAssertTrue(m.isManagedAndCurrent(h), "older daemons do not report it")
        XCTAssertFalse(m.isManagedAndCurrent(HealthInfo(version: "0.1.0", build: "b1")))
    }
}
