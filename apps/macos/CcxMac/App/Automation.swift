#if DEBUG
import AppKit
import Foundation
import SwiftUI

/// Screenshot runs opt in before SwiftUI creates its normal, keyable Window.
@main
@MainActor
enum DebugLaunch {
    static let background = ProcessInfo.processInfo.environment["CCX_AUTOMATION_BACKGROUND"] == "1"

    static func main() {
        if AppModel.isUnitTestHost {
            let app = NSApplication.shared
            app.setActivationPolicy(.prohibited)
            app.run()
        } else if background {
            backgroundWindow()
        } else {
            CcxMacApp.main()
        }
    }

    private final class PreviewPanel: NSPanel {
        override var canBecomeKey: Bool { false }
        override var canBecomeMain: Bool { false }
    }

    private static func backgroundWindow() {
        let config = DaemonConfig.fromEnvironment()
        guard config.isIsolated, config.isolationProblem == nil, config.daemonHome != nil else { return }
        let app = NSApplication.shared
        guard app.setActivationPolicy(.accessory) else { return }
        app.appearance = NSAppearance(named: .darkAqua)
        // CCX_AUTOMATION_SIZE=<width>x<height> in points (default 1420x860).
        let size = (ProcessInfo.processInfo.environment["CCX_AUTOMATION_SIZE"] ?? "").split(separator: "x").compactMap { Double($0) }
        let (width, height) = size.count == 2 ? (size[0], size[1]) : (1420, 860)
        let panel = PreviewPanel(contentRect: NSRect(x: 0, y: 0, width: width, height: height),
                                 styleMask: [.nonactivatingPanel, .titled, .fullSizeContentView, .resizable],
                                 backing: .buffered, defer: false)
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.hidesOnDeactivate = false
        panel.ignoresMouseEvents = true
        // CCX_AUTOMATION_OPEN_REMOTE=<id>: a paired Mac's window (RemoteMacs) instead of this Mac's.
        if let remote = ProcessInfo.processInfo.environment["CCX_AUTOMATION_OPEN_REMOTE"] {
            panel.contentView = NSHostingView(rootView: RemoteWindow(id: remote).environment(TerminalSettings.shared))
        } else {
            panel.contentView = NSHostingView(rootView: MainView().environment(AppModel.live()).environment(TerminalSettings.shared))
        }
        panel.center()
        // CCX_AUTOMATION_BACKDROP=<image>: a wallpaper window right behind the panel, so a translucent terminal blurs
        // that image in screenshots, never the desktop or windows of the machine taking them.
        panel.orderBack(nil)
        var backdrop: NSWindow?
        if let path = ProcessInfo.processInfo.environment["CCX_AUTOMATION_BACKDROP"], let image = NSImage(contentsOfFile: path) {
            // The panel's frame once ordered in (AppKit may have fitted it to the screen).
            let window = NSWindow(contentRect: panel.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            let view = NSImageView(image: image)
            view.imageScaling = .scaleAxesIndependently
            window.contentView = view
            window.ignoresMouseEvents = true
            // One level under normal windows: always behind the panel, still above the desktop.
            window.level = NSWindow.Level(rawValue: NSWindow.Level.normal.rawValue - 1)
            window.orderBack(nil)
            backdrop = window
        }
        previewWindows = (panel, backdrop)
        withExtendedLifetime((panel, backdrop)) { app.run() }
    }

    /// The background preview and its backdrop (CCX_AUTOMATION_BACKDROP).
    nonisolated(unsafe) static var previewWindows: (panel: NSPanel, backdrop: NSWindow?)?

    /// `move:<x>,<y>`: the preview's top-left corner, in points from the screen's top-left (clear of the menu bar and
    /// anything drawn around the notch, for a screenshot of a screen region).
    @MainActor
    static func move(to point: NSPoint) {
        guard let (panel, backdrop) = previewWindows, let screen = panel.screen ?? NSScreen.main else { return }
        let topLeft = NSPoint(x: screen.frame.minX + point.x, y: screen.frame.maxY - point.y)
        panel.setFrameTopLeftPoint(topLeft)
        backdrop?.setFrameTopLeftPoint(topLeft)
    }

    /// `raise` / `lower`: a covered window gets no live blur, so a screenshot of a translucent terminal raises the
    /// pair above other windows for the shot (never key or active: keyboard focus stays where it is), then lowers it.
    @MainActor
    static func setRaised(_ raised: Bool) {
        guard let (panel, backdrop) = previewWindows else { return }
        backdrop?.level = raised ? .floating : NSWindow.Level(rawValue: NSWindow.Level.normal.rawValue - 1)
        panel.level = raised ? NSWindow.Level(rawValue: NSWindow.Level.floating.rawValue + 1) : .normal
        if raised {
            backdrop?.orderFrontRegardless()
            panel.orderFrontRegardless()
        } else {
            panel.orderBack(nil)
            backdrop?.orderBack(nil)
        }
    }
}

/// Debug-build automation for screenshot and perf runs (never compiled into Release):
///
///     xcrun swift -e … or any process posting the distributed notification `dev.ccx.mac.automation` with the command
///     as the `object` string, e.g. "open-thread:thr_…", "sheet:delete-thread:thr_…", "palette", "type:ls\r".
@MainActor
enum Automation {
    static let name = Notification.Name("dev.ccx.mac.automation")

