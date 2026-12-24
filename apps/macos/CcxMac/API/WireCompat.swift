import Foundation

/// JSON-level shim between the wire and the generated Codable types (packages/protocol/swift/Protocol.swift).
///
/// The generated decoders map most unknown enum values to a known one (SWIFT_ENUM_FALLBACKS), so a snapshot from a
/// newer daemon decodes as it is. What still throws (a strict enum, a field of a shape this app does not know) would
/// make a whole snapshot fail: it is normalized here, to what those decoders give where they have a fallback. Unknown
/// events are skipped, so the app keeps working against a newer daemon until it is updated too.
enum WireCompat {
    static func normalizeThread(_ obj: inout [String: Any]) {
        if let kind = obj["kind"] as? String, ThreadKind(rawValue: kind) == nil { obj["kind"] = ThreadKind.task.rawValue }
        if let status = obj["status"] as? String, ThreadStatus(rawValue: status) == nil { obj["status"] = ThreadStatus.idle.rawValue }
        if let oe = obj["openElsewhere"], !(oe is [String: Any]) { obj["openElsewhere"] = nil }
        if var icon = obj["icon"] as? [String: Any], let setBy = icon["setBy"] as? String {
            if ThreadIconSetBy(rawValue: setBy) == nil { icon["setBy"] = ThreadIconSetBy.claude.rawValue }
            obj["icon"] = icon
        } else if obj["icon"] != nil { obj["icon"] = nil }
    }

    /// A state this app does not know shows as done (what the generated decoder does).
    static func normalizeActivity(_ obj: Any?) -> [String: Any]? {
        guard var a = obj as? [String: Any], let state = a["state"] as? String else { return nil }
        if ThreadActivityState(rawValue: state) == nil { a["state"] = ThreadActivityState.done.rawValue }
        return a
    }

    /// A state this app does not know shows as a draft, checks with an outcome it does not know as running (what the
    /// generated decoders do).
    static func normalizePullRequests(_ obj: Any?) -> [[String: Any]] {
        (obj as? [[String: Any]] ?? []).compactMap { pr in
            guard let state = pr["state"] as? String else { return nil }
            var pr = pr
            if PullRequestState(rawValue: state) == nil { pr["state"] = PullRequestState.draft.rawValue }
            if let checks = pr["checks"], (checks as? String).flatMap(PullRequestChecks.init) == nil { pr["checks"] = PullRequestChecks.running.rawValue }
            return pr
        }
    }

    static func normalizeState(_ state: inout [String: Any]) {
        if var threads = state["threads"] as? [[String: Any]] {
            for i in threads.indices { normalizeThread(&threads[i]) }
            state["threads"] = threads
        }
        if var projects = state["projects"] as? [[String: Any]] {
            for i in projects.indices {
                if let kind = projects[i]["kind"] as? String, ProjectKind(rawValue: kind) == nil { projects[i]["kind"] = ProjectKind.repo.rawValue }
            }
            state["projects"] = projects
        }
        // Groups (§10): an unknown palette colour from a newer daemon shows as gray, never fails the snapshot.
        if var groups = state["groups"] as? [[String: Any]] {
            for i in groups.indices {
                if let c = groups[i]["color"] as? String, GroupColor(rawValue: c) == nil { groups[i]["color"] = GroupColor.gray.rawValue }
            }
            state["groups"] = groups
        }
        if let activities = state["activities"] as? [Any] {
            state["activities"] = activities.compactMap(normalizeActivity)
        }
        if var threads = state["pullRequests"] as? [[String: Any]] {
            for i in threads.indices { threads[i]["pullRequests"] = normalizePullRequests(threads[i]["pullRequests"]) }
            state["pullRequests"] = threads
        }
    }

    /// Decoded as it is when it can be; else normalized first, which gives the same values for what decodes.
    static func decodeSnapshot(_ data: Data) throws -> StateSnapshot {
        if let s = try? JSONDecoder().decode(StateSnapshot.self, from: data) { return s }
        return try decodeSnapshotNormalized(data)
    }

    static func decodeSnapshotNormalized(_ data: Data) throws -> StateSnapshot {
        guard var root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return try JSONDecoder().decode(StateSnapshot.self, from: data)
        }
        normalizeState(&root)
        return try JSONDecoder().decode(StateSnapshot.self, from: JSONSerialization.data(withJSONObject: root))
    }

    static func decodeThread(_ obj: [String: Any]) throws -> CcxThread {
        var t = obj
        normalizeThread(&t)
        return try JSONDecoder().decode(CcxThread.self, from: JSONSerialization.data(withJSONObject: t))
    }

    /// One wire event → the shared reducer's event, or nil (unknown type, malformed).
    static func decodeEvent(_ data: Data) -> DaemonEvent? {
        if let wire = try? JSONDecoder().decode(Event.self, from: data) { return daemonEvent(wire) }
        return decodeEventNormalized(data)
    }

    /// Messages the daemon left out (`omitted`: a fork's copied history) are on the newest page: a gap, which fetches it.
    static func daemonEvent(_ wire: Event) -> DaemonEvent? {
        let event = DaemonEvent(event: wire)
        if wire.payload.omitted == true, case .transcriptAppended(let threadId, let agentId, _, _)? = event {
            return .transcriptGap(TranscriptKey(threadId: threadId, agentId: agentId))
        }
        return event
    }

    static func decodeEventNormalized(_ data: Data) -> DaemonEvent? {
        guard var root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let type = root["type"] as? String, EventType(rawValue: type) != nil else { return nil }
        var payload = root["payload"] as? [String: Any] ?? [:]
        if var thread = payload["thread"] as? [String: Any] {
            normalizeThread(&thread)
            payload["thread"] = thread
        }
        if var state = payload["state"] as? [String: Any] {
            normalizeState(&state)
            payload["state"] = state
        }
        if payload["activity"] != nil { payload["activity"] = normalizeActivity(payload["activity"]) }
        if payload["pullRequests"] != nil { payload["pullRequests"] = normalizePullRequests(payload["pullRequests"]) }
        root["payload"] = payload
        guard let normalized = try? JSONSerialization.data(withJSONObject: root),
              let wire = try? JSONDecoder().decode(Event.self, from: normalized) else { return nil }
        return daemonEvent(wire)
    }
}

extension OpenElsewhere {
    /// "Warp (ttys008)", "another terminal".
    var place: String {
        switch (app, tty) {
        case (let app?, let tty?): "\(app) (\(tty))"
        case (let app?, nil): app
        case (nil, let tty?): "another terminal (\(tty))"
        case (nil, nil): "another terminal"
        }
    }
}
