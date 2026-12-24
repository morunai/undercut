import Foundation
import Testing
@testable import Ccx

/// A scripted Mac: per-host claim answers (or network failures) and a queue of poll answers.
private actor ScriptedPairingAPI: PairingAPI {
    enum ClaimAnswer: Sendable {
        case ok(PairingClaimResponse)
        case http(Int, String)
        case offline
    }

    enum PollAnswer: Sendable {
        case status(PairingClaimStatus, token: String? = nil, fingerprint: String = "fp-1")
        case http(Int)
        case offline
    }

    var claims: [String: ClaimAnswer]
    var polls: [PollAnswer]
    private(set) var claimedHosts: [String] = []
    private(set) var codes: [String] = []
    private(set) var names: [String] = []

    init(claims: [String: ClaimAnswer], polls: [PollAnswer]) {
        self.claims = claims
        self.polls = polls
    }

    func claim(baseURL: URL, code: String, deviceName: String) async throws -> PairingClaimResponse {
        let host = baseURL.host() ?? ""
        claimedHosts.append(host)
        codes.append(code)
        names.append(deviceName)
        switch claims[host] ?? .offline {
        case .ok(let r): return r
        case .http(let status, let message): throw DaemonClientError.http(status: status, code: nil, message: message)
        case .offline: throw URLError(.cannotConnectToHost)
        }
    }

    func poll(baseURL: URL, pollToken: String) async throws -> PairingPollResponse {
        let next = polls.isEmpty ? PollAnswer.status(.pending) : polls.removeFirst()
        switch next {
        case .status(let s, let token, let fp):
            return PairingPollResponse(deviceID: token == nil ? nil : "dev_1", expiresAt: Date.now.epochMs + 60_000,
                                       fingerprint: fp, status: s, token: token)
        case .http(let status): throw DaemonClientError.http(status: status, code: nil, message: nil)
        case .offline: throw URLError(.timedOut)
        }
    }
}

private func claimOK(name: String? = "Studio", fingerprint: String = "fp-1", expiresIn: Int = 300_000) -> ScriptedPairingAPI.ClaimAnswer {
    .ok(PairingClaimResponse(claimID: "pcl_1", expiresAt: Date.now.epochMs + expiresIn, fingerprint: fingerprint,
                             name: name, pollToken: "poll_1", status: .pending))
}

@MainActor
@Suite("Pairing state machine")
struct PairingFlowTests {
    private func flow(_ api: ScriptedPairingAPI, tailnet: Bool = true) -> PairingFlow {
        PairingFlow(api: api, pollInterval: .milliseconds(1), hasTailnet: { tailnet })
    }

    @Test func claimsThenWaitsThenSavesTheDeviceToken() async throws {
        let api = ScriptedPairingAPI(claims: ["mac.tail1.ts.net": claimOK()],
                                     polls: [.status(.pending), .status(.pending), .status(.approved, token: "ccxd_1.s")])
        let f = flow(api)
        var saved: DaemonEndpoint?
        f.onApproved = { saved = $0 }
        await f.run(PairingTarget(code: "k7q2-m9xd", hosts: ["mac.tail1.ts.net"], fingerprint: "fp-1"), deviceName: "Alex's iPhone")
        guard case .paired(let endpoint) = f.phase else { Issue.record("phase \(f.phase)"); return }
        #expect(endpoint.token == "ccxd_1.s")
        #expect(endpoint.deviceId == "dev_1")
        #expect(endpoint.macName == "Studio")
        #expect(endpoint.baseURL.absoluteString == "http://mac.tail1.ts.net:47800")
        #expect(saved == endpoint)
        #expect(await api.codes == ["K7Q2M9XD"])
        #expect(await api.names == ["Alex's iPhone"])
    }

    @Test func triesTheNextHostWhenOneIsUnreachable() async {
        let api = ScriptedPairingAPI(claims: ["100.64.0.7": claimOK()], polls: [.status(.approved, token: "t")])
        let f = flow(api)
        await f.run(PairingTarget(code: "K7Q2M9XD", hosts: ["mac.tail1.ts.net", "100.64.0.7"]), deviceName: "iPhone")
        #expect(await api.claimedHosts == ["mac.tail1.ts.net", "100.64.0.7"])
        guard case .paired(let e) = f.phase else { Issue.record("phase \(f.phase)"); return }
        #expect(e.baseURL.host() == "100.64.0.7")
    }

    @Test func nothingAnswersWithoutTailscaleSaysTailscaleIsOff() async {
        let api = ScriptedPairingAPI(claims: [:], polls: [])
        let f = flow(api, tailnet: false)
        await f.run(PairingTarget(code: "K7Q2M9XD", hosts: ["mac.tail1.ts.net", "100.64.0.7"]), deviceName: "iPhone")
        #expect(f.phase == .failed(.tailscaleOff(tried: ["mac.tail1.ts.net", "100.64.0.7"])))
        #expect(PairingFailure.tailscaleOff(tried: []).suggestsTailscale)
    }

