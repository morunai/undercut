import Foundation
import UserNotifications

/// Push-notification plumbing for permission prompts (SPEC §6, M6).
///
/// The category with Allow / Deny actions is registered at launch so the
/// daemon's APNs payloads (`"category": "CCX_PERMISSION"`,
/// `"permissionId": "<id>"` in the custom payload) light up the actions.
/// APNs registration, device-token upload and authorization prompting are M6.
enum PermissionNotifications {
    static let categoryId = "CCX_PERMISSION"
    static let allowActionId = "CCX_PERMISSION_ALLOW"
    static let denyActionId = "CCX_PERMISSION_DENY"
    static let permissionIdKey = "permissionId"

    static var category: UNNotificationCategory {
        let allow = UNNotificationAction(
            identifier: allowActionId, title: "Allow",
            options: [.authenticationRequired], icon: UNNotificationActionIcon(systemImageName: "checkmark"))
        let deny = UNNotificationAction(
            identifier: denyActionId, title: "Deny",
            options: [.destructive, .authenticationRequired], icon: UNNotificationActionIcon(systemImageName: "xmark"))
        return UNNotificationCategory(
            identifier: categoryId, actions: [allow, deny], intentIdentifiers: [],
            hiddenPreviewsBodyPlaceholder: "Claude Code needs permission", options: [.customDismissAction])
    }

    static func register(center: UNUserNotificationCenter = .current()) {
        center.setNotificationCategories([category])
    }

    static func decision(forAction actionId: String) -> PermissionDecision? {
        switch actionId {
        case allowActionId: .allow
        case denyActionId: .deny
        default: nil
        }
    }
}

/// Routes notification actions to the daemon. TODO(M6): APNs token registration.
@MainActor
final class PermissionNotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
    private weak var store: AppStore?

    init(store: AppStore) {
        self.store = store
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
    ) async {
        let actionId = response.actionIdentifier
        let permissionId = response.notification.request.content.userInfo[PermissionNotifications.permissionIdKey] as? String
        guard let permissionId, let decision = PermissionNotifications.decision(forAction: actionId) else { return }
        await resolve(permissionId, decision)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        // The in-app card already shows pending permissions; keep the banner quiet.
        [.list]
    }

    private func resolve(_ id: String, _ decision: PermissionDecision) async {
        await store?.resolve(id, decision)
    }
}