    static func install(model: AppModel) {
        let center = DistributedNotificationCenter.default()
        center.addObserver(forName: name, object: nil, queue: .main) { note in
            guard let command = note.object as? String else { return }
            MainActor.assumeIsolated {
                if DebugLaunch.background && !command.hasPrefix("isolated:") { return }
                run(command, model: model)
            }
        }
        // AppKit holds distributed notifications back while the app is in the background and delivers them in a
        // burst later: commands would run out of step with the test that sends them. Keep delivery on.
        center.suspended = false
        NotificationCenter.default.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { _ in
            DistributedNotificationCenter.default().suspended = false
        }
    }

    static func run(_ command: String, model: AppModel) {
        let parts = command.split(separator: ":", maxSplits: 2).map(String.init)
        switch parts.first ?? "" {
        case "isolated":
            // Address just this background instance when several Debug builds are listening.
            guard model.config.isIsolated, parts.count == 3,
                  parts[1] == String(ProcessInfo.processInfo.processIdentifier) else { return }
            run(parts[2], model: model)
        case "update-check":
            if model.config.isIsolated { Task { await AppUpdates.shared.check(asked: true) } }
        case "update-install":
            if model.config.isIsolated { Task { await AppUpdates.shared.install() } }
        case "toggle-chat":
            if model.config.isIsolated, let t = model.activeThread { model.toggleChat(t) }
        case "chat-draft", "chat-submit":
            // Exercise the editor in the non-key preview without moving the keyboard to it.
            guard DebugLaunch.background, model.config.isIsolated, model.split == nil,
                  let content = mainWindow?.contentView else { return }
            func findEditor(_ view: NSView) -> ChatEditor? {
                if let editor = view as? ChatEditor { return editor }
                for child in view.subviews {
                    if let editor = findEditor(child) { return editor }
                }
                return nil
            }
            guard let editor = findEditor(content) else { return }
            if command == "chat-submit" {
                editor.submit()
            } else if command.hasPrefix("chat-draft:") {
                let text = String(command.dropFirst("chat-draft:".count)).replacingOccurrences(of: "\\n", with: "\n")
                editor.insertText(text, replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
            }
        case "chat-agent":
            guard model.config.isIsolated, let thread = model.activeThread else { return }
            if parts.count == 1 {
                model.showChat(thread)
            } else if let agent = model.store.state.agents(forThread: thread.id).first(where: { $0.id == parts[1] }) {
                model.showChat(thread, agent: agent)
            }
        case "fake-transcript":
            // fake-transcript:<thread>[:<agent id>]: append a sample turn to Main or a subagent.
            guard model.config.isIsolated, parts.count > 1, let thread = model.store.thread(parts[1]) else { return }
            let session = thread.activeSessionID ?? "demo"
            let agentId = parts.count > 2 ? parts[2] : nil
            if let agentId {
                let agent = Agent(agentID: agentId, agentType: nil, backgroundTaskID: nil, endedAt: nil, exitCode: nil,
                                  id: "tool-\(agentId)", kind: .subagent, label: "Review payment retries", outputPath: nil,
                                  parentAgentID: nil, sessionID: session, startedAt: Date().epochMs, status: .running,
                                  summary: nil, threadID: thread.id, transcriptPath: nil, turnEndedAt: nil)
                model.store.apply(.agentUpserted(agent))
            }
            let turn = UUID().uuidString
            let reply = """
            ## Checkout update
            The new flow is ready for **review**. See the [release notes](https://example.com/checkout).

            - Added a retry button for failed payments.
            - Kept the cart intact after a timeout.

            | Area | Change | Tests |
            | :--- | :--- | ---: |
            | Cart | Restore items | 8 |
            | Payment | Retry on timeout | 12 |

            Run the `checkout` suite locally:

            ```sh
            bun test checkout
            ```

            > Checkout now keeps your cart if a payment times out.
            > You can retry without entering your details again.
            """
            var rows: [[String: Any]] = [
                ["kind": "user", "text": "Summarize the checkout changes and draft a release note."],
                ["kind": "tool_use", "name": "Read", "toolUseId": turn, "input": ["file_path": "checkout.ts"]],
                ["kind": "tool_result", "toolUseId": turn, "content": "OK"],
                ["kind": "assistant_text", "text": reply],
            ]
            if agentId != nil {
                rows[0]["text"] = "Check retry behavior after a timeout."
                rows[3]["text"] = "## Retry review\nThe cart stays intact. The retry reuses the original `paymentId`."
            }
            for i in rows.indices {
                rows[i]["agentId"] = agentId
                rows[i]["uuid"] = "\(turn)-\(i)"
                rows[i]["sessionId"] = session
                rows[i]["ts"] = Date().epochMs + i
            }
            if let data = try? JSONSerialization.data(withJSONObject: rows),
               let messages = try? JSONDecoder().decode([TranscriptMessage].self, from: data) {
                Task {
                    // Only an opened chat keeps messages.
                    await model.store.loadTranscript(threadId: thread.id, agentId: agentId)
                    model.store.apply(.transcriptAppended(threadId: thread.id, agentId: agentId, messages: messages))
                }
            }
        case "finish-onboarding": model.daemon.finishOnboarding()
        case "open-thread": if parts.count > 1 { model.open(.thread(parts[1])) }
        case "open-lane": if parts.count > 1 { model.openLane(parts[1]) }
        case "close-tab": model.closeSelectedTab()
        case "close-other-tabs": if let t = model.selectedTab { model.closeOtherTabs(t) }
        case "palette": model.paletteOpen = true
        case "palette-query":
            model.paletteOpen = true
        case "panel": model.agentsPanelOpen = parts.count > 1 && parts[1] == "agents"
        case "sheet":
            guard parts.count > 2 else { return }
            let id = parts[2]
            switch parts[1] {
            case "delete-thread": model.sheet = .deleteThread(id)
            case "delete-project": model.sheet = .deleteProject(id)
            case "rename-thread": model.sheet = .renameThread(id)
            case "rename-project": model.sheet = .renameProject(id)
            case "takeover": model.sheet = .takeover(id)
            case "handoff": model.sheet = .handoff(id, to: model.store.thread(id)?.otherAgent == nil ? CodingAgent.codex : CodingAgent.claude)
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
        case "next-waiting": model.goToNextWaiting()
        case "review-permission": model.automationReview += 1
        case "split": model.toggleSplit()
        case "move":
            let xy = (parts.count > 1 ? parts[1] : "").split(separator: ",").compactMap { Double($0) }
            if xy.count == 2 { DebugLaunch.move(to: NSPoint(x: xy[0], y: xy[1])) }
        case "raise": DebugLaunch.setRaised(true)
        case "lower": DebugLaunch.setRaised(false)
        case "rename-tab": model.renamingTab = model.selectedTab
        case "icon-picker": if parts.count > 1 { model.iconPicker = parts.contains("tab") ? .tab(parts[1]) : .row(parts[1]) }
        case "inbox": model.toggleInbox()
        case "usage": model.toggleUsage()
        case "landing": if parts.count > 1 { model.projectLanding = parts[1] }
        case "choose-agent": if parts.count > 2 { model.chooseAgent(parts[2], projectId: parts[1]) }
        case "chat-earlier":
            // `chat-earlier:<thread>:<session>`: what the link above a handoff does.
            if parts.count > 2, let t = model.store.thread(parts[1]) { model.showEarlier(t, session: parts[2]) }
        case "add-project": if parts.count > 1 { Task { await model.addProject(path: String(command.dropFirst("add-project:".count))) } }
        case "selection-hint": model.selectionHintVisible = true
        case "recheck": Task { await model.daemon.recheckPrerequisites() }
        case "settings-tab": if parts.count > 1 { AppModel.sharedDefaults.set(parts[1], forKey: "ccx.settingsTab") }
        case "settings":
            guard !DebugLaunch.background else { return }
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
        case "toggle-worktrees": if parts.count > 1 { model.toggleWorktrees(parts[1]) }
        case "toggle-agents": if parts.count > 1 { model.toggleAgents(parts[1]) }
        case "all-agents": if parts.count > 1 { model.toggleAllAgents(parts[1]) }
        case "open-agent": if parts.count > 2 { model.openAgent(parts[2], of: parts[1]) }
        case "fake-agents":
            // `fake-agents:<thread>:<label>|<label>…`: agents that run since a few minutes (screenshot aid).
            guard model.config.isIsolated, parts.count > 2, let thread = model.store.thread(parts[1]) else { return }
            for (i, label) in parts[2].split(separator: "|").enumerated() {
                model.store.apply(.agentUpserted(Agent(
                    agentID: "demo\(i)", agentType: nil, backgroundTaskID: nil, endedAt: nil, exitCode: nil, id: "tool-demo\(i)",
                    kind: .subagent, label: String(label), outputPath: nil, parentAgentID: nil,
                    sessionID: thread.activeSessionID ?? "demo", startedAt: Date().epochMs - (240 - i * 25) * 1000, status: .running,
                    summary: nil, threadID: thread.id, transcriptPath: nil, turnEndedAt: nil)))
            }
        case "toggle-lanes": if parts.count > 1 { model.toggleLanes(parts[1]) }
        case "show-worktree":
            // `show-worktree:<path>`: what a click on a worktree row does.
            let path = String(command.dropFirst("show-worktree:".count))
            if let w = model.store.worktree(at: path) { model.showWorktree(w.path, projectId: w.projectID) }
        case "sidebar-width": if parts.count > 1, let w = Double(parts[1]) { AppModel.sharedDefaults.set(w, forKey: "ccx.sidebarWidth") }
        case "fake-prereq": model.daemon.debugFakeMissingTools()
        case "fake-signin-unknown": model.daemon.debugFakeSignInUnknown()
        case "fake-stalled": model.store.debugMarkStalled()
        case "fake-job":
            // `fake-job:<project id>`: the remove-project sheet with a running job (screenshot aid).
            guard parts.count > 1 else { return }
            let pid = parts[1]
            if parts.count > 2, parts[2] == "clear" { model.store.debugShowJob(nil, projectId: pid); return }
            let j: [String: Any] = ["id": "job_demo", "kind": "project.delete", "state": "running", "projectId": pid, "createdAt": 1,
                                    "updatedAt": 2, "progress": ["done": 74, "total": 195, "current": "Check settings authentication"]]
            if let d = try? JSONSerialization.data(withJSONObject: j), let job = try? JSONDecoder().decode(Job.self, from: d) {
                model.store.debugShowJob(job, projectId: pid)
            }
        case "fake-recovery":
            // `fake-recovery:<running thread>:<ended thread>`: one resumed conversation, one whose claude ended at once.
            guard parts.count > 2 else { return }
            let a = parts[1], b = parts[2]
            let title = { (id: String) in model.store.thread(id)?.title ?? id }
            let r: [String: Any] = ["reason": "tmux_lost", "at": Date().epochMs, "windowsRecreated": 2, "agentsInterrupted": 0,
                                    "stopped": [["threadId": a, "title": title(a), "processes": ["claude"]],
                                                ["threadId": b, "title": title(b), "processes": ["shell", "claude"]]],
                                    "resumable": [["threadId": a, "title": title(a), "sessionId": "s-a", "resumed": true],
                                                  ["threadId": b, "title": title(b), "sessionId": "s-b", "resumed": true, "attempted": true]]]
            // As the daemon would have them: a's claude is back, b's ended at once (its shell at the prompt).
            func patch(_ id: String, _ fields: [String: Any]) {
                guard let t = model.store.thread(id), let data = try? JSONEncoder().encode(t),
                      var json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
                for (k, v) in fields { json[k] = v }
                if let fake = try? WireCompat.decodeThread(json) { model.store.apply(.threadUpserted(fake)) }
            }
            patch(a, ["claudeRunning": true, "status": "idle"])
            patch(b, ["claudeRunning": false, "resumable": true, "lastExit": ["what": "claude", "at": Date().epochMs, "reason": "other"]])
            if let d = try? JSONSerialization.data(withJSONObject: r), let info = try? JSONDecoder().decode(RecoveryInfo.self, from: d) {
                model.store.apply(MacEvent.recovery(info))
            }
        case "rename-thread":
            if parts.count > 2 { let id = parts[1], title = parts[2]; Task { await model.store.renameThread(id, to: title) } }
        case "fake-pending":
            // `fake-pending:<thread>:<text>`: needs_input that only the terminal can answer (§12).
            guard parts.count > 2, let t = model.store.thread(parts[1]), let data = try? JSONEncoder().encode(t),
                  var json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
            json["status"] = "needs_input"
            json["pendingInput"] = ["kind": "terminal", "text": parts[2], "since": Date().epochMs]
            if let fake = try? WireCompat.decodeThread(json) { model.store.apply(.threadUpserted(fake)) }
        case "fake-thread":
            // `fake-thread:<thread>:<key>=<json value>`: set one field as the daemon would (screenshot aid).
            guard parts.count > 2, let t = model.store.thread(parts[1]), let data = try? JSONEncoder().encode(t),
                  var json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
            let kv = parts[2].split(separator: "=", maxSplits: 1).map(String.init)
            guard kv.count == 2, let v = try? JSONSerialization.jsonObject(with: Data(kv[1].utf8), options: .fragmentsAllowed) else { return }
            json[kv[0]] = v
            if let fake = try? WireCompat.decodeThread(json) { model.store.apply(.threadUpserted(fake)) }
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
            tab.ptyTarget.flatMap(model.terminals.existing)?.view.send(txt: text)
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
        case "keys":
            // `keys:<text>`: real key events through the app's event queue, as if typed (\r Return, \e Esc).
            let text = String(command.dropFirst("keys:".count))
                .replacingOccurrences(of: "\\r", with: "\r").replacingOccurrences(of: "\\e", with: "\u{1b}")
            for c in text { postKey(c, model: model) }
        case "key-cmd":
            // `key-cmd:k` ⌘K, `key-cmd:delete` ⌘⌫, `key-cmd:f` ⌘F, `key-cmd:d` ⌘D.
            guard parts.count > 1 else { return }
            if parts[1] == "delete" { postKey("\u{7f}", flags: .command, model: model) }
            else if parts[1] == "backspace" { postKey("\u{8}", flags: .command, model: model) }
            else if let c = parts[1].first { postKey(c, flags: .command, model: model) }
        case "key-esc": postKey("\u{1b}", model: model)
        case "mark":
            // `mark:<text>`: an input method composing <text> in the focused field (Telex keeps a word marked until
            // a space), as NSTextInputClient sees it.
            let window = mainWindow?.attachedSheet ?? NSApp.keyWindow
            guard let editor = window?.firstResponder as? NSTextView else { return }
            let text = String(command.dropFirst("mark:".count))
            editor.setMarkedText(text, selectedRange: NSRange(location: (text as NSString).length, length: 0),
                                 replacementRange: NSRange(location: NSNotFound, length: 0))
        case "click-sheet":
            // `click-sheet:<x>:<y>`: a mouse click at a point of the open sheet (points, from its bottom-left), through
            // the window's own event handling, as the mouse does; the field keeps the keyboard.
            guard let sheet = mainWindow?.attachedSheet, parts.count > 2,
                  let x = Double(parts[1]), let y = Double(parts[2]) else { return }
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                DispatchQueue.main.async {
                    guard let e = NSEvent.mouseEvent(with: type, location: NSPoint(x: x, y: y), modifierFlags: [],
                                                     timestamp: ProcessInfo.processInfo.systemUptime,
                                                     windowNumber: sheet.windowNumber, context: nil, eventNumber: 0,
                                                     clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0) else { return }
                    sheet.sendEvent(e)
                }
            }
        case "wheel":
            // `wheel:<lines>`: a wheel turn over the selected tab's terminal (positive scrolls back), as the mouse does.
            guard parts.count > 1, let lines = Int32(parts[1]), let tab = model.selectedTab,
                  let view = tab.ptyTarget.flatMap(model.terminals.existing)?.view,
                  let cg = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: lines, wheel2: 0, wheel3: 0),
                  let e = NSEvent(cgEvent: cg) else { return }
            view.scrollWheel(with: e)
        case "flick":
            // `flick:<points>`: a trackpad flick over the selected tab's terminal, then what it cost ("FLICK …").
            guard parts.count > 1, let points = Double(parts[1]), let tab = model.selectedTab,
                  let session = tab.ptyTarget.flatMap(model.terminals.existing) else { return }
            FlickProbe.run(points: points, session: session)
        case "activate":
            guard !DebugLaunch.background else { return }
            NSApp.activate(ignoringOtherApps: true)
            mainWindow?.makeKeyAndOrderFront(nil)
        case "menu-dump":
            for top in NSApp.mainMenu?.items ?? [] {
                for item in top.submenu?.items ?? [] where !item.keyEquivalent.isEmpty {
                    print("MENU \(top.title) / \(item.title) key=\(item.keyEquivalent.unicodeScalars.map { String($0.value, radix: 16) }) mods=\(item.keyEquivalentModifierMask.rawValue) enabled=\(item.isEnabled)")
                }
            }
            fflush(stdout)
        case "front":
            // Visible for screenshots without taking the keyboard from the frontmost app.
            mainWindow?.orderFrontRegardless()
        case "dump":
            // `dump:<path>`: focus and screen state as JSON (the focus-leak UI test reads it).
            guard parts.count > 1 else { return }
            dump(model: model, to: String(command.dropFirst("dump:".count)))
        case "picture":
            // `picture:<path>`: this app's own window drawn into a PNG, without the right to record the screen (what only
            // the window server composes, like glass and blur, is missing).
            guard model.config.isIsolated, parts.count > 1, let view = mainWindow?.contentView,
                  let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
            view.cacheDisplay(in: view.bounds, to: rep)
            try? rep.representation(using: .png, properties: [:])?.write(to: URL(filePath: String(command.dropFirst("picture:".count))))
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

    private static var mainWindow: NSWindow? {
        NSApp.windows.first { $0.isVisible && $0.contentView != nil && $0.frame.width > 600 && !$0.isSheet }
    }

    private static let keyCodes: [Character: UInt16] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13,
        "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "9": 25, "7": 26,
        "8": 28, "0": 29, "o": 31, "u": 32, "i": 34, "p": 35, "l": 37, "j": 38, "k": 40, "n": 45, "m": 46, " ": 49,
        "-": 27, "\r": 36, "\u{1b}": 53, "\u{7f}": 51, "\t": 48,
    ]

    /// A key down + up as if typed, routed the way NSApplication routes keyboard events (without activating the
    /// app, so a test never takes the keyboard from whoever uses the Mac): to the key window, else the main window's
    /// sheet, else the main window; first its key equivalents and the main menu, then the window (first responder).
    /// Each event is handled on its own main-queue turn, in order, like the real event queue.
    private static func postKey(_ c: Character, flags: NSEvent.ModifierFlags = [], model: AppModel) {
        let chars = String(c)
        let code = keyCodes[Character(c.lowercased())] ?? 0
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            DispatchQueue.main.async {
                guard let target = NSApp.keyWindow ?? mainWindow?.attachedSheet ?? mainWindow,
                      let e = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: flags,
                                               timestamp: ProcessInfo.processInfo.systemUptime,
                                               windowNumber: target.windowNumber, context: nil, characters: chars,
                                               charactersIgnoringModifiers: chars, isARepeat: false, keyCode: code) else { return }
                // Key equivalents first only with ⌘ / ⌃ (as NSApplication does); Esc and Return go to the first
                // responder and reach a sheet's Cancel / default button only when nothing there handles them.
                if type == .keyDown, !flags.intersection([.command, .control]).isEmpty {
                    // SwiftUI refreshes menu items' enabled state only for the active app: in the background a
                    // conditional command (⌘⌫, ⌘F, ⌘D) stays disabled (and a disabled item still swallows the key),
                    // so these run what their menu item runs; anything else goes through the menu.
                    if flags.contains(.command), menuFallback(c, model: model) { return }
                    if NSApp.mainMenu?.performKeyEquivalent(with: e) == true { return }
                    if target.performKeyEquivalent(with: e) { return }
                }
                target.sendEvent(e)
            }
        }
    }

