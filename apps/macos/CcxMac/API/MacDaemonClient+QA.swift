import Foundation

/// QA-round routes (docs/api-changes-2026-12.md "QA round", packages/protocol ROUTES).
extension MacDaemonClient {
    private func decode<T: Decodable>(_ type: T.Type, _ data: Data) throws -> T {
        try JSONDecoder().decode(T.self, from: data)
    }

    func threadDeletePreview(id: String, choices: DeleteRequestChoices) async throws -> ThreadDeletePreview {
        try decode(ThreadDeletePreview.self, try await send("GET", "v1/threads/\(escape(id))/delete-preview", query: choices.items))
    }

    func threadChanges(id: String) async throws -> ThreadChanges? {
        try decode(ThreadChangesResponse.self, try await send("GET", "v1/threads/\(escape(id))/changes")).changes
    }

    func threadFolder(id: String) async throws -> String? {
        try decode(ThreadFolderResponse.self, try await send("GET", "v1/threads/\(escape(id))/folder")).folder
    }

    func listBranches(projectId: String, query: String?, title: String?) async throws -> ListBranchesResponse {
        var q = [URLQueryItem(name: "limit", value: "200")]
        if let query, !query.isEmpty { q.append(URLQueryItem(name: "q", value: query)) }
        if let title, !title.isEmpty { q.append(URLQueryItem(name: "title", value: title)) }
        return try decode(ListBranchesResponse.self, try await send("GET", "v1/projects/\(escape(projectId))/branches", query: q))
    }