    @Test func nothingAnswersWithTailscaleSaysUnreachable() async {
        let f = flow(ScriptedPairingAPI(claims: [:], polls: []), tailnet: true)
        await f.run(PairingTarget(code: "K7Q2M9XD", hosts: ["100.64.0.7"]), deviceName: "iPhone")
        #expect(f.phase == .failed(.unreachable(tried: ["100.64.0.7"])))
    }

    @Test func daemonAnswersMapToFailures() async {
        let cases: [(ScriptedPairingAPI.ClaimAnswer, PairingFailure)] = [
            (.http(403, "that code is not valid: check it on the Mac"), .wrongCode),
            (.http(403, "pairing claims come from the phone over Tailscale, not from this Mac"), .fromThisMac),
            (.http(403, "this Tailscale peer is not allowed"), .otherAccount),
            (.http(404, "no pairing code is open"), .codeExpired),
            (.http(429, "too many pairing attempts"), .rateLimited),
        ]
        for (answer, failure) in cases {
            let f = flow(ScriptedPairingAPI(claims: ["100.64.0.7": answer], polls: []))
            await f.run(PairingTarget(code: "K7Q2M9XD", hosts: ["100.64.0.7"]), deviceName: "iPhone")
            #expect(f.phase == .failed(failure))
        }
    }

    @Test func deniedExpiredAndWrongMacEndTheWait() async {
        for (poll, failure) in [(ScriptedPairingAPI.PollAnswer.status(.denied), PairingFailure.denied),
                                (.status(.expired), .codeExpired), (.http(404), .codeExpired),
                                (.status(.pending, fingerprint: "fp-other"), .wrongMac)] {
            let f = flow(ScriptedPairingAPI(claims: ["100.64.0.7": claimOK()], polls: [.status(.pending), poll]))
            await f.run(PairingTarget(code: "K7Q2M9XD", hosts: ["100.64.0.7"]), deviceName: "iPhone")
            #expect(f.phase == .failed(failure))
        }
    }

    @Test func scannedFingerprintMustMatchTheMacThatAnswers() async {
        let f = flow(ScriptedPairingAPI(claims: ["100.64.0.7": claimOK(fingerprint: "fp-evil")], polls: []))
        await f.run(PairingTarget(code: "K7Q2M9XD", hosts: ["100.64.0.7"], fingerprint: "fp-1"), deviceName: "iPhone")
        #expect(f.phase == .failed(.wrongMac))
    }

    @Test func pollOutagesKeepWaitingThenGiveUp() async {
        let outages = Array(repeating: ScriptedPairingAPI.PollAnswer.offline, count: PairingFlow.maxPollFailures)
        let f = flow(ScriptedPairingAPI(claims: ["100.64.0.7": claimOK()], polls: [.offline, .status(.approved, token: "t")]))
        await f.run(PairingTarget(code: "K7Q2M9XD", hosts: ["100.64.0.7"]), deviceName: "iPhone")
        guard case .paired = f.phase else { Issue.record("a single outage must not end pairing: \(f.phase)"); return }

        let g = flow(ScriptedPairingAPI(claims: ["100.64.0.7": claimOK()], polls: outages))
        await g.run(PairingTarget(code: "K7Q2M9XD", hosts: ["100.64.0.7"]), deviceName: "iPhone")
        #expect(g.phase == .failed(.unreachable(tried: ["100.64.0.7"])))
    }

    @Test func badCodeOrNoAddressFailBeforeAnyRequest() async {
        let api = ScriptedPairingAPI(claims: [:], polls: [])
        let f = flow(api)
        await f.run(PairingTarget(code: "K7Q2", hosts: ["100.64.0.7"]), deviceName: "iPhone")
        #expect(f.phase == .failed(.invalidCode))
        await f.run(PairingTarget(code: "K7Q2M9XD", hosts: []), deviceName: "iPhone")
        #expect(f.phase == .failed(.noAddress))
        // Plain http to a LAN address is refused by the URL policy: no request either.
        await f.run(PairingTarget(code: "K7Q2M9XD", hosts: ["192.168.1.20"]), deviceName: "iPhone")
        #expect(f.phase == .failed(.noAddress))
        #expect(await api.claimedHosts.isEmpty)
    }

    @Test func keychainFailureIsNotPaired() async {
        let f = flow(ScriptedPairingAPI(claims: ["100.64.0.7": claimOK()], polls: [.status(.approved, token: "t")]))
        f.onApproved = { _ in throw DaemonConfigStore.StoreError.keychain(-25300) }
        await f.run(PairingTarget(code: "K7Q2M9XD", hosts: ["100.64.0.7"]), deviceName: "iPhone")
        guard case .failed(.other(let why)) = f.phase else { Issue.record("phase \(f.phase)"); return }
        #expect(why.contains("Keychain"))
    }

