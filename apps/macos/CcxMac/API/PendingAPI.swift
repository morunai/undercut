import Foundation

// Best-guess client side of the daemon APIs that were being added while this app was written
// (docs/api-changes-2026-12.md): project delete/rename + `project.deleted`, thread `activity` (working indicator),
// thread kind `terminal`, `openElsewhere` + takeover, health version.
//
// Everything that depends on a route or field that packages/protocol did not have yet lives in THIS FILE, so moving
// to the final shapes is a one-file change. The decoders are deliberately lenient (several key spellings, Bool or
// object), and the wire shim below keeps the generated Codable types decoding when the daemon sends values they do not
// know yet (e.g. `kind: "terminal"` before Protocol.swift is regenerated).

enum PendingRoutes {
    /// GUESS: `DELETE /v1/projects/:id[?force=true]` → 200; a `project.deleted` event follows. 409 = has live threads.
    static func deleteProject(_ id: String) -> (method: String, path: String) { ("DELETE", "v1/projects/\(id)") }
    /// GUESS: `PATCH /v1/projects/:id {name}` → `{project}`; a `project.updated` event follows.
    static func updateProject(_ id: String) -> (method: String, path: String) { ("PATCH", "v1/projects/\(id)") }
    /// GUESS: `POST /v1/threads/:id/takeover` → 200 once the other claude was closed and the session resumes here.
    static func takeover(_ id: String) -> (method: String, path: String) { ("POST", "v1/threads/\(id)/takeover") }
    /// GUESS: `POST /v1/threads {projectId, kind: "terminal"}` creates a shell window in the project folder.
    static let terminalKind = "terminal"
    /// GUESS: event types the generated `EventType` does not have yet.
    static let projectDeletedEvents: Set<String> = ["project.deleted", "project.removed"]
    static let threadActivityEvents: Set<String> = ["thread.activity"]
}

/// `POST /v1/threads` body including the kinds the generated `CreateThreadRequest` lacks.
struct CreateThreadBody: Encodable, Equatable {
    var projectId: String
    var kind: String?
    var title: String?
    var worktree: Bool?

    static func make(projectId: String, choice: NewThreadChoice, title: String?) -> CreateThreadBody {
        switch choice {
        case .terminal: CreateThreadBody(projectId: projectId, kind: PendingRoutes.terminalKind, title: title, worktree: false)
        case .claude: CreateThreadBody(projectId: projectId, kind: nil, title: title, worktree: false)
        case .worktree: CreateThreadBody(projectId: projectId, kind: nil, title: title, worktree: true)
        }
    }
}

/// GUESS: `Thread.activity` and the `thread.activity` event payload `{threadId, activity}`. Drives
/// "✶ Working… 17s · ↓ 1.5k tokens" and "✻ Brewed for 36s".
struct ThreadActivity: Decodable, Equatable, Sendable {
    /// Epoch ms when the current (or last) turn started.
    var startedAt: Int?
    /// Epoch ms when the last turn ended; nil while working.
    var endedAt: Int?
    /// Output tokens of the current / last turn.
    var outputTokens: Int?
    /// Spinner verb Claude Code shows ("Brewing" / "Brewed"), when the daemon knows it.
    var verb: String?
    /// Explicit working flag, when sent.
    var working: Bool?

    init(startedAt: Int? = nil, endedAt: Int? = nil, outputTokens: Int? = nil, verb: String? = nil, working: Bool? = nil) {
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.outputTokens = outputTokens
        self.verb = verb
        self.working = working
    }

    private struct AnyKey: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }
        init(_ s: String) { stringValue = s }
        init?(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: AnyKey.self)
        func int(_ keys: String...) -> Int? {
            for k in keys {
                if let v = try? c.decode(Int.self, forKey: AnyKey(k)) { return v }
                if let v = try? c.decode(Double.self, forKey: AnyKey(k)) { return Int(v) }
            }
            return nil
        }
        func string(_ keys: String...) -> String? {
            for k in keys { if let v = try? c.decode(String.self, forKey: AnyKey(k)) { return v } }
            return nil
        }
        startedAt = int("startedAt", "since", "turnStartedAt", "start")
        endedAt = int("endedAt", "finishedAt", "turnEndedAt", "end")
        outputTokens = int("outputTokens", "tokens", "tokensOut", "output_tokens")
        verb = string("verb", "label")
        if let w = try? c.decode(Bool.self, forKey: AnyKey("working")) {
            working = w
        } else if let state = string("state", "phase", "status") {
            working = ["working", "running", "busy", "thinking"].contains(state)
        }
    }

    /// Working unless the daemon says otherwise or the turn has ended.
    var isWorking: Bool { working ?? (endedAt == nil && startedAt != nil) }
}

/// GUESS: `Thread.openElsewhere`: the thread's session is open in another terminal (another claude process). Sent as
/// `true`, or an object with details.
struct OpenElsewhere: Equatable, Sendable {
    var pid: Int?
    var tty: String?
    var app: String?

    init(pid: Int? = nil, tty: String? = nil, app: String? = nil) {
        self.pid = pid
        self.tty = tty
        self.app = app
    }

    /// From the raw JSON value: `true`, a string (terminal / app), or `{pid, tty, app|terminal|where}`. `false` / null = nil.
    static func parse(_ value: Any?) -> OpenElsewhere? {
        switch value {
        case let b as Bool: return b ? OpenElsewhere() : nil
        case let s as String: return s.isEmpty ? nil : OpenElsewhere(app: s)
        case let o as [String: Any]:
            if let open = o["open"] as? Bool, !open { return nil }
            return OpenElsewhere(pid: (o["pid"] as? NSNumber)?.intValue, tty: o["tty"] as? String,
                                 app: (o["app"] ?? o["terminal"] ?? o["where"]) as? String)
        default: return nil
        }
    }