    private static func menuFallback(_ c: Character, model: AppModel) -> Bool {
        switch c {
        case "\u{7f}", "\u{8}":
            guard let t = model.activeThread else { return false }
            model.sheet = .deleteThread(t.id)
        case "f": model.openFind()
        case "d": model.toggleSplit()
        case "k": model.paletteOpen.toggle()
        default: return false
        }
        return true
    }

    private static func dump(model: AppModel, to path: String) {
        let window = NSApp.keyWindow ?? mainWindow
        let responder = window?.firstResponder
        var responderDesc = responder.map { String(describing: type(of: $0)) } ?? "nil"
        if let text = responder as? NSText, let field = text.delegate as? CaptureTextField { responderDesc = "CaptureTextField:\(field.captureId)" }
        var screens: [String: [String]] = [:]
        for s in model.terminals.all {
            let t = s.view.getTerminal()
            screens[s.target.id] = (0..<t.rows).compactMap { t.getLine(row: $0)?.translateToString(trimRight: true) }
        }
        let field = InputCapture.shared.topField
        let json: [String: Any] = [
            "isActive": NSApp.isActive,
            "canBecomeKey": window?.canBecomeKey ?? false,
            "agentsPanelOpen": model.agentsPanelOpen,
            "chatAgent": model.activeThread.flatMap { model.chatAgent(for: $0)?.agentID } ?? "",
            "keyWindow": NSApp.keyWindow.map { $0.isSheet ? "sheet" : "main" } ?? "none",
            "firstResponder": responderDesc,
            "captured": InputCapture.shared.isCaptured,
            "blocked": InputCapture.shared.blockedCount,
            "captureField": field?.captureId ?? "",
            "captureFieldText": field?.stringValue ?? "",
            "paletteOpen": model.paletteOpen,
            "sheet": model.sheet?.id ?? "",
            "findOpen": model.activeThread.map { model.history($0.id).findOpen } ?? false,
            "selectedTab": model.selectedTab.map { "\($0)" } ?? "",
            "activeThread": model.activeThread?.id ?? "",
            "split": model.split.map { "\($0)" } ?? "",
            "screens": screens,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: json, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: URL(fileURLWithPath: path))
        }
    }
}

