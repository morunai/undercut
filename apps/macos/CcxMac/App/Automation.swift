#if DEBUG
import AppKit
import Foundation

/// Debug-build automation for screenshot and perf runs (never compiled into Release):
///
///     xcrun swift -e … or any process posting the distributed notification `dev.ccx.mac.automation` with the command
///     as the `object` string, e.g. "open-thread:thr_…", "sheet:delete-thread:thr_…", "palette", "type:ls\r".
@MainActor
enum Automation {
    static let name = Notification.Name("dev.ccx.mac.automation")

    static func install(model: AppModel) {
        DistributedNotificationCenter.default().addObserver(forName: name, object: nil, queue: .main) { note in
            guard let command = note.object as? String else { return }
            MainActor.assumeIsolated { run(command, model: model) }
        }
    }

    static func run(_ command: String, model: AppModel) {
        let parts = command.split(separator: ":", maxSplits: 2).map(String.init)
        switch parts.first ?? "" {
        case "finish-onboarding": model.daemon.finishOnboarding()
        case "open-thread": if parts.count > 1 { model.open(.thread(parts[1])) }
        case "open-lane": if parts.count > 1 { model.openLane(parts[1]) }
        case "close-tab": model.closeSelectedTab()
        case "palette": model.paletteOpen = true
        case "palette-query":
            model.paletteOpen = true
        case "panel": model.rightPanel = parts.count > 1 ? RightPanel(rawValue: parts[1]) : nil
        case "sheet":
            guard parts.count > 2 else { return }
            let id = parts[2]
            switch parts[1] {
            case "delete-thread": model.sheet = .deleteThread(id)
            case "delete-project": model.sheet = .deleteProject(id)
            case "rename-thread": model.sheet = .renameThread(id)
            case "rename-project": model.sheet = .renameProject(id)
            case "takeover": model.sheet = .takeover(id)
            default: break
            }
        case "dismiss-sheet": model.sheet = nil; model.paletteOpen = false
        case "settings": NSApp.sendAction(Selector(("showSettingsWindow:")), to: nil, from: nil)
        case "type":
            guard parts.count > 1, let tab = model.selectedTab else { return }
            let text = command.dropFirst("type:".count)
                .replacingOccurrences(of: "\\r", with: "\r")
                .replacingOccurrences(of: "\\n", with: "\n")
            model.terminals.existing(tab.ptyTarget)?.view.send(txt: text)
        case "new":
            if parts.count > 1, let kind = NewThreadChoice(rawValue: parts[1]) { model.newThread(kind) }
        case "fake-open-elsewhere":
            // Screenshot aid only: mark a thread as open in Warp, as the daemon would.
            if parts.count > 1, let t = model.store.thread(parts[1]), let data = try? JSONEncoder().encode(t),
               var json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                json["openElsewhere"] = ["pid": 48213, "pids": [48213], "sessionId": t.activeSessionID ?? "s", "tty": "ttys008",
                                         "app": "Warp", "duplicate": false, "since": Date().epochMs]
                if let fake = try? WireCompat.decodeThread(json) { model.store.apply(.threadUpserted(fake)) }
            }
        case "stats":
            for s in model.terminals.all {
                let t = s.view.getTerminal()
                let rows = (max(0, t.rows - 3)..<t.rows).compactMap { t.getLine(row: $0)?.translateToString(trimRight: true) }
                print("terminal \(s.target.id) phase=\(s.phase) bytes=\(s.bytesReceived) sync=\(t.synchronizedOutputActive) size=\(t.cols)x\(t.rows) bottom=\(rows)")
            }
            fflush(stdout)
        default: break
        }
    }
}
#endif
