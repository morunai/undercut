import SwiftUI

/// Settings window: Terminal look, background service, shortcuts. Each tab is as high as it needs.
struct SettingsView: View {
    @AppStorage("ccx.settingsTab", store: AppModel.sharedDefaults) private var tab = "terminal"

    var body: some View {
        TabView(selection: $tab) {
            TerminalSettingsPane()
                .frame(width: 640, height: 640)
                .tabItem { Label("Terminal", systemImage: "terminal") }
                .tag("terminal")
            ClaudePane()
                .frame(width: 640, height: 400)
                .tabItem { Label("Claude", systemImage: "sparkle") }
                .tag("claude")
            DevicesPane()
                .frame(width: 640, height: 380)
                .tabItem { Label("Devices", systemImage: "iphone.gen3") }
                .tag("devices")
            IntegrationPane()
                .frame(width: 640, height: 420)
                .tabItem { Label("Outside Sessions", systemImage: "rectangle.connected.to.line.below") }
                .tag("outside")
            ServicePane()
                .frame(width: 640, height: 600)
                .tabItem { Label("Background Service", systemImage: "server.rack") }
                .tag("service")
            ShortcutsPane()
                .frame(width: 640, height: 640)
                .tabItem { Label("Shortcuts", systemImage: "command") }
                .tag("shortcuts")
        }
        .preferredColorScheme(.dark)
    }
}

private struct TerminalSettingsPane: View {
    @Environment(TerminalSettings.self) private var settings
    @Environment(AppModel.self) private var model
    @State private var families: [String] = []