/// Sends the wheel events of a flick (120 a second, slowing down) and measures the main thread meanwhile.
@MainActor
private final class FlickProbe: NSObject {
    private static var current: FlickProbe?
    private let session: TerminalSession
    private var deltas: [Double]
    private var link: CADisplayLink?
    private var observer: CFRunLoopObserver?
    private var timer: Timer?
    private var ticks: [Double] = []
    private var busy: [Double] = []
    private var woke = CACurrentMediaTime()
    private let began = CACurrentMediaTime()
    private let firstByte: Int
    private var updates = 0
    private var lastBytes: Int

    static func run(points: Double, session: TerminalSession) {
        current = FlickProbe(points: points, session: session)
    }

    private init(points: Double, session: TerminalSession) {
        self.session = session
        let shape = (0..<150).map { pow(0.975, Double($0)) }
        let sum = shape.reduce(0, +)
        deltas = shape.map { $0 / sum * points }.reversed()
        firstByte = session.bytesReceived
        lastBytes = firstByte
        super.init()
        link = session.view.displayLink(target: self, selector: #selector(tick))
        link?.add(to: .main, forMode: .common)
        observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity([.afterWaiting, .beforeWaiting]).rawValue, true, .max) { [weak self] _, activity in
            MainActor.assumeIsolated {
                guard let self else { return }
                let now = CACurrentMediaTime()
                if activity == .afterWaiting { self.woke = now } else { self.busy.append(now - self.woke) }
            }
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
        let timer = Timer(timeInterval: 1.0 / 120, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.send() } }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    private func send() {
        guard let delta = deltas.popLast() else { return finish() }
        guard let cg = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: Int32(delta.rounded()), wheel2: 0, wheel3: 0),
              let window = session.view.window, let screen = NSScreen.screens.first else { return }
        // Over the middle of the terminal, as a real one: finding the view under it costs too.
        let view = session.view
        let p = window.convertPoint(toScreen: view.convert(NSPoint(x: view.bounds.midX, y: view.bounds.midY), to: nil))
        cg.location = CGPoint(x: p.x, y: screen.frame.maxY - p.y)
        // The window's number (no public name): without it the event belongs to no window.
        if let field = CGEventField(rawValue: 51) { cg.setIntegerValueField(field, value: Int64(window.windowNumber)) }
        guard let e = NSEvent(cgEvent: cg) else { return }
        // `sendEvent` drops it in a window that takes no mouse (DebugLaunch): find the view as AppKit does, then hand it over.
        _ = window.contentView?.superview?.hitTest(e.locationInWindow)
        view.scrollWheel(with: e)
    }