    @Test func mockMacApprovesTheDocumentedCode() async {
        let f = PairingFlow(api: MockPairingAPI(outcome: .approve), pollInterval: .milliseconds(1), hasTailnet: { true })
        await f.run(PairingTarget.manual(code: MockPairingAPI.code, address: "127.0.0.1:47800"), deviceName: "iPhone")
        guard case .paired(let e) = f.phase else { Issue.record("phase \(f.phase)"); return }
        #expect(e.deviceId == "dev_mock")
    }
}

@Suite("Pairing codes and QR payloads")
struct PairingCodecTests {
    @Test func qrRoundTripsAndRejectsOtherCodes() throws {
        let payload = PairingPayload(code: "K7Q2-M9XD", expiresAt: 1_797_270_300_000, fingerprint: "3fa1-09bc-77de-1204",
                                     hosts: ["mac.tail-1234.ts.net", "100.64.0.7"], name: "Studio", port: 47800, v: 1)
        let text = PairingQR.encode(payload)
        #expect(text.hasPrefix("ccx-pair:v1:"))
        #expect(!text.contains("=") && !text.contains("+") && !text.contains("/"))
        #expect(try PairingQR.decode(text) == payload)
        #expect(throws: PairingQR.Problem.notCcx) { try PairingQR.decode("https://example.com") }
        #expect(throws: PairingQR.Problem.unreadable) { try PairingQR.decode("ccx-pair:v1:!!!") }
        let target = PairingTarget(payload: payload)
        #expect(target.hosts == ["mac.tail-1234.ts.net", "100.64.0.7"])
        #expect(target.fingerprint == "3fa1-09bc-77de-1204")
        #expect(target.macName == "Studio")
    }

    @Test func codesNormaliseLikeTheDaemon() {
        #expect(PairingCode.normalize("k7q2-m9xd") == "K7Q2M9XD")
        #expect(PairingCode.normalize("O1IL abcd") == "0111ABCD")
        #expect(PairingCode.isComplete("k7q2 m9xd"))
        #expect(!PairingCode.isComplete("K7Q2-M9X"))
        #expect(!PairingCode.isComplete("K7Q2-M9XU")) // U is not in the alphabet
        #expect(PairingCode.format("k7q2m") == "K7Q2-M")
        #expect(PairingCode.format("k7q2m9xd99") == "K7Q2-M9XD")
        #expect(PairingCode.format("k7q") == "K7Q")
        #expect(PairingCode.format("K7Q2-") == "K7Q2-") // typed dash kept
        #expect(PairingCode.format("K7Q2-M") == "K7Q2-M")
    }

    @Test func manualAddressesTakeAPort() {
        #expect(PairingTarget.manual(code: "x", address: "studio.tail1.ts.net").hosts == ["studio.tail1.ts.net"])
        #expect(PairingTarget.manual(code: "x", address: "studio.tail1.ts.net").port == 47800)
        let p = PairingTarget.manual(code: "x", address: "http://100.64.0.7:47999/")
        #expect(p.hosts == ["100.64.0.7"])
        #expect(p.port == 47999)
        #expect(p.baseURL(host: "100.64.0.7")?.absoluteString == "http://100.64.0.7:47999")
        #expect(PairingTarget.manual(code: "x", address: "  ").hosts.isEmpty)
    }

    @Test func tailnetHosts() {
        #expect(TailnetProbe.isTailnetHost("mac.tail1.ts.net"))
        #expect(TailnetProbe.isTailnetHost("100.100.1.2"))
        #expect(!TailnetProbe.isTailnetHost("100.200.1.2"))
        #expect(!TailnetProbe.isTailnetHost("127.0.0.1"))
    }
}

@MainActor
@Suite("Device revocation")
struct RevocationTests {
    @Test func revokedEventForThisDeviceStopsTheStore() async {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)), autoReconnect: false)
        var called = 0
        store.onRevoked = { called += 1 }
        store.apply(.deviceRevoked(deviceId: "dev_other"))
        #expect(!store.revoked) // the mock has no device id; another device's revocation is not ours
        store.apply(.deviceRevoked(deviceId: ""))
        #expect(store.revoked)
        #expect(called == 1)
        store.apply(.deviceRevoked(deviceId: ""))
        #expect(called == 1)
    }

    @Test func only401ToADeviceTokenIsARevocation() {
        let e401 = DaemonClientError.http(status: 401, code: "unauthorized")
        #expect(AppStore.isRevocation(e401, deviceId: "dev_1"))
        #expect(!AppStore.isRevocation(e401, deviceId: nil))
        #expect(!AppStore.isRevocation(DaemonClientError.http(status: 503, code: nil), deviceId: "dev_1"))
    }

    @Test func wireEventsDecode() throws {
        let json = #"{"type":"device.revoked","seq":3,"ts":1,"payload":{"deviceId":"dev_9"}}"#
        let event = try JSONDecoder().decode(Event.self, from: Data(json.utf8))
        guard case .deviceRevoked(let id)? = DaemonEvent(event: event) else { Issue.record("not decoded"); return }
        #expect(id == "dev_9")
    }
}