    /// "another terminal (Warp, pid 4242)"
    var description: String {
        var details: [String] = []
        if let app { details.append(app) }
        if let tty { details.append(tty) }
        if let pid { details.append("pid \(pid)") }
        return details.isEmpty ? "another terminal" : "another terminal (\(details.joined(separator: ", ")))"
    }
}

/// Per-thread fields the generated `Thread` lacks.
struct ThreadExtras: Equatable, Sendable {
    /// Raw `kind` when the generated enum does not know it (e.g. "terminal").
    var kind: String?
    var activity: ThreadActivity?
    var openElsewhere: OpenElsewhere?

    init(kind: String? = nil, activity: ThreadActivity? = nil, openElsewhere: OpenElsewhere? = nil) {
        self.kind = kind
        self.activity = activity
        self.openElsewhere = openElsewhere
    }
}

/// JSON-level shim between the wire and the generated Codable types.
enum WireCompat {
    /// Rewrites one thread object so `Thread` decodes it, and returns what the generated struct would drop.
    static func normalizeThread(_ obj: inout [String: Any]) -> ThreadExtras {
        var extras = ThreadExtras()
        if let kind = obj["kind"] as? String {
            if kind == PendingRoutes.terminalKind { extras.kind = kind }
            if ThreadKind(rawValue: kind) == nil { obj["kind"] = ThreadKind.task.rawValue }
        }
        if let status = obj["status"] as? String, ThreadStatus(rawValue: status) == nil {
            obj["status"] = ThreadStatus.idle.rawValue
        }
        if let raw = obj["activity"], !(raw is NSNull) {
            extras.activity = decodeActivity(raw)
        }
        extras.openElsewhere = OpenElsewhere.parse(obj["openElsewhere"])
        return extras
    }

    /// Normalizes `threads` of a state snapshot object; returns extras by thread id.
    static func normalizeState(_ state: inout [String: Any]) -> [String: ThreadExtras] {
        var out: [String: ThreadExtras] = [:]
        if var threads = state["threads"] as? [[String: Any]] {
            for i in threads.indices {
                let extras = normalizeThread(&threads[i])
                if let id = threads[i]["id"] as? String, extras != ThreadExtras() { out[id] = extras }
            }
            state["threads"] = threads
        }
        if var projects = state["projects"] as? [[String: Any]] {
            for i in projects.indices {
                if let kind = projects[i]["kind"] as? String, ProjectKind(rawValue: kind) == nil { projects[i]["kind"] = nil }
            }
            state["projects"] = projects
        }
        return out
    }

    static func decodeActivity(_ raw: Any) -> ThreadActivity? {
        guard JSONSerialization.isValidJSONObject(raw), let data = try? JSONSerialization.data(withJSONObject: raw) else {
            return nil
        }
        return try? JSONDecoder().decode(ThreadActivity.self, from: data)
    }

    static func decodeSnapshot(_ data: Data) throws -> MacSnapshot {
        guard var root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return MacSnapshot(state: try JSONDecoder().decode(StateSnapshot.self, from: data), extras: [:])
        }
        let extras = normalizeState(&root)
        let state = try JSONDecoder().decode(StateSnapshot.self, from: JSONSerialization.data(withJSONObject: root))
        return MacSnapshot(state: state, extras: extras)
    }

    /// One wire event → zero or more app events (core first, then extras).
    static func decodeEvent(_ data: Data) -> [MacEvent] {
        guard var root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let type = root["type"] as? String else { return [] }
        var payload = root["payload"] as? [String: Any] ?? [:]
        let threadId = (payload["threadId"] as? String) ?? (root["threadId"] as? String)

        if PendingRoutes.projectDeletedEvents.contains(type) {
            let id = (payload["projectId"] as? String) ?? ((payload["project"] as? [String: Any])?["id"] as? String)
            return id.map { [.projectRemoved(id: $0)] } ?? []
        }
        if PendingRoutes.threadActivityEvents.contains(type) {
            guard let threadId else { return [] }
            var out: [MacEvent] = [.activity(threadId: threadId, payload["activity"].flatMap(decodeActivity))]
            if var thread = payload["thread"] as? [String: Any] {
                let extras = normalizeThread(&thread)
                payload["thread"] = thread
                out.append(.extras(threadId: threadId, extras))
            }
            return out
        }
        guard EventType(rawValue: type) != nil else { return [] }

        var extra: [MacEvent] = []
        if var thread = payload["thread"] as? [String: Any] {
            let extras = normalizeThread(&thread)
            payload["thread"] = thread
            if let id = thread["id"] as? String { extra.append(.extras(threadId: id, extras)) }
        }
        if var state = payload["state"] as? [String: Any] {
            extra.append(.snapshotExtras(normalizeState(&state)))
            payload["state"] = state
        }
        if let raw = payload["activity"], !(raw is NSNull), let threadId {
            extra.append(.activity(threadId: threadId, decodeActivity(raw)))
        }
        root["payload"] = payload
        guard let normalized = try? JSONSerialization.data(withJSONObject: root),
              let wire = try? JSONDecoder().decode(Event.self, from: normalized),
              let event = DaemonEvent(event: wire) else { return extra }
        return [.core(event)] + extra
    }
}
