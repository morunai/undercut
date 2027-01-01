import AppKit
import SwiftUI

#if !DEBUG
@main
#endif
struct CcxMacApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model: AppModel
    @State private var settings = TerminalSettings.shared

    init() {
        let model = AppModel.live()
        _model = State(initialValue: model)
        // Started here, not by its window: macOS may bring back only another Mac's window, and this Mac's
        // notifications, Dock badge and service must not wait for its own to be opened.
        Task { @MainActor in
            model.start()
            if !AppModel.isUnitTestHost { AppUpdates.shared.start() }
        }
    }

    var body: some Scene {
        Window(Brand.name, id: "main") {
            MainView()
                .environment(model)
                .environment(settings)
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1240, height: 780)
        .commands { AppCommands(main: model, settings: settings) }

        // Another Mac's threads, one window per paired Mac (RemoteMacs), opened from the app menu.
        WindowGroup("Another Mac", id: "remote", for: String.self) { $id in
            RemoteWindow(id: id ?? "")
                .environment(settings)
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1240, height: 780)

        Window("Connect to Another Mac", id: "connect") {
            ConnectRemoteView()
                .environment(settings)
        }
        .windowResizability(.contentSize)

        Settings {
            SettingsView()
                .environment(model)
                .environment(settings)
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.appearance = NSAppearance(named: .darkAqua)
        // Tabs are ours; the system window-tabbing menu items would only confuse.
        NSWindow.allowsAutomaticWindowTabbing = false
    }

    /// Closing the window keeps the app (and the daemon, and claude) running, like Terminal.app.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
}

/// Menu bar commands and shortcuts.
struct AppCommands: Commands {
    var main: AppModel
    var settings: TerminalSettings
    /// The focused window's model (this Mac's, or another Mac's window): menus and shortcuts act there.
    @FocusedValue(\.appModel) private var focused
    @Environment(\.openWindow) private var openWindow
    private var model: AppModel { focused ?? main }

    /// The model a thread or tab command acts on: the focused window's; this Mac's while its window (or a sheet of it) is
    /// in front, or no window is. nil while Settings or Connect is in front: their ⌘W, ⌘T must not act behind them.
    static func target(focused: AppModel?, main: AppModel, key: NSWindow?) -> AppModel? {
        if let focused { return focused }
        guard let key else { return main }
        return [key, key.sheetParent, key.parent].contains { $0 != nil && $0 === main.window } ? main : nil
    }

    private var here: AppModel? { Self.target(focused: focused, main: main, key: NSApp.keyWindow) }

