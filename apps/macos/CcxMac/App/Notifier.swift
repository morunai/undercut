import AppKit
import UserNotifications

/// macOS notifications while ccx's window is not key: a permission request (with Allow / Deny when the daemon can
/// resolve it), a thread waiting for input, a finished turn, a phone asking to pair. Clicking one brings the window
/// forward on that thread.
@MainActor
final class Notifier {
    enum Kind: String { case permission, needsInput, finished, pairing }

    static let permissionCategory = "ccx.permission"
    static let allowAction = "ccx.allow"
    static let denyAction = "ccx.deny"

    /// What the notification asks the app to do when clicked / answered.
    var openThread: (String) -> Void = { _ in }
    var openPairing: () -> Void = {}
    var decide: (_ permissionId: String, _ threadId: String, _ digest: String, _ allow: Bool) async -> Void = { _, _, _, _ in }
    /// Whether the user is looking at ccx right now (no notification then).
    var isWindowKey: () -> Bool = { NSApp.isActive && NSApp.keyWindow != nil }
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

    private var notifiedPermissions: Set<String> = []
    private var center: UNUserNotificationCenter? {
        #if DEBUG
        if DebugLaunch.background { return nil }
        #endif
        return AppModel.isUnitTestHost ? nil : UNUserNotificationCenter.current()
    }
    /// Notifications that would have been posted (tests, and a record for the debug automation).
    private(set) var posted: [(kind: Kind, title: String, body: String)] = []

    func install() {
        Self.byScope[scope] = Weak(self)
        guard let center else { return }
        center.delegate = Self.router
        let allow = UNNotificationAction(identifier: Self.allowAction, title: "Allow", options: [])
        let deny = UNNotificationAction(identifier: Self.denyAction, title: "Deny", options: [.destructive])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: Self.permissionCategory, actions: [allow, deny], intentIdentifiers: [], options: []),
        ])
        center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    /// React to one store event (`statusBefore`: the thread's status before it was applied).
    func handle(_ event: MacEvent, statusBefore: ThreadStatus?, store: MacStore) {
        switch event {
        case .daemon(.permission(let p)):
            if p.status == .pending {
                guard !notifiedPermissions.contains(p.id) else { return }
                notifiedPermissions.insert(p.id)
                let title = store.thread(p.threadID)?.title ?? "Claude"
                post(.permission, id: "perm-\(p.id)", title: "Claude wants to use \(p.toolName)",
                     body: [title, p.summary].compactMap { $0 }.joined(separator: " — "),
                     info: ["threadId": p.threadID, "permissionId": p.id, "digest": p.inputDigest],
                     category: Self.permissionCategory)
            } else {
                center?.removeDeliveredNotifications(withIdentifiers: ["perm-\(p.id)"])
            }
        case .daemon(.threadStatus(let id, let status)):
            statusChanged(id, from: statusBefore, to: status, store: store)
        case .daemon(.threadUpserted(let t)):
            statusChanged(t.id, from: statusBefore, to: t.status, store: store)
        case .pairingRequested(let claim):
            post(.pairing, id: "pair-\(claim.id)", title: "Allow “\(claim.deviceName)” to control \(Brand.name)?",
                 body: "A phone is asking to pair with this Mac. Open \(Brand.name) to allow or deny it.", info: ["pairing": claim.id])
        case .pairingResolved(let claim, _):
            center?.removeDeliveredNotifications(withIdentifiers: ["pair-\(claim.id)"])
        default:
            break
        }
    }

    private func statusChanged(_ id: String, from before: ThreadStatus?, to status: ThreadStatus, store: MacStore) {
        guard let before, before != status, let t = store.thread(id) else { return }
        if status == .needsInput {
            // A pending permission already notified with its own (actionable) notification.
            guard store.state.pendingPermission(forThread: id) == nil else { return }
            post(.needsInput, id: "input-\(id)", title: "\(t.title) needs your input",
                 body: "Claude is waiting for an answer.", info: ["threadId": id])
        } else if before == .working, status == .idle || status == .done {
            let done = store.state.activities[id].flatMap { $0.state == .done ? $0.text : nil }
            post(.finished, id: "done-\(id)", title: "\(t.title) is done", body: done ?? "Claude finished its turn.",
                 info: ["threadId": id])
        }
    }

    private func post(_ kind: Kind, id: String, title: String, body: String, info: [String: String], category: String? = nil) {
        guard !isWindowKey() else { return }
        let title = titlePrefix.map { "\($0): \(title)" } ?? title
        posted.append((kind, title, body))
        guard let center else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.userInfo = info.merging(["scope": scope]) { a, _ in a }
        content.sound = kind == .finished ? nil : .default
        if let category { content.categoryIdentifier = category }
        content.threadIdentifier = info["threadId"] ?? kind.rawValue
        center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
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
            if pairing != nil { openPairing() } else if let threadId { openThread(threadId) }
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
