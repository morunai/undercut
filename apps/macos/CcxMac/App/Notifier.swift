import AppKit
import UserNotifications

/// macOS notifications for what the user can't see: a permission request (with Allow / Deny when the daemon can
/// resolve it) and a thread waiting for input unless that thread is on screen with somebody at the Mac; a finished turn and a phone asking to
/// pair while the window is not key (in it, the unread dot and the sheet say so). One goes away once it is dealt with.
/// Clicking one brings the window forward on that thread.
@MainActor
final class Notifier {
    enum Kind: String { case permission, needsInput, finished, pairing }

    static let permissionCategory = "ccx.permission"
    static let allowAction = "ccx.allow"
    static let denyAction = "ccx.deny"
    /// A usage limit ended the turn, and another agent can go on. One category per agent: the button names it.
    static let handoffAction = "ccx.handoff"
    static func limitCategory(_ agent: String) -> String { "ccx.limit.\(agent)" }

    /// What the notification asks the app to do when clicked / answered.
    var openThread: (String) -> Void = { _ in }
    var openPairing: () -> Void = {}
    /// The agent that could go on with a thread's work, and the sheet that asks about it.
    var handoffTarget: (String) -> String? = { _ in nil }
    var openHandoff: (_ threadId: String, _ agent: String) -> Void = { _, _ in }
    var decide: (_ permissionId: String, _ threadId: String, _ digest: String, _ allow: Bool) async -> Void = { _, _, _, _ in }
    /// Whether the user is looking at ccx right now (no notification then).
    var isWindowKey: () -> Bool = { NSApp.isActive && NSApp.keyWindow != nil }
    /// Nobody has touched this Mac for some minutes: a window in front is not being looked at.
    var isUserAway: () -> Bool = { false }
    /// Whether the thread's pane is showing in that window.
    var isOnScreen: (String) -> Bool = { _ in false }
    /// The daemon says itself when a turn finished (`Thread.unread`; not for a turn the user stopped).
    var tellsFinished: () -> Bool = { false }
    /// Which window's model posts (this Mac's, or another Mac's): a click goes back to that window.
    var scope = "local"
    /// Another Mac's name, put before the title ("Studio: Claude wants to use Bash").
    var titlePrefix: String?
    /// Bring this notifier's window forward (a clicked notification).
    var showWindow: () -> Void = {
        NSApp.windows.first { $0.identifier?.rawValue == "main" || $0.title == Brand.name }?.makeKeyAndOrderFront(nil)
    }

    /// Every window's notifier by scope: the system has one delegate, which hands each answer to the right one.
    private final class Weak { weak var notifier: Notifier?; init(_ n: Notifier) { notifier = n } }
    private static var byScope: [String: Weak] = [:]
    private static let router = Router()

    /// Permission id → its thread, for each request that was told.
    private var notifiedPermissions: [String: String] = [:]
    /// Thread id → the finish (`unread.at`) that was already told.
    private var finishes: [String: Int] = [:]
    private var center: UNUserNotificationCenter? {
        #if DEBUG
        if DebugLaunch.background { return nil }
        #endif
        return AppModel.isUnitTestHost ? nil : UNUserNotificationCenter.current()
    }
    /// Notifications that would have been posted, kept only where none is (tests, the debug automation).
    private(set) var posted: [(kind: Kind, title: String, body: String, category: String?)] = []
    private(set) var withdrawn: [String] = []

