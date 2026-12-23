import Foundation

/// Groups (§10) and child terminals (§11) routes.
extension MacDaemonClient {
    func createGroup(projectId: String, name: String, color: GroupColor?) async throws -> GroupInfo {
        var body: [String: AnyEncodable] = ["name": AnyEncodable(name)]
        if let color { body["color"] = AnyEncodable(color.rawValue) }
        return try Self.decodeGroup(try await send("POST", "v1/projects/\(escape(projectId))/groups", body: body))
    }

    func updateGroup(id: String, patch: GroupPatch) async throws -> GroupInfo {
        try Self.decodeGroup(try await send("PATCH", "v1/groups/\(escape(id))", body: patch))
    }

    func deleteGroup(id: String) async throws {
        _ = try await send("DELETE", "v1/groups/\(escape(id))")
    }

    func setThreadGroup(threadId: String, groupId: String?) async throws -> CcxThread? {
        let data = try await send("PATCH", "v1/threads/\(escape(threadId))", body: MacThreadGroupBody(groupId: groupId))
        return try? Self.decodeThread(from: data)
    }

    func createHomeTerminal() async throws -> CcxThread {
        let body: [String: AnyEncodable] = ["home": AnyEncodable(true), "kind": AnyEncodable("terminal")]
        return try Self.decodeThread(from: try await send("POST", "v1/threads", body: body, timeout: LiveDaemonClient.slowTimeout))
    }

    func moveTerminal(threadId: String, projectId: String?, groupId: String?) async throws -> CcxThread? {
        let data = try await send("PATCH", "v1/threads/\(escape(threadId))",
                                  body: TerminalMoveBody(projectId: projectId, groupId: groupId))
        return try? Self.decodeThread(from: data)
    }

    func createTerminal(threadId: String, cwd: String?) async throws -> AuxTerminal {
        var body: [String: AnyEncodable] = [:]
        if let cwd { body["cwd"] = AnyEncodable(cwd) }
        return try Self.decodeTerminal(try await send("POST", "v1/threads/\(escape(threadId))/terminals", body: body))
    }

    func renameTerminal(id: String, title: String) async throws -> AuxTerminal {
        try Self.decodeTerminal(try await send("PATCH", "v1/terminals/\(escape(id))", body: ["title": title]))
    }

    func deleteTerminal(id: String) async throws {
        _ = try await send("DELETE", "v1/terminals/\(escape(id))")
    }

    /// `{group}` (`GroupResponse`).
    static func decodeGroup(_ data: Data) throws -> GroupInfo {
        let root = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard let g = root?["group"], let d = try? JSONSerialization.data(withJSONObject: g) else {
            throw DaemonClientError.http(status: 200, code: nil, message: "Unexpected answer from the daemon.")
        }
        return try JSONDecoder().decode(GroupInfo.self, from: d)
    }

    /// `{terminal}` (`TerminalResponse`).
    static func decodeTerminal(_ data: Data) throws -> AuxTerminal {
        let root = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard let t = root?["terminal"], let d = try? JSONSerialization.data(withJSONObject: t) else {
            throw DaemonClientError.http(status: 200, code: nil, message: "Unexpected answer from the daemon.")
        }
        return try JSONDecoder().decode(AuxTerminal.self, from: d)
    }
}

/// `PATCH /v1/threads/:id {groupId}` with an explicit `null` for "ungroup" (a synthesized encoder would omit nil,
/// which means "unchanged").
/// `projectId: null` is sent (out of every project); no group: the key is left out.
struct TerminalMoveBody: Encodable, Sendable {
    var projectId: String?
    var groupId: String?

    enum CodingKeys: String, CodingKey { case projectId, groupId }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(projectId, forKey: .projectId)
        try c.encodeIfPresent(groupId, forKey: .groupId)
    }
}

struct MacThreadGroupBody: Encodable, Sendable {
    var groupId: String?

    enum CodingKeys: String, CodingKey { case groupId }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(groupId, forKey: .groupId)
    }
}
