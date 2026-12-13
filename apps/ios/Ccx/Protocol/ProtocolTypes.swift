// TEMPORARY — replace with packages/protocol generated types.
//
// Hand-written mirror of SPEC §3 so the iOS shell can be built before the
// JSON Schema → quicktype codegen exists. Everything the app consumes from the
// daemon lives in this one file, so swapping to the generated `Codable` structs
// is a single import change (plus typealiases if generated names differ, e.g.
// quicktype's `Thread` vs our `CcxThread`, which avoids clashing with
// `Foundation.Thread`).
//
// Types marked "PROPOSED" are not in SPEC §3 yet but are implied by §4.3
// (normalized messages) and §4.7 (`POST /v1/permissions/:id`). They should be
// added to the JSON Schema by the protocol track.

import Foundation

// MARK: - SPEC §3

struct Project: Codable, Sendable, Hashable, Identifiable {
    var id: String
    var name: String
    var repoPath: String
    var createdAt: Date
    var pinned: Bool
}

enum ThreadKind: String, Codable, Sendable, Hashable {
    case issue, fork, task
}

enum ThreadStatus: String, Codable, Sendable, Hashable, CaseIterable {
    case working
    case needsInput = "needs_input"
    case idle
    case done
    case failed
}

/// SPEC §3 `Thread`.
struct CcxThread: Codable, Sendable, Hashable, Identifiable {
    var id: String
    var projectId: String
    var title: String
    var kind: ThreadKind
    var parentThreadId: String?
    var forkPointMessageUuid: String?
    var worktreePath: String
    var branch: String
    var tmuxWindow: String
    var status: ThreadStatus
    var sessionIds: [String]
    var activeSessionId: String
    var createdAt: Date
    var updatedAt: Date
}

enum AgentKind: String, Codable, Sendable, Hashable {
    case subagent, shell
}

/// SPEC §3 leaves `Agent.status` open; §4.6 adds `interrupted` after recovery.
enum AgentStatus: String, Codable, Sendable, Hashable {
    case running, done, failed, interrupted
}

/// SPEC §3 `Agent`. `id` is the `tool_use_id` that spawned it.
struct Agent: Codable, Sendable, Hashable, Identifiable {
    var id: String
    var threadId: String
    var sessionId: String
    var kind: AgentKind
    var label: String
    var status: AgentStatus
    var startedAt: Date
    var endedAt: Date?
    var transcriptPath: String?
}

/// SPEC §3 `Statusline`.
struct Statusline: Codable, Sendable, Hashable {
    var threadId: String
    var model: String
    var costUsd: Double
    var contextPct: Double
    var contextTokens: Int
    var limit5hPct: Double
    var limit7dPct: Double
    var raw: JSONValue?
}

/// SPEC §3 `Event` — the envelope pushed over `WS /v1/events`.
struct EventEnvelope: Codable, Sendable, Hashable {
    var type: String
    var threadId: String?
    var payload: JSONValue
    var ts: Date
}

// MARK: - PROPOSED (not yet in SPEC §3)

/// A pending permission prompt forwarded by the permission hook (SPEC §4.2).
struct PermissionRequest: Codable, Sendable, Hashable, Identifiable {
    var id: String
    var threadId: String
    var sessionId: String
    var agentId: String?
    var toolName: String
    var input: JSONValue
    var createdAt: Date
}

enum PermissionDecision: String, Codable, Sendable, Hashable {
    case allow, deny
}

/// Normalized transcript message (SPEC §4.3).
enum MessageKind: String, Codable, Sendable, Hashable {
    case user
    case assistantText = "assistant_text"
    case toolUse = "tool_use"
    case toolResult = "tool_result"
    case thinking
}

struct ChatMessage: Codable, Sendable, Hashable, Identifiable {
    var uuid: String
    var threadId: String
    var sessionId: String
    /// `nil` for the main agent; otherwise the subagent's `Agent.id`.
    var agentId: String?
    var kind: MessageKind
    var text: String
    var toolName: String?
    var toolUseId: String?
    var input: JSONValue?
    var isError: Bool?
    var ts: Date

    var id: String { uuid }
}

/// `GET /v1/state` response.
struct StateSnapshot: Codable, Sendable, Hashable {
    var projects: [Project]
    var threads: [CcxThread]
    var agents: [Agent]
    var statuslines: [Statusline]
    var permissions: [PermissionRequest]
}

// MARK: - JSON value

/// Arbitrary JSON (tool inputs, statusline `raw`, event payloads).
enum JSONValue: Codable, Sendable, Hashable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    init(from decoder: any Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let s): try c.encode(s)
        case .number(let n): try c.encode(n)
        case .bool(let b): try c.encode(b)
        case .object(let o): try c.encode(o)
        case .array(let a): try c.encode(a)
        case .null: try c.encodeNil()
        }
    }

    subscript(key: String) -> JSONValue? {
        if case .object(let o) = self { return o[key] }
        return nil
    }

    var stringValue: String? {
        switch self {
        case .string(let s): return s
        case .number(let n): return n.rounded() == n ? String(Int(n)) : String(n)
        case .bool(let b): return b ? "true" : "false"
        default: return nil
        }
    }

    /// Pretty-printed JSON for expanded tool rows.
    var prettyPrinted: String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(self), let s = String(data: data, encoding: .utf8) else { return "" }
        return s
    }

    /// Decode a payload into a concrete type (round-trips through JSON).
    func decode<T: Decodable>(_ type: T.Type, using decoder: JSONDecoder = .ccx) throws -> T {
        let data = try JSONEncoder.ccx.encode(self)
        return try decoder.decode(T.self, from: data)
    }
}

extension JSONEncoder {
    /// ISO-8601 with milliseconds, matching JS `Date.prototype.toISOString()`.
    static var ccx: JSONEncoder {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .custom { date, encoder in
            var c = encoder.singleValueContainer()
            try c.encode(date.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
        }
        return e
    }
}

extension JSONDecoder {
    /// Accepts ISO-8601 with or without fractional seconds (JS `toISOString()`)
    /// and epoch milliseconds, since the daemon's date encoding is not pinned yet.
    static var ccx: JSONDecoder {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { decoder in
            let c = try decoder.singleValueContainer()
            if let ms = try? c.decode(Double.self) {
                return Date(timeIntervalSince1970: ms / 1000)
            }
            let s = try c.decode(String.self)
            if let date = try? Date(s, strategy: .iso8601) { return date }
            if let date = try? Date(s, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)) {
                return date
            }
            throw DecodingError.dataCorruptedError(in: c, debugDescription: "Unrecognized date: \(s)")
        }
        return d
    }
}