    func install() {
        Self.byScope[scope] = Weak(self)
        guard let center else { return }
        center.delegate = Self.router
        let allow = UNNotificationAction(identifier: Self.allowAction, title: "Allow Once", options: [])
        let deny = UNNotificationAction(identifier: Self.denyAction, title: "Deny", options: [.destructive])
        func limit(_ agent: String) -> UNNotificationCategory {
            UNNotificationCategory(identifier: Self.limitCategory(agent), actions: [
                UNNotificationAction(identifier: Self.handoffAction, title: "Continue in \(CodingAgent.name(agent))…", options: [.foreground]),
            ], intentIdentifiers: [], options: [])
        }
        center.setNotificationCategories([
            UNNotificationCategory(identifier: Self.permissionCategory, actions: [allow, deny], intentIdentifiers: [], options: []),
            limit(CodingAgent.claude), limit(CodingAgent.codex),
        ])
        center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    /// React to one store event (`statusBefore`: the thread's status before it was applied).
    func handle(_ event: MacEvent, statusBefore: ThreadStatus?, store: MacStore) {
        switch event {
        case .daemon(.permission(let p)):
            if p.status == .pending {
                guard notifiedPermissions[p.id] == nil else { return }
                notifiedPermissions[p.id] = p.threadID
                let agent = store.thread(p.threadID)?.agentName ?? CodingAgent.name(nil)
                let thread = store.thread(p.threadID)?.title ?? agent
                // A question is answered in the terminal and a plan is read first: those only open the thread. So does
                // a request the one line does not say whole: its banner offers Review.
                let (title, said, category): (String, String?, String?) = switch PermissionAsk(p) {
                case .question(let questions): ("\(agent) has a question", questions.first?.text, nil)
                case .plan: ("\(agent) proposes a plan", nil, nil)
                case .tool(let name):
                    ("\(agent) wants to use \(name)", p.summary, PermissionDetail(p).omitted ? nil : Self.permissionCategory)
                }
                post(.permission, id: "perm-\(p.id)", title: title, body: [thread, said].compactMap { $0 }.joined(separator: " — "),
                     info: ["threadId": p.threadID, "permissionId": p.id, "digest": p.inputDigest], category: category)
            } else {
                notifiedPermissions[p.id] = nil
                withdraw("perm-\(p.id)")
                if p.status == .expired { stillWaits(p.threadID, store: store) }
            }
        case .daemon(.threadStatus(let id, let status)):
            statusChanged(id, from: statusBefore, to: status, store: store)
            // A finish noted while the status still said working.
            if let t = store.thread(id) { noteFinish(t, store: store) }
        case .daemon(.threadUpserted(let t)):
            statusChanged(t.id, from: statusBefore, to: t.status, store: store)
            noteFinish(t, store: store)
        case .daemon(.threadRemoved(let id)):
            // Its notifications could only fail now: nothing is left to answer or to open.
            for (permission, thread) in notifiedPermissions where thread == id {
                notifiedPermissions[permission] = nil
                withdraw("perm-\(permission)")
            }
            finishes[id] = nil
            withdraw("input-\(id)")
            withdraw("done-\(id)")
        case .pairingRequested(let claim):
            post(.pairing, id: "pair-\(claim.id)", title: "Allow “\(claim.deviceName)” to control \(Brand.name)?",
                 body: "A phone is asking to pair with this Mac. Open \(Brand.name) to allow or deny it.", info: ["pairing": claim.id])
        case .pairingResolved(let claim, _):
            withdraw("pair-\(claim.id)")
        default:
            break
        }
    }

    /// A whole new state (reconnected, the Mac slept): what happened meanwhile. `before` nil: the app just started, and
    /// what it finds is not news.
    func reloaded(from before: DaemonState?, store: MacStore) {
        let now = store.state.current
        let pending = now.permissions.filter { $0.status == .pending }
        for id in Set(notifiedPermissions.keys).subtracting(pending.map(\.id)) {
            withdraw("perm-\(id)")
            if let p = now.permissions.first(where: { $0.id == id }), p.status == .expired { stillWaits(p.threadID, store: store) }
            notifiedPermissions[id] = nil
        }
        guard let before else {
            for p in pending { notifiedPermissions[p.id] = p.threadID }
            for t in now.threads { finishes[t.id] = t.unread?.at }
            return
        }
        for p in pending { handle(.daemon(.permission(p)), statusBefore: nil, store: store) }
        for t in now.threads { handle(.daemon(.threadUpserted(t)), statusBefore: before.thread(t.id)?.status, store: store) }
    }

    /// A request ran out while Claude still asks in its terminal: said plainly, and without a sound (it was told once).
    private func stillWaits(_ id: String, store: MacStore) {
        guard let t = store.thread(id), t.status == .needsInput, store.state.pendingPermission(forThread: id) == nil else { return }
        post(.needsInput, id: "input-\(id)", title: "\(t.title) needs your input", body: "\(t.agentName) is waiting for an answer in its terminal.",
             info: ["threadId": id], quiet: true)
    }

    /// Its turn is not the end: it works, or it goes on when its background agents report.
    private func goesOn(_ t: CcxThread, store: MacStore) -> Bool {
        t.status == .working || t.status == .idle && store.state.agents.contains { $0.threadID == t.id && $0.keepsThreadWorking }
    }

    /// The daemon's own word that a turn finished: told once, taken back when it was read or Claude works again.
    private func noteFinish(_ t: CcxThread, store: MacStore) {
        guard let unread = t.unread else {
            if finishes.removeValue(forKey: t.id) != nil { withdraw("done-\(t.id)") }
            return
        }
        // Not recorded: told once that is over.
        guard !goesOn(t, store: store) else { return }
        guard finishes.updateValue(unread.at, forKey: t.id) != unread.at else { return }
        if unread.failed == true {
            // An API error or a usage limit ended the turn: not done.
            let target = ChatError.isUsageLimit(unread.text ?? "") ? handoffTarget(t.id) : nil
            post(.finished, id: "done-\(t.id)", title: "\(t.title) stopped", body: ChatError.notice(unread.text, agent: t.agentName),
                 info: ["threadId": t.id, "handoffTo": target].compactMapValues(\.self), category: target.map(Self.limitCategory))
            return
        }
        let failed = unread.text == nil && (t.status == .failed || t.status == .exited)
        post(.finished, id: "done-\(t.id)", title: failed ? "\(t.title) stopped" : "\(t.title) is done",
             body: failed ? "\(t.agentName) ended with an error." : unread.text ?? "\(t.agentName) finished its turn.", info: ["threadId": t.id])
    }

    private func statusChanged(_ id: String, from before: ThreadStatus?, to status: ThreadStatus, store: MacStore) {
        guard let before, before != status, let t = store.thread(id) else { return }
        if before == .needsInput { withdraw("input-\(id)") }
        if status == .working { withdraw("done-\(id)") }
        if status == .needsInput {
            // A pending permission already notified with its own (actionable) notification.
            guard store.state.pendingPermission(forThread: id) == nil else { return }
            post(.needsInput, id: "input-\(id)", title: "\(t.title) needs your input",
                 body: "\(t.agentName) is waiting for an answer.", info: ["threadId": id])
        } else if before == .working, status == .idle || status == .done, t.isUnmanaged || !tellsFinished(), !goesOn(t, store: store) {
            let done = store.state.activity(id).flatMap { $0.state == .done ? $0.text : nil }
            post(.finished, id: "done-\(id)", title: "\(t.title) is done", body: done ?? "\(t.agentName) finished its turn.",
                 info: ["threadId": id])
        }
    }

    private func post(_ kind: Kind, id: String, title: String, body: String, info: [String: String], category: String? = nil,
                      quiet: Bool = false) {
        if isWindowKey() {
            // What waits for an answer is told for the thread on screen too once nobody is at the Mac.
            guard kind == .permission || kind == .needsInput, let thread = info["threadId"], !isOnScreen(thread) || isUserAway()
            else { return }
        }
        let title = titlePrefix.map { "\($0): \(title)" } ?? title
        guard let center else { return posted.append((kind, title, body, category)) }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.userInfo = info.merging(["scope": scope]) { a, _ in a }
        content.sound = kind == .finished || quiet ? nil : .default
        if let category { content.categoryIdentifier = category }
        content.threadIdentifier = info["threadId"] ?? kind.rawValue
        center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }

    private func withdraw(_ id: String) {
        guard let center else { return withdrawn.append(id) }
        center.removeDeliveredNotifications(withIdentifiers: [id])
    }

    /// The window closed: its notifications go (an answer could no longer reach that Mac).
    func uninstall() {
        if Self.byScope[scope]?.notifier === self { Self.byScope[scope] = nil }
        guard let center else { return }
        let scope = scope
        center.getDeliveredNotifications { delivered in
            let ids = delivered.filter { $0.request.content.userInfo["scope"] as? String == scope }.map(\.request.identifier)
            center.removeDeliveredNotifications(withIdentifiers: ids)
        }
    }

    // MARK: Answers (through Router)

    fileprivate func respond(action: String, info: [AnyHashable: Any]) async {
        let threadId = info["threadId"] as? String
        let permissionId = info["permissionId"] as? String
        let digest = info["digest"] as? String
        let pairing = info["pairing"] as? String
        if let permissionId, let threadId, let digest, action == Self.allowAction || action == Self.denyAction {
            await decide(permissionId, threadId, digest, action == Self.allowAction)
        } else {
            NSApp.activate(ignoringOtherApps: true)
            showWindow()
            if pairing != nil {
                openPairing()
            } else if let threadId, action == Self.handoffAction, let agent = info["handoffTo"] as? String {
                openHandoff(threadId, agent)
            } else if let threadId {
                openThread(threadId)
            }
        }
    }

    /// The one `UNUserNotificationCenter` delegate: an answer goes to the notifier of the window that posted it.
    private final class Router: NSObject, UNUserNotificationCenterDelegate {
        nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                                withCompletionHandler completionHandler: @escaping () -> Void) {
            let info = response.notification.request.content.userInfo
            let action = response.actionIdentifier
            let scope = info["scope"] as? String ?? "local"
            nonisolated(unsafe) let sendable = info
            completionHandler()
            Task { @MainActor in
                // Another Mac's window was closed: its ids mean nothing to this Mac's daemon, so nothing is done.
                guard let notifier = Notifier.byScope[scope]?.notifier else {
                    NSApp.activate(ignoringOtherApps: true)
                    return
                }
                await notifier.respond(action: action, info: sendable)
            }
        }

        nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
            completionHandler([.banner, .sound])
        }
    }
}