    var body: some Commands {
        CommandGroup(after: .appInfo) {
            Button("Check for Updates…") { Task { await UpdateCommand.run() } }.disabled(AppUpdates.shared.isBusy)
        }
        CommandGroup(after: .appSettings) {
            Button("Pair Device…") {
                // This Mac's sheet, in this Mac's window (brought forward, not left behind another Mac's window).
                openWindow(id: "main")
                main.sheet = .pairPhone
            }
                .keyboardShortcut("p", modifiers: [.command, .shift])
            Button("Connect to Another Mac…") { openWindow(id: "connect") }
            let remotes = RemoteMacs.shared.all
            if !remotes.isEmpty {
                Menu("Other Macs") {
                    ForEach(remotes) { mac in
                        Button(mac.name) { openWindow(id: "remote", value: mac.id) }
                    }
                }
            }
            if let remote = focused?.remote {
                // Its key stays valid over there until revoked in its Settings › Devices.
                Button("Forget \(remote.name)") {
                    NSApp.keyWindow?.performClose(nil)
                    RemoteMacs.shared.remove(remote.id)
                }
            }
        }
        CommandGroup(after: .textEditing) {
            let hasTerminal = model.activeThread.map { model.canFind($0) } ?? false
            Button("Find in Terminal History…") { model.openFind() }.keyboardShortcut("f")
                .disabled(!hasTerminal)
            Button("Find Next") { model.findNext(backwards: false) }.keyboardShortcut("g")
                .disabled(!hasTerminal)
            Button("Find Previous") { model.findNext(backwards: true) }.keyboardShortcut("g", modifiers: [.command, .shift])
                .disabled(!hasTerminal)
            Button("Jump to Live") { model.jumpToLive() }.keyboardShortcut(.downArrow, modifiers: [.command])
                .disabled(!hasTerminal)
        }
        CommandGroup(replacing: .newItem) {
            Button("New Terminal") { here?.newThread(.terminal) }.keyboardShortcut("t")
            // ⌘N starts the agent chosen last in the project.
            let next = model.newThreadAgent(model.currentProjectId)
            Button("New Claude Thread") { here?.newThread(.claude, agent: CodingAgent.claude) }
                .keyboardShortcut(next == CodingAgent.claude ? KeyboardShortcut("n") : nil)
            ForEach(model.otherAgents, id: \.id) { agent in
                Button("New \(agent.name) Thread") { here?.newThread(.claude, agent: agent.id) }
                    .keyboardShortcut(next == agent.id ? KeyboardShortcut("n") : nil)
                    .disabled(!agent.ready)
            }
            Button("New Worktree Thread…") { here?.newThread(.worktree) }.keyboardShortcut("n", modifiers: [.command, .shift])
            Button("New Group") { here?.newGroup() }.keyboardShortcut("n", modifiers: [.command, .option])
                .disabled(model.currentProjectId == nil)
            Divider()
            Button("Add Project…") { model.addProject() }.keyboardShortcut("o")
        }
        CommandGroup(replacing: .saveItem) {
            // Closes the view only: the shell / claude keep running and the thread stays in the sidebar.
            Button("Close Tab") { closeTab() }.keyboardShortcut("w")
            Button("Close Window") { NSApp.keyWindow?.performClose(nil) }.keyboardShortcut("w", modifiers: [.command, .shift])
        }
        CommandGroup(after: .sidebar) {
            Button(model.columnVisibility == .detailOnly ? "Show Sidebar" : "Hide Sidebar") { model.toggleSidebar() }.keyboardShortcut("s", modifiers: [.command, .control])
            Button("Focus Sidebar") { model.focusSidebar() }.keyboardShortcut("e", modifiers: [.command, .shift])
            Button(model.agentsPanelOpen ? "Hide Info Panel" : "Show Info Panel") { model.toggleAgentsPanel() }.keyboardShortcut("b")
            Button(model.inboxOpen ? "Close Inbox" : "Inbox") { model.toggleInbox() }.keyboardShortcut("i")
            Button("Usage") { model.toggleUsage() }.keyboardShortcut("u")
            Button("Command Palette") { model.paletteOpen.toggle() }.keyboardShortcut("k")
            Button(model.split == nil ? "Split Side by Side" : "Close Split") { here?.toggleSplit() }.keyboardShortcut("d")
                .disabled(model.activeTab == nil)
            Divider()
            // The text on screen: a chat's own size while one shows, else the terminal's.
            let chat = model.activeThread.map { model.showsChat($0) } ?? false
            Button("Bigger Text") { chat ? settings.bumpChatFontSize(1) : settings.bumpFontSize(1) }.keyboardShortcut("+")
            Button("Bigger Text") { chat ? settings.bumpChatFontSize(1) : settings.bumpFontSize(1) }.keyboardShortcut("=")
            Button("Smaller Text") { chat ? settings.bumpChatFontSize(-1) : settings.bumpFontSize(-1) }.keyboardShortcut("-")
            Button("Actual Size") { chat ? settings.resetChatFontSize() : settings.resetFontSize() }.keyboardShortcut("0")
        }
        CommandMenu("Thread") {
            let t = model.activeThread
            Button("Rename…") { if let t { here?.sheet = .renameThread(t.id) } }
                .keyboardShortcut("r")
                .disabled(t == nil)
            Button("Fork into New Tab") { if let t { here?.fork(t.id) } }
                .keyboardShortcut("f", modifiers: [.command, .shift])
                .disabled(t.map { $0.isUnmanaged || $0.canFork == false || !model.supports(.fork, $0) } ?? true)
            if let t { HandoffMenuItems(thread: t).environment(model) }
            if let t, t.kind == .terminal, t.claudeRunning != true {
                Button("Start Claude") { model.startClaude(t.id) }
            }
            Button(t?.pinned == true ? "Unpin" : "Pin") { if let t { Task { await model.store.setPinned(t.id, !t.pinned) } } }
                .disabled(t == nil)
            Button(t?.status == .done ? "Reopen" : "Mark as Done") {
                if let t { Task { await model.store.setDone(t.id, t.status != .done) } }
            }
            .disabled(t == nil)
            Button("Reveal in Finder") { model.revealInFinder(t?.workingDirectory) }.disabled(t == nil || !model.canRevealInFinder)
            if model.canOpenInEditor {
                Button("Open in \(CodeEditor.name)") { if let t { here?.openInEditor(t) } }.disabled(t?.workingDirectory == nil)
            }
            Divider()
            if let t, t.canShowChat {
                Button(model.showsChat(t) ? "Show Terminal" : "Show Chat") { model.toggleChat(t) }
                    .keyboardShortcut("t", modifiers: [.command, .option])
            }
            Button(t.map { here?.isDrawerOpen($0.id) == true } == true ? "Hide Terminals" : "Show Terminals") { here?.toggleDrawer() }
                .keyboardShortcut("`", modifiers: .control)
                .disabled(t == nil || t?.isUnmanaged == true)
            Button("New Terminal in Drawer") { if let t { here?.newDrawerTerminal(t.id) } }
                .keyboardShortcut("`", modifiers: [.control, .shift])
                .disabled(t == nil || t?.isUnmanaged == true)
            Divider()
            Button("Show Next Tab") { here?.selectNextTab() }.keyboardShortcut("]", modifiers: [.command, .shift])
            Button("Show Previous Tab") { here?.selectPreviousTab() }.keyboardShortcut("[", modifiers: [.command, .shift])
            Button("Go to Next Waiting Thread") {
                // Settings is in front, or the window is closed: the thread opens in this Mac's window, so show it.
                if focused == nil { openWindow(id: "main") }
                model.goToNextWaiting()
            }
                .keyboardShortcut(.downArrow, modifiers: [.command, .control])
                .disabled(model.waitingCount == 0)
            ForEach(1..<10) { n in
                Button("Tab \(n)") { here?.selectTab(number: n) }.keyboardShortcut(KeyEquivalent(Character("\(n)")))
            }
            Divider()
            Button(t?.kind == .terminal ? "End Shell…" : "Delete Thread…") {
                // In a text field or a terminal ⌘⌫ deletes to the start of the line, as everywhere on the Mac.
                // Chosen from the menu with the mouse, the item means the thread.
                if NSApp.currentEvent?.type == .keyDown, TextEditing.deleteToLineStart() { return }
                if let t { here?.sheet = .deleteThread(t.id) }
            }
                .keyboardShortcut(.delete, modifiers: [.command])
                .disabled(t == nil)
        }
    }

    private func closeTab() {
        guard let here else { NSApp.keyWindow?.performClose(nil); return }
        // Not the tab behind a sheet.
        if here.sheet == nil { here.closeSelectedTab() }
    }
}

/// What a menu shortcut leaves to the text being edited.
@MainActor
enum TextEditing {
    /// ⌘⌫ while a text field, an editor or a terminal has the keyboard. False: nothing is being edited.
    static func deleteToLineStart(in window: NSWindow? = NSApp.keyWindow) -> Bool {
        // A shell and Claude Code take ⌃U for it.
        if let terminal = window?.firstResponder as? CcxTerminalView {
            terminal.send(txt: "\u{15}")
            return true
        }
        guard let editor = window?.firstResponder as? NSTextView, editor.isEditable else { return false }
        editor.doCommand(by: #selector(NSResponder.deleteToBeginningOfLine(_:)))
        return true
    }
}
