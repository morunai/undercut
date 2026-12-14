import AppKit
import Observation
import SwiftUI

enum RightPanel: String, CaseIterable, Identifiable {
    case agents, transcript
    var id: String { rawValue }
    var title: String {
        switch self {
        case .agents: "Agents"
        case .transcript: "Transcript"
        }
    }
}

/// Confirmation and edit sheets.
enum SheetRequest: Identifiable, Equatable {
    case renameThread(String)
    case deleteThread(String)
    case renameProject(String)
    case deleteProject(String)
    case takeover(String)
    case nestThread(String)

    var id: String {
        switch self {
        case .renameThread(let id): "rt-\(id)"
        case .deleteThread(let id): "dt-\(id)"
        case .renameProject(let id): "rp-\(id)"
        case .deleteProject(let id): "dp-\(id)"
        case .takeover(let id): "to-\(id)"
        case .nestThread(let id): "nt-\(id)"
        }
    }
}

/// Window-level state and the actions behind menus, shortcuts, the sidebar and the tab bar.
@MainActor
@Observable
final class AppModel {
    let config: DaemonConfig
    let store: MacStore
    let daemon: DaemonManager
    @ObservationIgnored let terminals: TerminalPool

    private(set) var tabs: TabsModel {
        didSet { if tabs != oldValue { persistTabs() } }
    }
    var paletteOpen = false
    var sheet: SheetRequest?
    var rightPanel: RightPanel?
    var selectedAgentId: String?
    var columnVisibility: NavigationSplitViewVisibility = .all
    /// Project the "+" menu targets when no tab is selected.
    var focusedProjectId: String?

    @ObservationIgnored private var started = false
    @ObservationIgnored private let defaults: UserDefaults
    /// How often store observation reacted (reconnect / prune); tests check that ordinary events do not.
    @ObservationIgnored private(set) var storeReactions = 0

    init(config: DaemonConfig, api: any DaemonAPI, daemon: DaemonManager? = nil, defaults: UserDefaults = .standard) {
        self.config = config
        self.defaults = defaults
        store = MacStore(api: api)
        self.daemon = daemon ?? DaemonManager(config: config, api: api)
        terminals = TerminalPool(api: api)
        tabs = Self.loadTabs(defaults: defaults, key: "ccx.tabs.\(config.port)")
        let manager = self.daemon
        store.onUnavailable = { Task { await manager.refreshHealth() } }
    }

    /// The unit tests run inside the app: never touch a daemon or launchd from there.
    static var isUnitTestHost: Bool { ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil }

