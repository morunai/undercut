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
        case "pair": model.sheet = .pairPhone
        case "worktree-sheet": if parts.count > 1 { model.sheet = .newWorktree(parts[1]) }
        case "move-worktree": if parts.count > 1 { model.sheet = .moveWorktree(parts[1]) }
        case "branch-query": model.automationBranchQuery = parts.count > 1 ? String(command.dropFirst("branch-query:".count)) : ""
        case "branch-create": model.automationBranchCreate += 1
        case "find":
            model.openFind()
            if let t = model.activeThread {
                let h = model.history(t.id)
                h.query = String(command.dropFirst("find:".count))
                h.search(immediately: true)
            }
        case "find-next": model.findNext(backwards: false)
        case "find-close": if let t = model.activeThread { model.history(t.id).close() }
        case "live": model.jumpToLive()
        case "split": model.toggleSplit()
        case "rename-tab": model.renamingTab = model.selectedTab
        case "landing": if parts.count > 1 { model.projectLanding = parts[1] }
        case "add-project": if parts.count > 1 { Task { await model.addProject(path: String(command.dropFirst("add-project:".count))) } }
        case "selection-hint": model.selectionHintVisible = true
        case "recheck": Task { await model.daemon.recheckPrerequisites() }
        case "settings-tab": if parts.count > 1 { AppModel.sharedDefaults.set(parts[1], forKey: "ccx.settingsTab") }
        case "settings":
            if parts.count > 1 { AppModel.sharedDefaults.set(parts[1], forKey: "ccx.settingsTab") }
            NSApp.activate(ignoringOtherApps: true)
            if let menu = NSApp.mainMenu?.items.first?.submenu,
               let i = menu.items.firstIndex(where: { $0.keyEquivalent == "," }) {
                menu.performActionForItem(at: i)
            }
        case "start-claude": if parts.count > 1 { model.startClaude(parts[1]) }
        case "fork": if parts.count > 1 { model.fork(parts[1]) }
        case "unnest": if parts.count > 1 { Task { await model.store.moveThread(parts[1], under: nil) } }
        case "dismiss-recovery": model.dismissRecovery()
        case "filter": if parts.count > 1, let f = TriageFilter(rawValue: parts[1]) { model.sidebarFilter = f }
        case "drawer": model.toggleDrawer()
        case "drawer-open": if parts.count > 1 { model.openDrawer(parts[1]) }
        case "drawer-hide": if parts.count > 1 { model.hideDrawer(parts[1]) }
        case "drawer-new": if parts.count > 1 { model.newDrawerTerminal(parts[1]) }
        case "drawer-right": model.drawerOnRight = parts.count > 1 && parts[1] == "1"
        case "drawer-height": if parts.count > 1, let h = Double(parts[1]) { model.drawerHeight = h }
        case "drawer-type":
            // `drawer-type:<terminal id>:<text>`: type into a child terminal.
            guard parts.count > 2 else { return }
            let text = parts[2].replacingOccurrences(of: "\\r", with: "\r")
            model.terminals.existing(.terminal(parts[1]))?.view.send(txt: text)
        case "new-group": model.newGroup()
        case "toggle-group": if parts.count > 1 { model.toggleGroup(parts[1]) }
        case "rename-group": if parts.count > 1 { model.renamingGroup = parts[1] }
        case "toggle-done": if parts.count > 1 { model.toggleDone(parts[1]) }
        case "sidebar-width": if parts.count > 1, let w = Double(parts[1]) { AppModel.sharedDefaults.set(w, forKey: "ccx.sidebarWidth") }
        case "fake-prereq": model.daemon.debugFakeMissingTools()
        case "onboarding":
            model.daemon.debugShowOnboarding()
        case "delete-now":
            // `delete-now:<thread>:<removeWorktree 0/1>`: what the sheet's button does, for the receipt screenshot.
            guard parts.count > 1 else { return }
            let sub = parts[1].split(separator: ":").map(String.init)
            let id = sub[0]
            let remove = parts.count > 2 ? parts[2] == "1" : (sub.count > 1 && sub[1] == "1")
            let title = model.store.thread(id)?.title ?? ""
            Task {
                let (r, response) = await model.store.deleteThreadWithReceipt(id, choices: DeleteRequestChoices(removeWorktree: remove, deleteBranch: remove ? nil : false))
                guard r == .deleted else { model.store.info("Not deleted: \(r.message ?? "")"); return }
                model.close(.thread(id))
                let receipt = DeletePreviewText.receiptSentence(response, title: title, ended: false)
                model.store.info(receipt.text, revealPath: receipt.reveal)
            }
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
        case "window":
            // Print the main window's number (for screencapture -l).
            if let w = NSApp.windows.first(where: { $0.isVisible && $0.contentView != nil && $0.frame.width > 600 }) {
                print("WINDOW \(w.windowNumber)")
                fflush(stdout)
            }
        case "settings-window":
            for w in NSApp.windows where w.isVisible { print("WIN \(w.windowNumber) \(Int(w.frame.width))x\(Int(w.frame.height)) \(w.title)") }
            fflush(stdout)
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
