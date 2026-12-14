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
        XCTAssertEqual(d.cliSymlink.path, "/Users/me/.local/bin/ccx")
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

    func testBundledDaemonReading() throws {
        let b = dir.appending(path: "bundle")
        try FileManager.default.createDirectory(at: b.appending(path: "bin"), withIntermediateDirectories: true)
        XCTAssertNil(BundledDaemon.read(b))
        let exe = b.appending(path: "bin/ccx")
        try "#!/bin/sh\n".write(to: exe, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: exe.path)
        try "0.4.1\n".write(to: b.appending(path: "VERSION"), atomically: true, encoding: .utf8)
        let found = try XCTUnwrap(BundledDaemon.read(b))
        XCTAssertEqual(found.version, "0.4.1")
        XCTAssertEqual(found.kind, "binary")
        XCTAssertEqual(BundledDaemon.locate(env: ["CCX_BUNDLED_DAEMON": b.path])?.version, "0.4.1")
    }

    func testLinkCommandNeverClobbersTheUsersOwnCcx() throws {
        let c = config()
        let installer = DaemonInstaller(config: c, bundled: nil)
        try FileManager.default.createDirectory(at: c.binDir, withIntermediateDirectories: true)
        try "#!/bin/sh\necho mine\n".write(to: c.cliSymlink, atomically: true, encoding: .utf8)
        XCTAssertFalse(installer.linkCommand())
        XCTAssertEqual(try String(contentsOf: c.cliSymlink, encoding: .utf8), "#!/bin/sh\necho mine\n")
        try FileManager.default.removeItem(at: c.cliSymlink)
        XCTAssertTrue(installer.linkCommand())
        XCTAssertEqual(try FileManager.default.destinationOfSymbolicLink(atPath: c.cliSymlink.path), c.installedExecutable.path)
        XCTAssertTrue(installer.linkCommand(), "idempotent")
    }

    func testInstallWithoutBundleFailsClearly() async {
        let installer = DaemonInstaller(config: config(), bundled: nil)
        do {
            try await installer.install(prerequisites: Prerequisites(path: []))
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
