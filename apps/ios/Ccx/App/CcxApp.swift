import SwiftUI

@main
struct CcxApp: App {
    @State private var model: AppModel
    @State private var router: Router

    init() {
        let options = LaunchOptions.fromProcess()
        if UserDefaults.standard.bool(forKey: "ccxHitchLog") { HitchMonitor.shared.start() }
        _model = State(initialValue: AppModel(options: options))
        _router = State(initialValue: Router(options: options))
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .environment(router)
                .preferredColorScheme(.dark)
                .tint(Color.ccxAccentDefault)
        }
    }
}