    func moveWorktree(threadId: String, name: String?) async throws -> MoveWorktreeResponse {
        let data = try await send("POST", "v1/threads/\(escape(threadId))/move-worktree", body: MoveWorktreeRequest(name: name),
                                  timeout: LiveDaemonClient.slowTimeout)
        // Through the wire shim (unknown thread kinds / statuses from a newer daemon).
        guard var root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return try decode(MoveWorktreeResponse.self, data)
        }
        if var t = root["thread"] as? [String: Any] {
            WireCompat.normalizeThread(&t)
            root["thread"] = t
        }
        return try decode(MoveWorktreeResponse.self, try JSONSerialization.data(withJSONObject: root))
    }

    func createThread(projectId: String, kind: NewThreadChoice, inWorktree path: String, agent: String?) async throws -> CcxThread {
        let body = Self.createRequest(projectId: projectId, choice: kind == .worktree ? .claude : kind, title: nil, worktreePath: path, agent: agent)
        return try Self.decodeThread(from: try await send("POST", "v1/threads", body: body, timeout: LiveDaemonClient.slowTimeout))
    }

    func createWorktreeThread(projectId: String, branch: BranchPick, agent: String?) async throws -> CcxThread {
        let r = branch.request
        var body: [String: AnyEncodable] = ["projectId": AnyEncodable(projectId), "worktree": AnyEncodable(true),
                                             "branch": AnyEncodable(r.branch)]
        if let base = r.baseRef { body["baseRef"] = AnyEncodable(base) }
        if r.fetch == true { body["fetch"] = AnyEncodable(true) }
        if r.useExisting == true { body["useExistingBranch"] = AnyEncodable(true) }
        body["agent"] = Self.agentKey(agent, for: .worktree)
        return try Self.decodeThread(from: try await send("POST", "v1/threads", body: body, timeout: LiveDaemonClient.slowTimeout))
    }

    func listAgents() async throws -> [AgentInfo] {
        try decode(ListAgentsResponse.self, try await send("GET", "v1/agents")).agents
    }

    func handoffPreview(threadId: String, to agent: String) async throws -> HandoffPreview {
        try decode(HandoffPreview.self, try await send("GET", "v1/threads/\(escape(threadId))/handoff",
                                                       query: [URLQueryItem(name: "to", value: agent)], timeout: LiveDaemonClient.slowTimeout))
    }

    func handOff(threadId: String, _ request: HandoffRequest) async throws -> CcxThread {
        try Self.decodeThread(from: try await send("POST", "v1/threads/\(escape(threadId))/handoff", body: request,
                                                   timeout: LiveDaemonClient.slowTimeout))
    }

    func undoHandoff(threadId: String) async throws -> CcxThread {
        try Self.decodeThread(from: try await send("POST", "v1/threads/\(escape(threadId))/handoff/undo", timeout: LiveDaemonClient.slowTimeout))
    }

    func projectDeletePreview(id: String) async throws -> ProjectDeletePreview {
        try decode(ProjectDeletePreview.self, try await send("GET", "v1/projects/\(escape(id))/delete-preview"))
    }

    func searchHistory(threadId: String, query: HistoryQuery) async throws -> HistorySearchResponse {
        try decode(HistorySearchResponse.self, try await send("GET", "v1/threads/\(escape(threadId))/history", query: query.items))
    }

    func scroll(threadId: String, to target: ScrollTarget) async throws -> ScrollPosition {
        try decode(ScrollPosition.self, try await send("POST", "v1/threads/\(escape(threadId))/scroll", body: target.body))
    }

    func scrollPosition(threadId: String) async throws -> ScrollPosition {
        try decode(ScrollPosition.self, try await send("GET", "v1/threads/\(escape(threadId))/scroll"))
    }

    func sizeControl(threadId: String) async throws -> SizeControlResponse {
        try decode(SizeControlResponse.self, try await send("GET", "v1/threads/\(escape(threadId))/size-control"))
    }

    func takeSizeControl(threadId: String, clientId: String) async throws -> SizeControlResponse {
        try decode(SizeControlResponse.self, try await send("POST", "v1/threads/\(escape(threadId))/size-control",
                                                            body: SizeControlRequest(clientID: clientId)))
    }

    func createPairingOffer() async throws -> PairingOffer {
        try decode(PairingOffer.self, try await send("POST", "v1/pairing", body: [String: String]()))
    }

    func cancelPairing() async throws {
        _ = try await send("DELETE", "v1/pairing")
    }

    func pendingPairingClaims() async throws -> [PairingClaim] {
        try decode(PairingPendingResponse.self, try await send("GET", "v1/pairing/pending")).claims
    }

    func decidePairing(claimId: String, approve: Bool) async throws -> PairingDecisionResponse {
        try decode(PairingDecisionResponse.self,
                   try await send("POST", "v1/pairing/\(escape(claimId))/\(approve ? "approve" : "deny")", body: [String: String]()))
    }

    func listDevices() async throws -> [Device] {
        try decode(ListDevicesResponse.self, try await send("GET", "v1/devices")).devices
    }

    func revokeDevice(id: String) async throws {
        _ = try await send("DELETE", "v1/devices/\(escape(id))")
    }

    func recheckPrerequisites() async throws -> PrerequisitesResponse {
        try decode(PrerequisitesResponse.self, try await send("POST", "v1/prerequisites"))
    }

    func usage(range: String, agent: String?, refresh: Bool) async throws -> UsageSummary {
        let asked = ["range": range, "agent": agent, "refresh": refresh ? "true" : nil]
        return try decode(UsageSummary.self, try await send("GET", "v1/usage", query: asked.compactMap { k, v in v.map { URLQueryItem(name: k, value: $0) } }))
    }

    func usageLimits(refresh: Bool) async throws -> UsageLimits {
        try decode(UsageLimits.self, try await send("GET", "v1/usage/limits", query: refresh ? [URLQueryItem(name: "refresh", value: "true")] : [],
                                                    timeout: LiveDaemonClient.slowTimeout))
    }

    func claudeSettings() async throws -> ClaudeLaunchSettings {
        try decode(ClaudeLaunchSettings.self, try await send("GET", "v1/settings/claude"))
    }

    func setClaudeSettings(_ settings: ClaudeLaunchSettings) async throws -> ClaudeLaunchSettings {
        var body = ["skipPermissions": settings.skipPermissions, "skipLastChecks": settings.skipLastChecks]
        body["offerBypass"] = settings.offerBypass // an older daemon does not know it, and refuses what it does not know
        return try decode(ClaudeLaunchSettings.self, try await send("PUT", "v1/settings/claude", body: body))
    }

    func outsideSessions() async throws -> OutsideSessionsSettings {
        try decode(OutsideSessionsSettings.self, try await send("GET", "v1/settings/outside-sessions"))
    }

    func setOutsideSessions(enabled: Bool) async throws -> OutsideSessionsSettings {
        try decode(OutsideSessionsSettings.self, try await send("PUT", "v1/settings/outside-sessions", body: ["enabled": enabled]))
    }

    func decidePermission(id: String, threadId: String, inputDigest: String, allow: Bool, message: String?) async throws {
        let body = PermissionDecisionRequest(answers: nil, decision: allow ? .allow : .deny, inputDigest: inputDigest,
                                             message: message, threadID: threadId)
        _ = try await send("POST", "v1/permissions/\(escape(id))", body: body)
    }

    func answerQuestion(id: String, threadId: String, inputDigest: String, answers: [String: String]) async throws {
        let body = PermissionDecisionRequest(answers: answers, decision: .allow, inputDigest: inputDigest, message: nil, threadID: threadId)
        _ = try await send("POST", "v1/permissions/\(escape(id))", body: body)
    }
}
