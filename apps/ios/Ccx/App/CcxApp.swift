import SwiftUI
import UserNotifications

@main
struct CcxApp: App {
    @State private var store: AppStore
    @State private var router: Router
    private let notificationDelegate: PermissionNotificationDelegate

    init() {
        let options = LaunchOptions.fromProcess()
        let store = AppStore(client: options.makeClient())
        _store = State(initialValue: store)
        _router = State(initialValue: Router(options: options))

        notificationDelegate = PermissionNotificationDelegate(store: store)
        UNUserNotificationCenter.current().delegate = notificationDelegate
        PermissionNotifications.register()
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(store)
                .environment(router)
                .preferredColorScheme(.dark)
                .tint(Color.ccxAccentDefault)
                .task { await store.run() }
        }
    }
}
