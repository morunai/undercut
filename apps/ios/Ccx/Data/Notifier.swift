import Foundation
import UIKit
import UserNotifications

/// Something the human wants to know: a permission request, Claude asking a question (`needs_input`), or a turn that ended.
struct Attention: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case permission(tool: String, summary: String)
        /// `text`: what Claude asks, when it is known.
        case question(text: String? = nil)
        /// `text`: the last line of the reply.
        case finished(text: String)
        /// Claude could not start, or stopped by itself. `text`: the API error or usage limit that ended its turn.
        case stopped(text: String? = nil)
    }

    var threadId: String
    var projectId: String
    var threadTitle: String
    var kind: Kind
    /// Who asks or stopped.
    var agent = CodingAgent.name(nil)
    /// A usage limit ended the turn: the agent that can go on.
    var handoffTo: String?

    /// One notification per thread: a newer one (a permission after "needs input") replaces it.
    var identifier: String { "ccx.thread.\(threadId)" }

    var title: String {
        switch kind {
        case .permission("ExitPlanMode", _): "\(threadTitle): approve the plan?"
        case .permission(let tool, _): "\(threadTitle): allow \(tool)?"
        case .question: "\(threadTitle) needs you"
        case .finished: "\(threadTitle) finished"
        case .stopped: "\(threadTitle) stopped"
        }
    }

    var body: String {
        switch kind {
        case .permission("ExitPlanMode", _): "\(agent) is waiting for your answer."
        case .permission(_, let summary): summary
        case .question(let text): text ?? "\(agent) is waiting for your answer."
        case .finished(let text): text
        case .stopped(let text): text ?? "\(agent) stopped by itself."
        }
    }

    /// Waits for an answer, in contrast to news.
    var isWaiting: Bool {
        switch kind {
        case .permission, .question: true
        case .finished, .stopped: false
        }
    }

    /// Not answered, not read since.
    func stands(in state: DaemonState) -> Bool {
        guard let t = state.thread(threadId) else { return false }
        return isWaiting ? t.status == .needsInput || state.pendingPermission(forThread: threadId) != nil : t.unread != nil
    }

    /// What `event` asks of the human, judged against the state before it is applied (so a request seen in the
    /// snapshot, or a thread already waiting, does not notify again).
    static func detect(_ event: DaemonEvent, in state: DaemonState) -> Attention? {
        func attention(_ t: CcxThread, _ kind: Kind) -> Attention {
            Attention(threadId: t.id, projectId: t.projectID, threadTitle: t.title, kind: kind, agent: t.agentName)
        }
        switch event {
        case .permission(let p):
            guard p.status == .pending, !state.permissions.contains(where: { $0.id == p.id }),
                  let t = state.thread(p.threadID) else { return nil }
            if let question = ClaudeQuestion.all(toolName: p.toolName, input: p.input).first {
                return attention(t, .question(text: question.text))
            }
            let summary = p.summary ?? ToolSummary.summary(toolName: p.toolName, input: p.input)
            return attention(t, .permission(tool: p.toolName, summary: summary))
        case .threadStatus(let id, let status):
            guard status == .needsInput, let t = state.thread(id), t.status != .needsInput,
                  state.pendingPermission(forThread: id) == nil else { return nil }
            return attention(t, .question())
        case .threadUpserted(let t):
            if let unread = t.unread, let before = state.thread(t.id), before.unread?.at != unread.at {
                // Its background agents still run: it goes on when they report.
                guard !state.agents.contains(where: { $0.threadID == t.id && $0.keepsThreadWorking }) else { return nil }
                let failed = (t.status == .failed || t.status == .exited) && unread.text == nil
                if unread.failed == true {
                    return attention(t, .stopped(text: ChatError.notice(unread.text, agent: t.agentName)))
                }
                return attention(t, failed ? .stopped() : .finished(text: unread.text ?? ""))
            }
            guard t.status == .needsInput, let before = state.thread(t.id), before.status != .needsInput,
                  state.pendingPermission(forThread: t.id) == nil else { return nil }
            return attention(t, .question())
        default:
            return nil
        }
    }
}

/// Local notifications for `Attention` while the app is in the background (there is no push: iOS suspends the app
/// soon after it leaves the screen, so these arrive only while it is open or was just backgrounded). Tapping one opens
/// the thread. In the foreground the app says it itself (`ThreadNotice`), so nothing is posted.
@MainActor
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    static let shared = Notifier()

    /// Opens a thread (set by the app: the router).
    var openThread: ((_ threadId: String, _ projectId: String) -> Void)?
    /// Opens it with the sheet that asks about giving it to `agent`.
    var openHandoff: ((_ threadId: String, _ projectId: String, _ agent: String) -> Void)?
    /// One category per agent: the button names it.
    private nonisolated static let handoffAction = "ccx.handoff"
    private static func limitCategory(_ agent: String) -> String { "ccx.limit.\(agent)" }
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    private var isActive = true

    func install() {
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().setNotificationCategories(Set([CodingAgent.claude, CodingAgent.codex].map { agent in
            UNNotificationCategory(identifier: Self.limitCategory(agent), actions: [
                UNNotificationAction(identifier: Self.handoffAction, title: "Continue in \(CodingAgent.name(agent))…", options: [.foreground]),
            ], intentIdentifiers: [], options: [])
        }))
    }

    /// Asks once (after pairing). Never from a UI test (`-ccxNoNotificationPrompt YES`).
    func requestAuthorization() async {
        if UserDefaults.standard.bool(forKey: "ccxNoNotificationPrompt") { return }
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
    }

    func isDenied() async -> Bool {
        await UNUserNotificationCenter.current().notificationSettings().authorizationStatus == .denied
    }

    func post(_ attention: Attention) {
        guard !isActive else { return }
        let content = UNMutableNotificationContent()
        content.title = attention.title
        content.body = attention.body
        content.sound = .default
        content.threadIdentifier = attention.threadId
        content.userInfo = ["threadId": attention.threadId, "projectId": attention.projectId]
        if let agent = attention.handoffTo {
            content.categoryIdentifier = Self.limitCategory(agent)
            content.userInfo["handoffTo"] = agent
        }
        content.interruptionLevel = attention.isWaiting ? .timeSensitive : .active
        let request = UNNotificationRequest(identifier: attention.identifier, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }

    /// Scene phase changes: in the background ask iOS for the usual extra half minute so the event stream stays up
    /// and a request that arrives right after locking the phone still notifies.
    func sceneBecame(active: Bool) {
        isActive = active
        if active {
            endBackgroundTask()
            UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        } else if backgroundTask == .invalid {
            backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "ccx events") { [weak self] in
                MainActor.assumeIsolated { self?.endBackgroundTask() }
            }
        }
    }

    private func endBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        guard let thread = info["threadId"] as? String, let project = info["projectId"] as? String else { return }
        let agent = response.actionIdentifier == Self.handoffAction ? info["handoffTo"] as? String : nil
        await MainActor.run {
            if let agent { openHandoff?(thread, project, agent) } else { openThread?(thread, project) }
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                            willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        []
    }
}