    var body: some View {
        @Bindable var settings = settings
        Form {
            Section {
                LabeledContent("App color") {
                    HStack(spacing: 10) {
                        ForEach(AppLook.allCases) { look in
                            let selected = settings.look == look
                            Button { settings.look = look } label: { LookSwatch(look: look, selected: selected) }
                                .buttonStyle(.plain)
                                .help(look.name)
                                .accessibilityLabel(look.name)
                                .accessibilityAddTraits(selected ? .isSelected : [])
                        }
                    }
                }
                Text("The background of chats, the sidebar and the terminal; a theme below sets the colors of the terminal's text. Background opacity and Blur below apply to the sidebar too, except in Graphite.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Section {
                Picker("Font", selection: $settings.fontFamily) {
                    ForEach(families.isEmpty ? [settings.fontFamily] : families, id: \.self) { Text($0).tag($0) }
                }
                LabeledContent("Size") {
                    HStack {
                        Slider(value: $settings.fontSize, in: 9...24, step: 0.5)
                        Text("\(settings.fontSize, specifier: "%.1f") pt").monospacedDigit().frame(width: 52, alignment: .trailing)
                    }
                }
                LabeledContent("Line height") {
                    HStack {
                        Slider(value: $settings.lineSpacing, in: 1.0...1.5, step: 0.02)
                        Text("\(settings.lineSpacing, specifier: "%.2f")×").monospacedDigit().frame(width: 52, alignment: .trailing)
                    }
                }
                LabeledContent("Padding") {
                    HStack {
                        Slider(value: $settings.padding, in: 4...24, step: 1)
                        Text("\(Int(settings.padding)) pt").monospacedDigit().frame(width: 52, alignment: .trailing)
                    }
                }
            }
            Section("Theme") {
                HStack(spacing: 12) {
                    ForEach(TerminalTheme.all) { theme in
                        let selected = settings.themeId == theme.id
                        Button { settings.themeId = theme.id } label: { ThemeSwatch(theme: settings.onLook(theme), selected: selected) }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Theme \(theme.name)")
                            .accessibilityAddTraits(selected ? .isSelected : [])
                    }
                }
                .padding(.vertical, 4)
                Preview(settings: settings)
                LabeledContent("Background opacity") {
                    HStack {
                        Slider(value: $settings.backgroundOpacity, in: 0.3...1, step: 0.05)
                        Text("\(Int((settings.backgroundOpacity * 100).rounded()))%").monospacedDigit()
                            .frame(width: 52, alignment: .trailing)
                    }
                }
                LabeledContent("Blur") {
                    HStack {
                        Slider(value: $settings.backgroundBlur, in: TerminalSettings.minBlur...TerminalSettings.maxBlur, step: 1)
                        Text("\(Int(settings.backgroundBlur))").monospacedDigit().frame(width: 52, alignment: .trailing)
                    }
                }
                .disabled(!settings.isTranslucent)
                Text("Below 100%, the desktop behind the window shows through the terminal, blurred. Text stays opaque.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                Toggle("Use bright colors for bold text", isOn: $settings.boldIsBright)
                Text("Off: bold text keeps its color and is drawn with the bold font, like Terminal.app.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Section("Cursor & Keyboard") {
                Picker("Cursor", selection: $settings.cursorShape) {
                    ForEach(CursorShape.allCases) { Text($0.label).tag($0) }
                }
                .pickerStyle(.segmented)
                Toggle("Blinking cursor", isOn: $settings.cursorBlink)
                Toggle("Use Option as Meta key", isOn: $settings.optionAsMeta)
                Text("On: Option+Enter inserts a newline in Claude Code and Option+letter sends Esc+letter. Off: Option types special characters (e.g. on some keyboard layouts).")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Section("Sidebar") {
                @Bindable var model = model
                Picker("Agents and shells a thread runs", selection: $model.compactBackground) {
                    Text("Lines below").tag(false)
                    Text("Small count").tag(true)
                }
                .pickerStyle(.segmented)
                Text("What Claude left running in the background: under the thread, with a line for each agent, or as two small numbers beside its title.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Section("Thread Terminals") {
                @Bindable var model = model
                Toggle("Show a thread's terminals on the right", isOn: $model.drawerOnRight)
                Text("Extra shells of a thread (a dev server, a test watcher) open in a drawer under its terminal, or beside it. ⌃` shows and hides it.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
        .onAppear { families = TerminalSettings.monospacedFamilies() }
    }
}

/// A look as a round swatch: opaque, and with the desktop showing through.
private struct LookSwatch: View {
    var look: AppLook
    var selected: Bool

    var body: some View {
        let page = look.page.map { Color(sbHex: $0) } ?? .ccxSurfaceTerminal
        // As strong as it gets: the pages themselves are too dark to tell apart this small.
        let card = look == .black ? .black : look.page(opacity: 0).map { Color(sbHex: $0) } ?? .ccxSurfacePanel
        Circle().fill(LinearGradient(stops: [.init(color: page, location: 0.5), .init(color: card, location: 0.5)],
                                     startPoint: .topLeading, endPoint: .bottomTrailing))
            .overlay(Circle().strokeBorder(Color.white.opacity(0.22)))
            .frame(width: 24, height: 24)
            .padding(3)
            .overlay(Circle().strokeBorder(selected ? Color.accentColor : .clear, lineWidth: 2))
            .contentShape(Circle())
    }
}

private struct ThemeSwatch: View {
    var theme: TerminalTheme
    var selected: Bool

    var body: some View {
        VStack(spacing: 5) {
            ZStack(alignment: .topLeading) {
                RoundedRectangle(cornerRadius: 7).fill(Color(nsColor: NSColor(hex: theme.background)))
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 3) {
                        ForEach(1..<7) { i in
                            Circle().fill(Color(nsColor: NSColor(hex: theme.ansi[i]))).frame(width: 6, height: 6)
                        }
                    }
                    RoundedRectangle(cornerRadius: 1).fill(Color(nsColor: NSColor(hex: theme.foreground))).frame(width: 34, height: 3)
                    RoundedRectangle(cornerRadius: 1).fill(Color(nsColor: NSColor(hex: theme.foreground)).opacity(0.6)).frame(width: 24, height: 3)
                }
                .padding(7)
            }
            .frame(width: 74, height: 46)
            .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(selected ? Color.accentColor : Color.white.opacity(0.12), lineWidth: selected ? 2 : 1))
            Text(theme.name).font(.system(size: 11)).foregroundStyle(selected ? .primary : .secondary)
        }
        .contentShape(Rectangle())
    }
}

private struct Preview: View {
    /// Claude Code's own spinner colour: this previews what the TUI draws inside the terminal, not app chrome.
    private static let tuiSpinner = Color(red: 0.85, green: 0.47, blue: 0.34)
    var settings: TerminalSettings

    var body: some View {
        let theme = settings.theme
        let font = Font(settings.font)
        let fg = Color(nsColor: NSColor(hex: theme.foreground))
        VStack(alignment: .leading, spacing: CGFloat(settings.fontSize * (settings.lineSpacing - 1)) + 2) {
            (Text("~/code/app ").foregroundColor(Color(nsColor: NSColor(hex: theme.ansi[4])))
             + Text("main ").foregroundColor(Color(nsColor: NSColor(hex: theme.ansi[2])))
             + Text("❯ claude").foregroundColor(fg))
            (Text("✻ ").foregroundColor(Self.tuiSpinner) + Text("Brewed for 36s").foregroundColor(fg.opacity(0.6)))
            Text("Tiếng Việt · 日本語 · emoji ✓").foregroundColor(fg)
        }
        .font(font)
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color(nsColor: NSColor(hex: theme.background))))
    }
}

/// "Stop macOS asking about folders": what is allowed now, and the way to the switch in System Settings.
struct FullDiskAccessSection: View {
    @Environment(AppModel.self) private var model
    var access: FullDiskAccess

    var body: some View {
        let on = access.status == .granted
        Section {
            LabeledContent("Full Disk Access") {
                HStack(spacing: 6) {
                    Circle().fill(on ? Color.ccxStatusDoneDot : Color.ccxStatusNeedsInputDot).frame(width: 7, height: 7)
                    Text(on ? "On" : "Off")
                }
            }
            HStack {
                Button(on ? "Open System Settings" : "Turn On in System Settings…") { model.daemon.openFullDiskAccessSettings() }
                if !on, let helper = model.daemon.fullDiskAccessHelper {
                    Button("Show Helper in Finder") { NSWorkspace.shared.activateFileViewerSelecting([helper]) }
                        .help("If Undercut Helper is not in the list, drag it there")
                }
            }
            if !access.sessions {
                Label("Terminals that were already open are covered after you restart this Mac.", systemImage: "arrow.clockwise")
                    .font(.system(size: 11.5)).foregroundStyle(.secondary)
            }
        } footer: {
            Text(on
                ? "Claude and everything else in \(Brand.name)'s terminals can read your files without macOS asking about each folder. Updates keep this."
                : "macOS asks each time something in a terminal first reads your Desktop, Documents or another app's files. Turn on **Undercut Helper** once and it stops asking, also after updates. Claude, and every program you run in a terminal, can then read nearly everything on this Mac, including Mail and Messages.")
                .font(.system(size: 11)).foregroundStyle(.secondary)
        }
        .task {
            while !Task.isCancelled {
                await model.daemon.refreshHealth()
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }
}

private struct ServicePane: View {
    @Environment(AppModel.self) private var model
    @State private var confirmUninstall = false
    @State private var busy = false
    @State private var message: String?

    var body: some View {
        let daemon = model.daemon
        Form {
            UpdateSettings()
            Section {
                LabeledContent("Status") {
                    HStack(spacing: 6) {
                        Circle().fill(model.store.isConnected ? Color.ccxStatusDoneDot : Color.ccxStatusFailedDot).frame(width: 7, height: 7)
                        Text(model.store.isConnected ? "Running" : "Not running")
                    }
                }
                LabeledContent("Version", value: daemon.runningVersion.map { v in daemon.runningBuild.map { "\(v) (\($0))" } ?? v } ?? "—")
                LabeledContent("Included in this app", value: daemon.bundledVersion ?? "none")
                if let f = daemon.foreign {
                    LabeledContent("Started outside the app") {
                        Button { Task { await daemon.switchOver() } } label: { BusyLabel("Switch Over", busy: daemon.switchingOver) }
                            .disabled(daemon.switchingOver)
                            .help("Process \(String(f.pid))")
                    }
                    if let why = daemon.installError {
                        Text(why).font(.system(size: 11.5)).foregroundStyle(Color.ccxStatusFailedFg)
                    }
                }
                LabeledContent("Data folder", value: Format.shortPath(model.config.home.path))
                // Known once setup has run (an install, an update, Reinstall).
                if let cli = daemon.lastReport?.cli?.line { LabeledContent("ccx command", value: cli) }
                LabeledContent("Port", value: "127.0.0.1:\(model.config.port)")
            } header: {
                Text("Background Service")
            } footer: {
                Text("The background service keeps your Claude sessions running in a private tmux server, even when this window is closed. Restarting or removing it never stops a running claude.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            if let access = daemon.fullDiskAccess { FullDiskAccessSection(access: access) }
            Section {
                HStack {
                    Button("Restart Service") {
                        busy = true
                        Task { await daemon.restartDaemon(); busy = false }
                    }
                    Button("Reinstall") {
                        busy = true
                        Task { await daemon.runSetup(showOnboarding: false); busy = false }
                    }
                    Button("Show Logs") { NSWorkspace.shared.open(model.config.logsDir) }
                    Spacer()
                    if busy { ProgressView().controlSize(.small) }
                }
                .disabled(busy)
                HStack {
                    Button("Uninstall Background Service…", role: .destructive) { confirmUninstall = true }
                    Spacer()
                }
                if let message { Text(message).font(.system(size: 11.5)).foregroundStyle(.secondary) }
            }
        }
        .formStyle(.grouped)
        .sheet(isPresented: $confirmUninstall) {
            UninstallSheet { removeData in
                busy = true
                Task {
                    message = await daemon.uninstall(removeData: removeData)
                    busy = false
                }
            }
            .environment(model)
        }
    }
}

/// The keys of the menus (CcxMacApp.swift) and of what has no menu.
struct ShortcutsPane: View {
    private enum How { case keys([String]), mouse(String) }

    private let groups: [(String, [(String, How)])] = [
        ("Threads", [
            ("New Terminal", .keys(["⌘T"])), ("New Claude Thread", .keys(["⌘N"])), ("New Worktree Thread", .keys(["⇧⌘N"])),
            ("New Group", .keys(["⌥⌘N"])), ("Add Project", .keys(["⌘O"])), ("Rename Thread", .keys(["⌘R"])),
            ("Fork into New Tab", .keys(["⇧⌘F"])), ("Delete Thread", .keys(["⌘⌫"])),
            ("Go to Next Waiting Thread", .keys(["⌃⌘↓"])), ("Pair Device", .keys(["⇧⌘P"])),
        ]),
        ("Tabs and Split", [
            ("Close Tab", .keys(["⌘W"])), ("Next / Previous Tab", .keys(["⇧⌘]", "⇧⌘["])), ("Go to Tab 1–9", .keys(["⌘1", "⌘9"])),
            ("Split Side by Side", .keys(["⌘D"])), ("Rename Tab", .mouse("double-click the tab")),
        ]),
        ("Terminal", [
            ("Show or Hide Terminals", .keys(["⌃`"])), ("New Terminal in Drawer", .keys(["⌃⇧`"])),
            ("Copy / Paste", .keys(["⌘C", "⌘V"])), ("Find in Terminal History", .keys(["⌘F"])),
            ("Next / Previous Match", .keys(["⌘G", "⇧⌘G"])), ("Jump to Live", .keys(["⌘↓"])),
            ("Select and Copy", .mouse("drag, double or triple click")),
            ("Select What Is on Screen", .mouse("⇧ drag, then ⌘C")),
            ("Open or Show a File in Finder", .mouse("right-click its path")),
        ]),
        ("View", [
            ("Command Palette", .keys(["⌘K"])), ("Chat or Terminal", .keys(["⌥⌘T"])), ("Inbox", .keys(["⌘I"])),
            ("Usage", .keys(["⌘U"])), ("Show or Hide Sidebar", .keys(["⌃⌘S"])), ("Focus Sidebar", .keys(["⇧⌘E"])),
            ("Show or Hide Info Panel", .keys(["⌘B"])), ("Bigger / Smaller Text", .keys(["⌘+", "⌘−"])), ("Actual Size", .keys(["⌘0"])),
        ]),
    ]

    var body: some View {
        Form {
            ForEach(groups, id: \.0) { group in
                Section(group.0) {
                    ForEach(group.1, id: \.0) { row in
                        LabeledContent(row.0) {
                            switch row.1 {
                            case .keys(let all): HStack(spacing: 8) { ForEach(all, id: \.self) { Keycaps($0) } }
                            case .mouse(let how): Text(how).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
        }
        .formStyle(.grouped)
    }
}