    static func live() -> AppModel {
        let config = DaemonConfig.fromEnvironment()
        // A test/preview instance (own port or launchd label) keeps its UI state apart from the real one.
        let defaults = config.isIsolated ? (UserDefaults(suiteName: "dev.ccx.mac.\(config.label).\(config.port)") ?? .standard) : .standard
        let api = MacDaemonClient(config: config)
        return AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, defaults: defaults),
                        defaults: defaults)
    }

    func start() {
        guard !started, !Self.isUnitTestHost else { return }
        started = true
        #if DEBUG
        Automation.install(model: self)
        #endif
        Task {
            await daemon.start()
            await store.run()
        }
        observeStore()
    }

    /// Daemon reconnects reattach terminals that lost their socket; thread/lane membership changes prune tabs.
    /// Nothing else in the store (transcripts, activity, statuslines) triggers either.
    func observeStore() {
        observeEpoch()
        observeMembership()
    }

    private func observeEpoch() {
        withObservationTracking { _ = store.connectionEpoch } onChange: {
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.storeReactions += 1
                self.terminals.reconnectAll()
                if !Self.isUnitTestHost { Task { await self.daemon.refreshHealth() } }
                self.pruneTabs()
                self.observeEpoch()
            }
        }
    }

    private func observeMembership() {
        withObservationTracking { _ = store.membership } onChange: {
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.storeReactions += 1
                self.pruneTabs()
                self.observeMembership()
            }
        }
    }

    // MARK: Tabs

    var selectedTab: TabID? { tabs.selected }

    var selectedThread: CcxThread? {
        if case .thread(let id) = tabs.selected { return store.thread(id) }
        return nil
    }

    /// Project of the selected tab, else the focused/first project.
    var currentProjectId: String? {
        if let t = selectedThread { return t.projectID }
        if case .lane(let id) = tabs.selected, let lane = store.state.lanes.first(where: { $0.id == id }) {
            return lane.projectID
        }
        if let id = focusedProjectId, store.project(id) != nil { return id }
        return store.sortedProjects.first?.id
    }

    func open(_ tab: TabID) {
        tabs.open(tab)
        if case .thread(let id) = tab, let t = store.thread(id) {
            focusedProjectId = t.projectID
            // Dormant windows resume when the PTY attaches; an exited claude needs an explicit open (Resume button).
        }
        focusSelectedTerminal()
    }

    func select(_ tab: TabID) {
        tabs.select(tab)
        focusSelectedTerminal()
    }

    func close(_ tab: TabID) {
        tabs.close(tab)
        terminals.close(tab.ptyTarget)
        focusSelectedTerminal()
    }

    func closeSelectedTab() {
        if let sel = tabs.selected { close(sel) } else { NSApp.keyWindow?.performClose(nil) }
    }

    func closeOtherTabs(_ tab: TabID) {
        for t in tabs.tabs where t != tab { terminals.close(t.ptyTarget) }
        tabs.closeOthers(tab)
    }

    func moveTab(_ tab: TabID, to index: Int) { tabs.move(tab, to: index) }
    func selectNextTab() { tabs.selectNext(); focusSelectedTerminal() }
    func selectPreviousTab() { tabs.selectPrevious(); focusSelectedTerminal() }
    func selectTab(number: Int) { tabs.select(number: number); focusSelectedTerminal() }

    private func focusSelectedTerminal() {
        guard let sel = tabs.selected else { return }
        DispatchQueue.main.async { [weak self] in self?.terminals.existing(sel.ptyTarget)?.focus() }
    }

    private func pruneTabs() {
        guard store.hasLoaded, store.isConnected else { return }
        let threads = Set(store.state.threads.map(\.id))
        let lanes = Set(store.state.lanes.map(\.id))
        let before = tabs.tabs
        tabs.prune { tab in
            switch tab {
            case .thread(let id): threads.contains(id)
            case .lane(let id): lanes.contains(id)
            }
        }
        for t in before where !tabs.tabs.contains(t) { terminals.close(t.ptyTarget) }
    }

    private func persistTabs() {
        if let data = try? JSONEncoder().encode(tabs) { defaults.set(data, forKey: "ccx.tabs.\(config.port)") }
    }

    private static func loadTabs(defaults: UserDefaults, key: String) -> TabsModel {
        guard let data = defaults.data(forKey: key), let t = try? JSONDecoder().decode(TabsModel.self, from: data) else {
            return TabsModel()
        }
        return t
    }

    // MARK: Actions

    func newThread(_ kind: NewThreadChoice, projectId: String? = nil) {
        guard let pid = projectId ?? currentProjectId else {
            addProject()
            return
        }
        Task {
            if let t = await store.newThread(projectId: pid, kind: kind) { open(.thread(t.id)) }
        }
    }

    func addProject() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        panel.prompt = "Add Project"
        panel.message = "Choose a git repository, or a folder of repositories."
        guard panel.runModal() == .OK, let url = panel.url else { return }
        Task {
            if let p = await store.addProject(path: url.path) {
                focusedProjectId = p.id
                // A project in Desktop/Documents/… may need the macOS folder permission: show the prompt step.
                await daemon.refreshHealth()
                // A new project gets a terminal right away, so there is something to type into.
                if store.state.threads(inProject: p.id).isEmpty {
                    if let t = await store.newThread(projectId: p.id, kind: .terminal) { open(.thread(t.id)) }
                }
            }
        }
    }

    func fork(_ threadId: String) {
        Task { if let t = await store.fork(threadId) { open(.thread(t.id)) } }
    }

    func openLane(_ laneId: String) {
        Task { if await store.openLaneShell(laneId) { open(.lane(laneId)) } }
    }

    func revealInFinder(_ path: String?) {
        guard let path else { return }
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
    }

    func toggleRightPanel(_ panel: RightPanel = .agents) {
        rightPanel = rightPanel == panel ? nil : panel
    }

    func toggleSidebar() {
        columnVisibility = columnVisibility == .detailOnly ? .all : .detailOnly
    }
}
