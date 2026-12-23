import Foundation

// Types of the QA round (docs/api-changes-2026-12.md "QA round"): pairing, delete previews, history, size control,
// prerequisites, recovery. The generated structs are immutable value types, so the conformances are sound.
extension PairingOffer: @unchecked Sendable {}
extension PairingClaim: @unchecked Sendable {}
extension Device: @unchecked Sendable {}
extension PairingDecisionResponse: @unchecked Sendable {}
extension ThreadDeletePreview: @unchecked Sendable {}
extension ProjectDeletePreview: @unchecked Sendable {}
extension DeleteThreadResponse: @unchecked Sendable {}
extension DeleteProjectResponse: @unchecked Sendable {}
extension HistorySearchResponse: @unchecked Sendable {}
extension HistoryMatch: @unchecked Sendable {}
extension ScrollPosition: @unchecked Sendable {}
extension SizeControlResponse: @unchecked Sendable {}
extension PrerequisitesResponse: @unchecked Sendable {}
extension Prerequisites: @unchecked Sendable {}
extension Prerequisite: @unchecked Sendable {}
extension Readiness: @unchecked Sendable {}
extension OutsideSessionsSettings: @unchecked Sendable {}
extension ClaudeLaunchSettings: @unchecked Sendable {}
extension ListBranchesResponse: @unchecked Sendable {}
extension BranchInfo: @unchecked Sendable {}
extension MoveWorktreeResponse: @unchecked Sendable {}
extension ProjectWorktree: @unchecked Sendable {}
extension DeleteLanePlan: @unchecked Sendable {}

/// Delete Thread checkboxes (`DeleteThreadRequest` keys, sent as query parameters on the preview and the delete).
struct DeleteRequestChoices: Equatable, Sendable {
    var removeWorktree: Bool?
    var deleteBranch: Bool?
    var discardChanges: Bool?
    /// With `deleteBranch` on a branch that is not merged: the tip the preview showed (`DeleteBranchPlan.commit`).
    /// The daemon deletes it only while it still points there (409 `branch_unmerged` otherwise).
    var branchTip: String?
    /// Workspace lanes to remove / whose branches to delete too (lane ids).
    var removeLanes: [String] = []
    var deleteLaneBranches: [String] = []
    /// Legacy `?force=true` (all three).
    var force = false

    static let defaults = DeleteRequestChoices()
    static let forced = DeleteRequestChoices(force: true)

    var items: [URLQueryItem] {
        if force { return [URLQueryItem(name: "force", value: "true")] }
        var q: [URLQueryItem] = []
        if let removeWorktree { q.append(URLQueryItem(name: "removeWorktree", value: String(removeWorktree))) }
        if let deleteBranch { q.append(URLQueryItem(name: "deleteBranch", value: String(deleteBranch))) }
        if let discardChanges { q.append(URLQueryItem(name: "discardChanges", value: String(discardChanges))) }
        if let branchTip { q.append(URLQueryItem(name: "branchTip", value: branchTip)) }
        return q
    }

    /// `DeleteThreadRequest` body (lanes only travel in the body).
    var body: [String: AnyEncodable]? {
        guard !force else { return nil }
        var b: [String: AnyEncodable] = [:]
        if let removeWorktree { b["removeWorktree"] = AnyEncodable(removeWorktree) }
        if let deleteBranch { b["deleteBranch"] = AnyEncodable(deleteBranch) }
        if let discardChanges { b["discardChanges"] = AnyEncodable(discardChanges) }
        if let branchTip { b["branchTip"] = AnyEncodable(branchTip) }
        if !removeLanes.isEmpty { b["removeLanes"] = AnyEncodable(removeLanes) }
        if !deleteLaneBranches.isEmpty { b["deleteLaneBranches"] = AnyEncodable(deleteLaneBranches) }
        return b.isEmpty ? nil : b
    }
}

/// The branch a new worktree thread starts on.
enum BranchPick: Equatable, Sendable {
    /// An existing local or remote branch (`useExistingBranch: true`; a remote one becomes a local tracking branch).
    case existing(String)
    /// A new branch `name` from `base`; `fetch`: fetch the remote first.
    case new(name: String, base: String?, fetch: Bool)

    var request: (branch: String, baseRef: String?, fetch: Bool?, useExisting: Bool?) {
        switch self {
        case .existing(let b): (b, nil, nil, true)
        case .new(let n, let base, let fetch): (n, base, fetch ? true : nil, nil)
        }
    }
}

/// What the event stream delivers to the Mac app: the shared reducer's events plus the QA-round events the shared
/// `DaemonEvent` does not model (pairing, devices, recovery).
enum MacEvent: Sendable {
    case daemon(DaemonEvent)
    case pairingRequested(PairingClaim)
    case pairingResolved(PairingClaim, device: Device?)
    case deviceRevoked(String)
    case recovery(RecoveryInfo)
    /// The full list of a repo project's linked worktrees (`project.worktrees`).
    case projectWorktrees(projectId: String, [ProjectWorktree])
    /// `group.created` / `group.updated` (§10).
    case groupUpserted(GroupInfo)
    /// `group.deleted`: its threads already arrived ungrouped.
    case groupRemoved(groupId: String, projectId: String)
}

