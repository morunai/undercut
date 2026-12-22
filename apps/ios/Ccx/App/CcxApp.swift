import SwiftUI

@main
struct CcxApp: App {
    @State private var model: AppModel
    @State private var router: Router
    @State private var wasInBackground = false
    private let network: NetworkWatcher
    @Environment(\.scenePhase) private var scenePhase

    init() {
        let options = LaunchOptions.fromProcess()
        StagedFile.sweep() // attachments a previous run was still sending
        if UserDefaults.standard.bool(forKey: "ccxHitchLog") { HitchMonitor.shared.start() }
        let router = Router(options: options)
        let model = AppModel(options: options)
        _model = State(initialValue: model)
        network = NetworkWatcher { model.store?.wake() }
        _router = State(initialValue: router)
        Notifier.shared.install()
        Notifier.shared.openThread = { threadId, projectId in router.openThread(threadId, projectId: projectId) }
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .environment(router)
                .preferredColorScheme(.dark)
                .tint(Color.ccxAccentDefault)
        }
        .onChange(of: scenePhase) { _, phase in
            Notifier.shared.sceneBecame(active: phase == .active)
            // Not for Control Center or a permission alert: those never stopped the app.
            if phase == .background { wasInBackground = true }
            if phase == .active, wasInBackground {
                wasInBackground = false
                model.store?.wake()
            }
        }
    }
}
