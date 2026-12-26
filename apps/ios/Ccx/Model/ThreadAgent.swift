import Foundation

/// The coding agent of a thread (`Thread.agent`), as both apps name and draw it. Everything else asks what its threads can
/// do (`AgentFeature`), never which agent it is.
enum CodingAgent {
    static let claude = "claude"
    static let codex = "codex"

    /// An agent this app does not know goes by its id.
    static func name(_ id: String?) -> String {
        switch id ?? claude {
        case claude: "Claude"
        case codex: "Codex"
        case let other: other
        }
    }

    /// The program: "Claude Code's history".
    static func product(_ id: String?) -> String { id ?? claude == claude ? "Claude Code" : name(id) }

    /// A plain symbol, not the maker's logo.
    static func symbol(_ id: String?) -> String { id ?? claude == claude ? "sparkle" : "chevron.left.forwardslash.chevron.right" }

    /// Opens a session in any terminal; nil for an agent this app does not know.
    static func resumeCommand(_ id: String?, session: String) -> String? { resumeCommand(id).map { "\($0) \(session)" } }

    static func resumeCommand(_ id: String?) -> String? {
        switch id ?? claude {
        case claude: "claude --resume"
        case codex: "codex resume"
        default: nil
        }
    }
}

/// What an agent's threads can do (`AgentInfo.features`).
enum AgentFeature: String, Sendable {
    case chat, prompt, interrupt, approvals, questions, plan, fork, handoff, model, titleSync, viewAgent, agents, takeover,
         outsideSessions, trustButton, skipPermissions
}

extension CcxThread {
    var agentId: String { agent ?? CodingAgent.claude }
    var agentName: String { CodingAgent.name(agent) }
    /// Its agent when that is not Claude: a thread of Claude carries no mark.
    var otherAgent: String? { agentId == CodingAgent.claude ? nil : agentId }

    /// A handoff that is on its way: the new agent has not taken the text yet.
    var isHandingOver: Bool { handoff?.state == "starting" && handoff?.to == agentId }
    /// It ended before that. Any state this app does not know counts as done.
    var failedHandoff: ThreadHandoff? { handoff.flatMap { $0.state == "failed" ? $0 : nil } }
    /// The new agent has the thread and not the text, now or for good: back is the only way it can go on by a button.
    var unfinishedHandoff: ThreadHandoff? { handoff.flatMap { $0.to == agentId && ["starting", "failed"].contains($0.state) ? $0 : nil } }
    /// Why nothing can be sent to an agent that has not got the text.
    var handoffBlock: String? {
        unfinishedHandoff.map {
            $0.state == "starting" ? "\(agentName) is taking over. You can send this in a moment."
                : "\(agentName) didn't get the work. Try the handoff again or go back to \(CodingAgent.name($0.from)) first."
        }
    }
}

extension AgentInfo: Equatable, @unchecked Sendable {
    public static func == (a: AgentInfo, b: AgentInfo) -> Bool {
        a.id == b.id && a.name == b.name && a.ready == b.ready && a.version == b.version && a.reason == b.reason && a.features == b.features
    }
}

extension HandoffPreview: @unchecked Sendable {}
extension HandoffRequest: @unchecked Sendable {}
extension HandoffWarning: @unchecked Sendable {}

extension [AgentInfo] {
    /// Claude can do everything unless its Mac says otherwise (daemons that know only Claude list no agents); an agent the
    /// Mac does not list can do nothing.
    func supports(_ feature: AgentFeature, agent: String?) -> Bool {
        guard let info = first(where: { $0.id == agent ?? CodingAgent.claude }) else { return agent ?? CodingAgent.claude == CodingAgent.claude }
        return info.features.contains(feature.rawValue)
    }

    /// The agents besides Claude that are on this Mac, ready or not: one that was never installed is not offered.
    var others: [AgentInfo] { filter { $0.id != CodingAgent.claude && ($0.ready || $0.version != nil) } }
}

/// A handoff as the chat shows it: the first message of the agent that took over is the text it was given.
struct ChatHandoff: Equatable, Sendable {
    /// Whose work it was: "Claude", "Codex".
    let from: String
    /// What was sent, without the line that marks it.
    let text: String

    init?(_ m: TranscriptMessage) {
        guard m.kind == .user, m.agentID == nil, let said = m.text, said.hasPrefix(Self.marker), let end = said.firstIndex(of: "]") else { return nil }
        let name = said[said.index(said.startIndex, offsetBy: Self.marker.count)..<end]
        guard !name.isEmpty, name.count <= 40, !name.contains(where: \.isNewline) else { return nil }
        from = name == CodingAgent.product(nil) ? CodingAgent.name(nil) : String(name)
        text = said[said.index(after: end)...].trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static let marker = "[Undercut handoff from "
}