extension WireCompat {
    /// One wire event → a Mac event (shared reducer events first, then pairing / device / recovery), or nil. Nearly every
    /// event holds nothing unknown and is parsed once; the rest go through JSON objects (`decodeMacEventNormalized`).
    static func decodeMacEvent(_ data: Data) -> MacEvent? {
        guard let wire = try? JSONDecoder().decode(Event.self, from: data) else { return decodeMacEventNormalized(data) }
        switch wire.type {
        case .pairingRequested, .pairingResolved, .deviceRevoked, .recovery, .projectWorktrees, .groupCreated, .groupUpdated, .groupDeleted:
            return decodeMacEventNormalized(data)
        default:
            return DaemonEvent(event: wire).map { .daemon($0) }
        }
    }

    static func decodeMacEventNormalized(_ data: Data) -> MacEvent? {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let type = root["type"] as? String,
              let payload = root["payload"] as? [String: Any] else { return nil }
        let macOnly = [EventType.pairingRequested, .pairingResolved, .deviceRevoked, .recovery].map(\.rawValue)
            + ["project.worktrees", "group.created", "group.updated", "group.deleted"]
        if !macOnly.contains(type) { return decodeEventNormalized(data).map { .daemon($0) } }
        func decode<T: Decodable>(_ key: String, as: T.Type) -> T? {
            guard let v = payload[key], let d = try? JSONSerialization.data(withJSONObject: v) else { return nil }
            return try? JSONDecoder().decode(T.self, from: d)
        }
        switch type {
        case EventType.pairingRequested.rawValue:
            return decode("claim", as: PairingClaim.self).map { .pairingRequested($0) }
        case EventType.pairingResolved.rawValue:
            return decode("claim", as: PairingClaim.self).map { .pairingResolved($0, device: decode("device", as: Device.self)) }
        case EventType.deviceRevoked.rawValue:
            return (payload["deviceId"] as? String).map { .deviceRevoked($0) }
        case EventType.recovery.rawValue:
            return decode("recovery", as: RecoveryInfo.self).map { .recovery($0) }
        case "group.created", "group.updated":
            return decode("group", as: GroupInfo.self).map { .groupUpserted($0) }
        case "group.deleted":
            guard let gid = payload["groupId"] as? String else { return nil }
            return .groupRemoved(groupId: gid, projectId: payload["projectId"] as? String ?? "")
        case "project.worktrees":
            guard let pid = payload["projectId"] as? String else { return nil }
            return .projectWorktrees(projectId: pid, decode("worktrees", as: [ProjectWorktree].self) ?? [])
        default:
            return nil
        }
    }
}

/// `GET /v1/threads/:id/history` options.
struct HistoryQuery: Equatable, Sendable {
    var text: String
    var regex = false
    var caseSensitive = false
    var limit = 200
    var context = 2

    var items: [URLQueryItem] {
        var q = [URLQueryItem(name: "q", value: text),
                 URLQueryItem(name: "limit", value: String(limit)),
                 URLQueryItem(name: "context", value: String(context))]
        if regex { q.append(URLQueryItem(name: "regex", value: "true")) }
        if caseSensitive { q.append(URLQueryItem(name: "case", value: "true")) }
        return q
    }
}

/// `POST /v1/threads/:id/scroll` body: a row, or a named place.
enum ScrollTarget: Equatable, Sendable {
    case line(Int)
    case live, top, pageUp, pageDown

    var body: [String: AnyEncodable] {
        switch self {
        case .line(let n): ["line": AnyEncodable(n)]
        case .live: ["to": AnyEncodable("live")]
        case .top: ["to": AnyEncodable("top")]
        case .pageUp: ["to": AnyEncodable("pageUp")]
        case .pageDown: ["to": AnyEncodable("pageDown")]
        }
    }
}

struct AnyEncodable: Encodable, Sendable {
    private let encodeValue: @Sendable (any Encoder) throws -> Void
    init<T: Encodable & Sendable>(_ value: T) { encodeValue = { try value.encode(to: $0) } }
    func encode(to encoder: any Encoder) throws { try encodeValue(encoder) }
}

extension ScrollPosition {
    /// 0 = oldest row, 1 = live bottom.
    var fraction: Double {
        let total = Double(historySize + paneHeight)
        guard total > 0 else { return 1 }
        return min(1, max(0, Double(topLine + paneHeight) / total))
    }
}

extension Prerequisites {
    var all: [Prerequisite] { [tmux, claude, git] }
}

/// What the daemon knows about Claude Code's sign-in (`claude.signedIn`: true / false / "unknown").
enum SignInState: Equatable, Sendable {
    case signedIn, signedOut
    /// A settings file could not be read, or an older daemon did not say: never a Sign In banner.
    case unverified
}

extension Prerequisite {
    var signInState: SignInState {
        if signInVerified == true { return .signedIn }
        switch signedIn {
        case .bool(true)?: return .signedIn
        case .bool(false)?: return .signedOut
        case .enumeration?, nil: return .unverified
        }
    }

    /// Usable as the daemon runs it: installed, new enough, and (claude) not known to be signed out. "Unknown" is
    /// usable: only a confirmed sign-out blocks.
    var usable: Bool { ok && signInState != .signedOut }

    /// claude is installed and runs, but the daemon could not tell whether it is signed in (QA P1: an API key in
    /// Claude's settings looked like "not signed in" over every terminal).
    var signInUnverified: Bool { name == .claude && ok && signInState == .unverified && signedIn != nil }

    var displayName: String {
        switch name {
        case .tmux: "tmux"
        case .claude: "Claude Code"
        case .git: "git"
        }
    }
}
