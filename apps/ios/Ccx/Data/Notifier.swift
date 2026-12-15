import Foundation
import UIKit
import UserNotifications

/// Something that needs the human: a permission request, or Claude asking a question (`needs_input`).
struct Attention: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case permission(tool: String, summary: String)
        case question
    }

    var threadId: String
    var projectId: String
    var threadTitle: String
    var kind: Kind

    /// One notification per thread: a newer one (a permission after "needs input") replaces it.
    var identifier: String { "ccx.thread.\(threadId)" }

    var title: String {
        switch kind {
        case .permission(let tool, _): "\(threadTitle): allow \(tool)?"
        case .question: "\(threadTitle) needs you"
        }
    }

    var body: String {
        switch kind {
        case .permission(_, let summary): summary
        case .question: "Claude is waiting for your answer."
        }
    }

    /// What `event` asks of the human, judged against the state before it is applied (so a request seen in the
    /// snapshot, or a thread already waiting, does not notify again).
    static func detect(_ event: DaemonEvent, in state: DaemonState) -> Attention? {
        switch event {
        case .permission(let p):
            guard p.status == .pending, !state.permissions.contains(where: { $0.id == p.id }),
                  let t = state.thread(p.threadID) else { return nil }
            let summary = p.summary ?? ToolSummary.summary(toolName: p.toolName, input: p.input)
            return Attention(threadId: t.id, projectId: t.projectID, threadTitle: t.title,
                             kind: .permission(tool: p.toolName, summary: summary))
        case .threadStatus(let id, let status):
            guard status == .needsInput, let t = state.thread(id), t.status != .needsInput,
                  state.pendingPermission(forThread: id) == nil else { return nil }
            return Attention(threadId: t.id, projectId: t.projectID, threadTitle: t.title, kind: .question)
        case .threadUpserted(let t):
            guard t.status == .needsInput, let before = state.thread(t.id), before.status != .needsInput,
                  state.pendingPermission(forThread: t.id) == nil else { return nil }
            return Attention(threadId: t.id, projectId: t.projectID, threadTitle: t.title, kind: .question)
        default:
            return nil
        }
    }
}

/// Local notifications for `Attention` while the app is in the background (there is no push: iOS suspends the app
/// soon after it leaves the screen, so these arrive only while it is open or was just backgrounded). Tapping one opens
/// the thread. In the foreground the in-app cards are enough, so nothing is posted.
@MainActor
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    static let shared = Notifier()

    /// Opens a thread (set by the app: the router).
    var openThread: ((_ threadId: String, _ projectId: String) -> Void)?
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    private var isActive = true

    func install() {
        UNUserNotificationCenter.current().delegate = self
    }

    /// Asks once (after pairing). Never from a UI test (`-ccxNoNotificationPrompt YES`).
    func requestAuthorization() async {
        if UserDefaults.standard.bool(forKey: "ccxNoNotificationPrompt") { return }
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
    }

    func post(_ attention: Attention) {
        guard !isActive else { return }
        let content = UNMutableNotificationContent()
        content.title = attention.title
        content.body = attention.body
        content.sound = .default
        content.threadIdentifier = attention.threadId
        content.userInfo = ["threadId": attention.threadId, "projectId": attention.projectId]
        content.interruptionLevel = .timeSensitive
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
        await MainActor.run { openThread?(thread, project) }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                            willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        []
    }
}