    @objc private func tick(_ link: CADisplayLink) {
        ticks.append(link.timestamp)
        if session.bytesReceived != lastBytes { updates += 1; lastBytes = session.bytesReceived }
    }

    private func finish() {
        timer?.invalidate()
        link?.invalidate()
        if let observer { CFRunLoopRemoveObserver(CFRunLoopGetMain(), observer, .commonModes) }
        let time = CACurrentMediaTime() - began
        let gaps = zip(ticks.dropFirst(), ticks).map { ($0 - $1) * 1000 }.sorted()
        let work = busy.map { $0 * 1000 }.sorted()
        func at(_ v: [Double], _ p: Double) -> Double { v.isEmpty ? 0 : v[min(v.count - 1, Int(Double(v.count) * p))] }
        print(String(format: "FLICK s=%.2f refreshes=%d (%.0f/s) with new text=%d gap ms p50 %.1f p95 %.1f max %.1f | main busy %.0f%% p50 %.1f p95 %.1f max %.1f | KB %d",
                     time, ticks.count, Double(ticks.count) / time, updates, at(gaps, 0.5), at(gaps, 0.95), at(gaps, 1),
                     work.reduce(0, +) / time / 10, at(work, 0.5), at(work, 0.95), at(work, 1), (session.bytesReceived - firstByte) / 1024))
        fflush(stdout)
        Self.current = nil
    }
}
#endif
