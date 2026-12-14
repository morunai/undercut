import AppKit
import SwiftUI

@main
struct CcxMacApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model = AppModel.live()
    @State private var settings = TerminalSettings.shared

    var body: some Scene {
        Window("ccx", id: "main") {
            MainView()
                .environment(model)
                .environment(settings)
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1240, height: 780)
        .commands { AppCommands(model: model, settings: settings) }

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
    var model: AppModel
    var settings: TerminalSettings

    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button("New Terminal") { model.newThread(.terminal) }.keyboardShortcut("t")
            Button("New Claude Thread") { model.newThread(.claude) }.keyboardShortcut("n")
            Button("New Worktree Thread") { model.newThread(.worktree) }.keyboardShortcut("n", modifiers: [.command, .shift])
            Divider()
            Button("Add Project…") { model.addProject() }.keyboardShortcut("o")
        }
        CommandGroup(replacing: .saveItem) {
            Button("Close Tab") { model.closeSelectedTab() }.keyboardShortcut("w")
            Button("Close Window") { NSApp.keyWindow?.performClose(nil) }.keyboardShortcut("w", modifiers: [.command, .shift])
        }
        CommandGroup(after: .sidebar) {
            Button("Toggle Sidebar") { model.toggleSidebar() }.keyboardShortcut("s", modifiers: [.command, .control])
            Button("Agents Panel") { model.toggleRightPanel(.agents) }.keyboardShortcut("b")
            Button("Transcript") { model.toggleRightPanel(.transcript) }.keyboardShortcut("i", modifiers: [.command, .option])
            Button("Command Palette") { model.paletteOpen.toggle() }.keyboardShortcut("k")
            Divider()
            Button("Bigger Text") { settings.bumpFontSize(1) }.keyboardShortcut("+")
            Button("Bigger Text") { settings.bumpFontSize(1) }.keyboardShortcut("=")
            Button("Smaller Text") { settings.bumpFontSize(-1) }.keyboardShortcut("-")
            Button("Actual Size") { settings.resetFontSize() }.keyboardShortcut("0")
        }
        CommandMenu("Thread") {
            let t = model.selectedThread
            Button("Rename…") { if let t { model.sheet = .renameThread(t.id) } }
                .keyboardShortcut("r")
                .disabled(t == nil)
            Button("Fork into New Tab") { if let t { model.fork(t.id) } }
                .keyboardShortcut("f", modifiers: [.command, .shift])
                .disabled(t == nil || t?.isUnmanaged == true)
            Button(t?.pinned == true ? "Unpin" : "Pin") { if let t { Task { await model.store.setPinned(t.id, !t.pinned) } } }
                .disabled(t == nil)
            Button(t?.status == .done ? "Reopen" : "Mark as Done") {
                if let t { Task { await model.store.setDone(t.id, t.status != .done) } }
            }
            .disabled(t == nil)
            Button("Reveal in Finder") { model.revealInFinder(t?.workingDirectory) }.disabled(t == nil)
            Divider()
            Button("Show Next Tab") { model.selectNextTab() }.keyboardShortcut("]", modifiers: [.command, .shift])
            Button("Show Previous Tab") { model.selectPreviousTab() }.keyboardShortcut("[", modifiers: [.command, .shift])
            ForEach(1..<10) { n in
                Button("Tab \(n)") { model.selectTab(number: n) }.keyboardShortcut(KeyEquivalent(Character("\(n)")))
            }
            Divider()
            Button("Delete…") { if let t { model.sheet = .deleteThread(t.id) } }
                .keyboardShortcut(.delete, modifiers: [.command])
                .disabled(t == nil)
        }
    }
}
