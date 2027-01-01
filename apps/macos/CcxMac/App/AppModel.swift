import AppKit
import Observation
import SwiftUI

/// Confirmation and edit sheets.
enum SheetRequest: Identifiable, Equatable {
    case renameThread(String)
    case deleteThread(String)
    case renameProject(String)
    case deleteProject(String)
    case takeover(String)
    case nestThread(String)
    /// Pair iPhone: QR code, then the Allow / Don't Allow confirmation for phones that claimed it.
    case pairPhone
    /// New worktree thread: pick or create its branch.
    case newWorktree(String)
    /// Rename a worktree folder to match its branch.
    case moveWorktree(String)
    /// Give the thread to another agent, by its id.
    case handoff(String, to: String)
    /// Add Project on another Mac: pick one of its folders.
    case remoteFolder

    var id: String {
        switch self {
        case .renameThread(let id): "rt-\(id)"
        case .deleteThread(let id): "dt-\(id)"
        case .renameProject(let id): "rp-\(id)"
        case .deleteProject(let id): "dp-\(id)"
        case .takeover(let id): "to-\(id)"
        case .nestThread(let id): "nt-\(id)"
        case .pairPhone: "pair"
        case .newWorktree(let id): "nw-\(id)"
        case .moveWorktree(let id): "mw-\(id)"
        case .handoff(let id, let agent): "ho-\(id)-\(agent)"
        case .remoteFolder: "remote-folder"
        }
    }
}

/// Where "Change Icon…" shows its popover: at the thread's row or at its tab.
enum IconPickerTarget: Equatable {
    case row(String), tab(String)
}

/// Window-level state and the actions behind menus, shortcuts, the sidebar and the tab bar.
@MainActor
@Observable
final class AppModel {
    let config: DaemonConfig
    /// Another Mac this window works on (its daemon over Tailscale); nil: this Mac.
    let remote: RemoteMac?
    var isRemote: Bool { remote != nil }
    /// This model's window (set by MainView): notifications are skipped while it is the key window.
    @ObservationIgnored weak var window: NSWindow?
    /// Round trip to another Mac's daemon (health, every few seconds), for its window's title.
    private(set) var latencyMs: Int?
    /// Another Mac removed this Mac's key (Settings › Devices there): its window offers pairing again.
    private(set) var remoteRevoked = false
    let store: MacStore
    let daemon: DaemonManager
    @ObservationIgnored let terminals: TerminalPool

    private(set) var tabs: TabsModel {
        didSet {
            guard tabs != oldValue else { return }
            persistTabs()
            // A tab has one view: it can't be in both panes. One just closed is in neither.
            if let split, split == tabs.selected || (oldValue.tabs.contains(split) && !tabs.tabs.contains(split)) {
                self.split = nil
                splitFocused = false
            }
            markSidebarSelection()
        }
    }
    var paletteOpen = false {
        didSet { if paletteOpen != oldValue { InputCapture.shared.refresh() } }
    }
    var sheet: SheetRequest? {
        didSet {
            guard sheet != oldValue else { return }
            InputCapture.shared.refresh()
            if sheet == nil, oldValue != .pairPhone { showWaitingPairing(after: .milliseconds(400)) }
        }
    }
    var iconPicker: IconPickerTarget?
    var agentsPanelOpen = false
    @ObservationIgnored private(set) lazy var changes = ThreadChangesModel(api: store.api)
    /// Per-thread tool call id. The Claude transcript id can arrive later, on SubagentStart.
    private var chatAgentIds: [String: String] = [:]
    /// Per thread the agent its terminal was switched to from here.
    private var terminalAgentIds: [String: String] = [:]
    /// Per thread the earlier session its chat shows instead of the active one (`showEarlier`).
    private var earlierSessions: [String: String] = [:]
    @ObservationIgnored private let chatDrafts: ChatDrafts
    var columnVisibility: NavigationSplitViewVisibility = .all
    /// Project the "+" menu targets when no tab is selected.
    var focusedProjectId: String?
    /// A project just added with nothing in it: the detail shows its "Start Claude / Open Terminal" landing.
    var projectLanding: String? {
        didSet { if projectLanding != nil { worktreeLanding = nil; inboxOpen = false } }
    }
    /// A worktree no thread works in, clicked in the sidebar: the detail shows it (path) with Start Claude / Open
    /// Terminal there.
    var worktreeLanding: String? {
        didSet { if worktreeLanding != nil { projectLanding = nil; inboxOpen = false } }
    }
    /// The Inbox is shown in place of the selected tab (⌘I).
    private(set) var inboxOpen = false {
        didSet { if inboxOpen != oldValue { markSidebarSelection() } }
    }
    /// The usage popover at the foot of the sidebar (⌘U).
    var usageOpen = false
    /// Side-by-side split (⌘D): this tab is shown to the right of the selected one.
    private(set) var split: TabID?
    /// The pane of the split that has keyboard focus (find, shortcuts act on it).
    var splitFocused = false
    /// Shown once: how to select text while tmux owns the mouse.
    var selectionHintVisible = false
    /// A tab whose title is being edited in place (double-click, or Rename in its menu).
    var renamingTab: TabID?
    /// Claude tabs last viewed as chat, including closed tabs.
    private(set) var chatThreads: Set<String> = [] {
        didSet { defaults.set(Array(chatThreads), forKey: Self.stateKey("ccx.chatThreads", remote)) }
    }
    /// Sidebar: the triage filter, Done sections opened, projects folded, a group whose name is being edited.
    var sidebarFilter: TriageFilter = .all
    var expandedDone: Set<String> = []
    /// Projects whose list of worktrees no thread works in is open (folded by default).
    var expandedWorktrees: Set<String> = []
    /// Threads whose lanes are folded in the sidebar.
    var foldedLanes: Set<String> = []
    /// Threads whose running agents are only a number, and those that list more than the first few.
    var foldedAgents: Set<String> = []
    var allAgents: Set<String> = []
    var collapsedProjects: Set<String> = []
    var renamingGroup: String?
    /// A group to bring into view (palette "Jump to group").
    var revealGroup: String?
    /// Keyboard selection in the sidebar (an item id, SidebarKeyboard) and requests to give the sidebar focus (⌘⇧E).
    var sidebarCursor: String?
    var sidebarFocusRequest = 0
    /// Group a worktree thread made from the branch sheet goes into (project id → group id).
    @ObservationIgnored var pendingWorktreeGroup: [String: String] = [:]
    /// Child terminals drawer (§11): threads whose drawer is open, the terminal shown in each, its height.
    var drawerOpen: Set<String> = []
    var drawerSelection: [String: String] = [:]
    var drawerHeight: CGFloat {
        didSet { defaults.set(Double(drawerHeight), forKey: "ccx.drawerHeight") }
    }
    var drawerWidth: CGFloat {
        didSet { defaults.set(Double(drawerWidth), forKey: "ccx.drawerWidth") }
    }
    /// Settings every window shares, another Mac's too: a change shows in all of them at once.
    @ObservationIgnored private let settings: TerminalSettings
    /// Settings: running agents and shells as a small count beside a thread's title, not on a line of their own under it.
    var compactBackground: Bool {
        get { settings.compactBackground }
        set { settings.compactBackground = newValue }
    }
    /// Settings → "Show terminals on the right" (beside the main terminal instead of under it).
    var drawerOnRight: Bool {
        get { settings.drawerOnRight }
        set { settings.drawerOnRight = newValue }
    }
    /// A Markdown file peeking over the right of the selected tab: a floating card that leaves the terminal as it is
    /// (its own tab is in the tab bar too, for reading it full size).
    var peekFile: String?
    /// A file of the other Mac, fetched and shown by Quick Look.
    var shownRemoteFile: URL?
    @ObservationIgnored var fetchingFile: Task<Void, Never>?
    /// The card is behind the terminal (a click in the terminal sent it there): only its handle shows at the edge.
    var peekBehind = false
    var peekWidth: CGFloat {
        didSet { defaults.set(Double(peekWidth), forKey: "ccx.peekWidth") }
    }
    /// Debug automation hooks for the branch picker (screenshots).
    var automationBranchQuery: String?
    var automationBranchCreate = 0
    /// Same for the permission banner: open its popover.
    var automationReview = 0
    /// What was picked for a question that is still open, by request: it is there again after a look at another thread.
    var answering: [String: QuestionAnswers] = [:]
    let pairing: PairingModel
    @ObservationIgnored let notifier = Notifier()
    @ObservationIgnored private var histories: [String: ThreadHistory] = [:]
    @ObservationIgnored let api: any DaemonAPI

    @ObservationIgnored private var started = false
    @ObservationIgnored private let defaults: UserDefaults
    /// How often store observation reacted (reconnect / prune); tests check that ordinary events do not.
    @ObservationIgnored private(set) var storeReactions = 0

    init(config: DaemonConfig, api: any DaemonAPI, daemon: DaemonManager? = nil, defaults: UserDefaults = .standard,
         remote: RemoteMac? = nil, settings: TerminalSettings? = nil) {
        self.config = config
        self.remote = remote
        self.defaults = defaults
        self.settings = settings ?? TerminalSettings(defaults: defaults)
        store = MacStore(api: api)
        self.api = api
        pairing = PairingModel(api: api)
        self.daemon = daemon ?? DaemonManager(config: config, api: api)
        terminals = TerminalPool(api: api)
        tabs = Self.loadTabs(defaults: defaults, key: "ccx.tabs.\(Self.scope(config, remote))")
        let h = defaults.double(forKey: "ccx.drawerHeight")
        drawerHeight = h >= 80 && h <= 2000 ? h : 220
        let w = defaults.double(forKey: "ccx.drawerWidth")
        drawerWidth = w >= 240 && w <= 1200 ? w : 420
        let pw = defaults.double(forKey: "ccx.peekWidth")
        peekWidth = pw >= 320 && pw <= 1400 ? pw : 560
        chatThreads = Set(defaults.stringArray(forKey: Self.stateKey("ccx.chatThreads", remote)) ?? [])
        expandedDone = Set(defaults.stringArray(forKey: Self.stateKey("ccx.expandedDone", remote)) ?? [])
        expandedWorktrees = Set(defaults.stringArray(forKey: Self.stateKey("ccx.expandedWorktrees", remote)) ?? [])
        foldedLanes = Set(defaults.stringArray(forKey: Self.stateKey("ccx.foldedLanes", remote)) ?? [])
        foldedAgents = Set(defaults.stringArray(forKey: Self.stateKey("ccx.foldedAgents", remote)) ?? [])
        newThreadAgents = defaults.dictionary(forKey: Self.stateKey("ccx.newThreadAgents", remote)) as? [String: String] ?? [:]
        chatDrafts = ChatDrafts(defaults: defaults, key: Self.stateKey("ccx.chatDrafts", remote), isRemote: remote != nil)
        let manager = self.daemon
        store.supportsHomeTerminals = { manager.supports("terminals.home") }
        store.onUnavailable = { Task { await manager.refreshHealth() } }
        // Said at the first refusal: the terminals' own retries would soon get this Mac's address blocked for minutes,
        // and the window would call the other Mac offline.
        if remote != nil { store.onUnauthorized = { [weak self] in self?.remoteWasRevoked() } }
        terminals.onUploadProblem = { [weak self] message in self?.store.toast = Toast(message: message) }
        terminals.onLink = { [weak self] link, target in self?.openTerminalLink(link, from: target) ?? false }
        terminals.isScrolledBack = { [weak self] target in
            guard case .thread(let id) = target else { return false }
            return self?.histories[id]?.isScrolledBack ?? false
        }
        terminals.onClose = { [weak self] target in
            if case .thread(let id) = target { self?.histories.removeValue(forKey: id)?.dispose() }
        }
        terminals.folders = { [weak self] target in self?.folders(of: target) }
        terminals.onClick = { [weak self] in
            guard let self, self.visiblePeek != nil, !self.peekBehind else { return }
            self.peekBehind = true
        }
    }

    /// The keyboard belongs to an overlay (palette, sheet) or a field: terminals take no input (`InputCapture`).
    func installInputCapture(_ capture: InputCapture = .shared) {
        if isRemote {
            capture.register(self, window: { [weak self] in self?.window }, captured: { [weak self] in
                guard let self else { return false }
                return self.paletteOpen || self.sheet != nil
            }, release: { [weak self] previous, requested in
                self?.restoreTerminalFocus(previous: previous, requested: requested)
            })
            return
        }
        capture.modelWindow = { [weak self] in self?.window }
        capture.modelCaptured = { [weak self] in
            guard let self else { return false }
            return self.paletteOpen || self.sheet != nil
        }
        capture.onRelease = { [weak self] previous, requested in
            self?.restoreTerminalFocus(previous: previous, requested: requested)
        }
    }

    /// After an overlay closed: the terminal something asked for meanwhile (a tab opened from the palette), else the
    /// one that had the keyboard if it is still on screen, else the active tab's.
    func restoreTerminalFocus(previous: NSView?, requested: NSView?) {
        func shown(_ v: NSView?) -> NSView? {
            guard let v, v.window != nil, !v.isHiddenOrHasHiddenAncestor else { return nil }
            return v
        }
        let apply = { [weak self] in
            guard let self, !InputCapture.shared.isCaptured(in: self.window) else { return }
            if let v = shown(requested) ?? shown(previous) {
                v.window?.makeFirstResponder(v)
            } else if let tab = self.activeTab {
                self.focusMain(tab)
            }
        }
        // After SwiftUI has finished closing the overlay (a sheet hands the window back first).
        DispatchQueue.main.async {
            apply()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                let responder = NSApp.keyWindow?.firstResponder
                if responder == nil || responder is NSWindow { apply() }
            }
        }
    }

    /// The unit tests run inside the app: never touch a daemon or launchd from there.
    static var isUnitTestHost: Bool { ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil }

    /// This instance's defaults (an isolated instance's own suite).
    nonisolated(unsafe) static let sharedDefaults = defaults(for: DaemonConfig.fromEnvironment())

    /// A test/preview instance (own port or launchd label) keeps its UI state apart from the real one.
    nonisolated static func defaults(for config: DaemonConfig) -> UserDefaults {
        config.isIsolated ? (UserDefaults(suiteName: "dev.ccx.mac.\(config.label).\(config.port)") ?? .standard) : .standard
    }

    /// What keys this window's saved state (tabs, recovery notice): this Mac's port, or the other Mac.
    nonisolated static func scope(_ config: DaemonConfig, _ remote: RemoteMac?) -> String {
        remote.map { "remote.\($0.id)" } ?? "\(config.port)"
    }
    var scope: String { Self.scope(config, remote) }

    /// A saved-state key of this window: this Mac's as before, another Mac's with its own suffix (each window prunes
    /// ids its daemon does not know, so sharing one key would erase the other's).
    nonisolated static func stateKey(_ base: String, _ remote: RemoteMac?) -> String {
        remote.map { "\(base).remote.\($0.id)" } ?? base
    }

    /// A window on another Mac: its daemon over Tailscale with this Mac's device key; nothing installed or started.
    static func remote(_ mac: RemoteMac) -> AppModel {
        let config = DaemonConfig.fromEnvironment()
        let api = MacDaemonClient(config: config, remote: mac.endpoint)
        let daemon = DaemonManager(config: config, api: api, bundled: nil, defaults: sharedDefaults)
        daemon.remoteName = mac.name
        daemon.ownDaemon = BundledDaemon.locate()
        return AppModel(config: config, api: api, daemon: daemon, defaults: sharedDefaults, remote: mac, settings: .shared)
    }

    static func live() -> AppModel {
        let config = DaemonConfig.fromEnvironment()
        let suite = Self.defaults(for: config)
        let api = MacDaemonClient(config: config)
        return AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, defaults: suite),
                        defaults: suite, settings: .shared)
    }

    func start() {
        guard !started, !Self.isUnitTestHost else { return }
        started = true
        installInputCapture()
        #if DEBUG
        if !isRemote { Automation.install(model: self) }
        #endif
        installNotifier()
        runTask = Task {
            await daemon.start()
            await store.run()
        }
        observeStore()
        if Self.ownsDockBadge(config, remote) { observeDockBadge() }
        if isRemote {
            measureLatency()
            let store = store
            network = NetworkWatcher(online: { _ in }, changed: { [weak store] in store?.wake() })
            wakes = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak store] _ in
                MainActor.assumeIsolated { store?.wake() }
            }
        }
    }

    @ObservationIgnored private var runTask: Task<Void, Never>?
    /// A window on another Mac: what may have cut its connections.
    @ObservationIgnored private var network: NetworkWatcher?
    @ObservationIgnored private var wakes: (any NSObjectProtocol)?
    @ObservationIgnored private var latencyTask: Task<Void, Never>?
    @ObservationIgnored private var keyObserver: (any NSObjectProtocol)?
    @ObservationIgnored private var activeObserver: (any NSObjectProtocol)?

    /// Another Mac's window closed: disconnect (its threads keep running there).
    func stop() {
        runTask?.cancel()
        latencyTask?.cancel()
        store.stop()
        if let keyObserver { NotificationCenter.default.removeObserver(keyObserver) }
        if let activeObserver { NotificationCenter.default.removeObserver(activeObserver) }
        stopWaitingForInput()
        // Else the notification center keeps the block, and with it this window's whole store.
        if let wakes { NSWorkspace.shared.notificationCenter.removeObserver(wakes) }
        wakes = nil
        network = nil
        notifier.uninstall()
        daemon.stopRemote()
        for s in terminals.all { terminals.close(s.target) }
        started = false
    }

    /// Another Mac's round trip, every 5 s while its window is open (a health request: tiny, no auth work).
    private func measureLatency() {
        latencyTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let api = self?.api else { return }
                let start = ContinuousClock.now
                var ok = false
                var revoked = false
                do {
                    _ = try await api.health()
                    ok = true
                } catch let error as DaemonClientError {
                    revoked = error.status == 401
                } catch {}
                let elapsed = ContinuousClock.now - start
                guard let self else { return }
                if revoked { return self.remoteWasRevoked() }
                let ms = Int((Double(elapsed.components.attoseconds) / 1e15).rounded()) + Int(elapsed.components.seconds) * 1000
                self.latencyMs = ok ? ms : nil
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    /// The other Mac removed this one. Not worth retrying: the key is gone for good. Stop and offer pairing again.
    private func remoteWasRevoked() {
        remoteRevoked = true
        store.stop()
        daemon.stopRemote()
        for s in terminals.all { terminals.close(s.target) }
    }

    private func installNotifier() {
        if let remote {
            notifier.scope = "remote.\(remote.id)"
            notifier.titlePrefix = remote.name
        }
        notifier.isWindowKey = { [weak self] in
            guard let window = self?.window else { return NSApp.isActive && NSApp.keyWindow != nil }
            // A sheet of this window is key while it is up: the user is still looking at this window.
            return NSApp.isActive && (window.isKeyWindow || window.attachedSheet?.isKeyWindow == true)
        }
        notifier.isOnScreen = { [weak self] id in self?.isOnScreen(id) ?? false }
        // Three minutes, not the one after which a thread stays unread: reading a long reply is not being away.
        notifier.isUserAway = { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!) >= 180 }
        notifier.tellsFinished = { [weak self] in self?.daemon.supports("thread.unread") ?? false }
        notifier.showWindow = { [weak self] in self?.window?.makeKeyAndOrderFront(nil) }
        notifier.install()
        notifier.openThread = { [weak self] id in self?.open(.thread(id)) }
        notifier.handoffTarget = { [weak self] id in
            guard let self, let thread = self.store.thread(id) else { return nil }
            return self.handoffTargets(thread).first { $0.ready }?.id
        }
        notifier.openHandoff = { [weak self] id, agent in
            self?.open(.thread(id))
            self?.sheet = .handoff(id, to: agent)
        }
        notifier.openPairing = { [weak self] in self?.sheet = .pairPhone }
        notifier.decide = { [weak self] pid, tid, digest, allow in
            guard let self else { return }
            await self.store.run(allow ? "Couldn't allow it" : "Couldn't deny it") {
                try await self.api.decidePermission(id: pid, threadId: tid, inputDigest: digest, allow: allow,
                                                      message: allow ? nil : "Denied from the \(Brand.name) notification.")
            }
        }
        keyObserver = NotificationCenter.default.addObserver(forName: NSWindow.didBecomeKeyNotification, object: nil, queue: .main) {
            [weak self] _ in MainActor.assumeIsolated { self?.readShown() }
        }
        // Back from a terminal where Codex was installed, updated or signed in.
        activeObserver = NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) {
            [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.daemon.supports("agents.codex"), self.store.state.current.availableAgents.contains(where: { !$0.ready }) else { return }
                Task { await self.store.refreshAgents() }
            }
        }
        store.onEvent = { [weak self] event, before in self?.handle(event, statusBefore: before) }
        store.onLoad = { [weak self] before in
            guard let self else { return }
            self.notifier.reloaded(from: before, store: self.store)
        }
    }

    /// After the store applied an event.
    func handle(_ event: MacEvent, statusBefore: ThreadStatus?) {
        notifier.handle(event, statusBefore: statusBefore, store: store)
        noteClaudeActivity()
        if case .daemon(.threadUpserted(let t)) = event, t.unread != nil { readShown() }
        if case .pairingRequested = event { showWaitingPairing() }
        if case .pairingResolved(let claim, let device) = event, claim.status == .approved { pairing.noteApproved(device) }
    }

    /// A phone waits for Allow: its sheet, unless another one is up (then once that one closed, `after` its animation).
    private func showWaitingPairing(after delay: Duration = .zero) {
        guard !isRemote, !store.pairingClaims.isEmpty else { return }
        Task {
            if delay > .zero { try? await Task.sleep(for: delay) }
            if sheet == nil, !store.pairingClaims.isEmpty { sheet = .pairPhone }
        }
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
                self.readShown()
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

    // MARK: Dock badge

    /// Only this Mac's own window badges the icon: not another Mac's, not a test or preview instance.
    nonisolated static func ownsDockBadge(_ config: DaemonConfig, _ remote: RemoteMac?) -> Bool {
        remote == nil && !config.isIsolated
    }

    /// How many threads wait for you, the sidebar's Input count; none while disconnected (the count would be stale).
    var waitingCount: Int { store.isConnected ? store.waitingInput : 0 }

    var dockBadge: String? { waitingCount > 0 ? "\(waitingCount)" : nil }

    @ObservationIgnored var setDockBadge: @MainActor (String?) -> Void = { NSApp.dockTile.badgeLabel = $0 }
    @ObservationIgnored private var shownDockBadge: String?

    /// Reads the badge again after a change it depends on; the icon is touched only when the badge differs.
    func observeDockBadge() {
        let badge = withObservationTracking { dockBadge } onChange: {
            Task { @MainActor [weak self] in self?.observeDockBadge() }
        }
        guard badge != shownDockBadge else { return }
        shownDockBadge = badge
        setDockBadge(badge)
    }

    // MARK: Tabs

    var selectedTab: TabID? { tabs.selected }

    /// The thread whose row the sidebar marks.
    @ObservationIgnored private(set) lazy var sidebarSelection: String? = selectedForSidebar

    private var selectedForSidebar: String? {
        if case .thread(let id) = tabs.selected, !inboxOpen { return id }
        return nil
    }

    @MainActor
    @Observable
    final class SidebarMark {
        fileprivate(set) var on: Bool
        init(_ on: Bool) { self.on = on }
    }

    /// One for each thread somebody asked about: selecting another tab tells the rows of two threads, not the whole list.
    @ObservationIgnored private(set) var sidebarMarks: [String: SidebarMark] = [:]

    func isSidebarSelection(_ threadId: String) -> Bool {
        if let mark = sidebarMarks[threadId] { return mark.on }
        let mark = SidebarMark(threadId == sidebarSelection)
        sidebarMarks[threadId] = mark
        return mark.on
    }

    private func markSidebarSelection() {
        let old = sidebarSelection, new = selectedForSidebar
        guard new != old else { return }
        sidebarSelection = new
        if let old { sidebarMarks[old]?.on = false }
        if let new { sidebarMarks[new]?.on = true }
    }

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
        leaveLanding()
        tabs.open(tab)
        if case .thread(let id) = tab, let t = store.thread(id) {
            focusedProjectId = t.projectID
            // Dormant windows resume when the PTY attaches; an exited claude needs an explicit open (Resume button).
        }
        focusSelectedTerminal()
    }

    func select(_ tab: TabID) {
        leaveLanding()
        if split == tab { split = tabs.selected }
        tabs.select(tab)
        splitFocused = false
        focusSelectedTerminal()
    }

    func close(_ tab: TabID) {
        if case .file(let path) = tab, peekFile == path { peekFile = nil }
        tabs.close(tab)
        closeTerminals(of: tab)
        focusSelectedTerminal()
    }

    /// A closed tab lets go of its terminal, a thread's also of the ones in its drawer: nobody sees them, and they
    /// would stay attached and fed. tmux keeps them; opening the tab again attaches again.
    private func closeTerminals(of tab: TabID) {
        guard let target = tab.ptyTarget else { return }
        terminals.close(target)
        if case .thread(let id) = tab {
            for t in store.terminals(forThread: id) { terminals.close(.terminal(t.id)) }
        }
    }

    /// Back to the selected tab, from a landing page or the Inbox.
    private func leaveLanding() {
        projectLanding = nil
        worktreeLanding = nil
        inboxOpen = false
    }

    /// A project's or worktree's page covers the selected tab.
    var landingShown: Bool { projectLanding != nil || worktreeLanding != nil }

    /// ⌘W closes what is in front: the Inbox, a landing page, else the tab of the pane in use.
    func closeSelectedTab() {
        if inboxOpen { return toggleInbox() }
        if landingShown {
            projectLanding = nil
            worktreeLanding = nil
            return focusSelectedTerminal()
        }
        if let tab = activeTab ?? tabs.selected { close(tab) } else { NSApp.keyWindow?.performClose(nil) }
    }

    func closeOtherTabs(_ tab: TabID) {
        for t in tabs.tabs where t != tab { closeTerminals(of: t) }
        tabs.closeOthers(tab)
        focusSelectedTerminal()
    }

    func moveTab(_ tab: TabID, to index: Int) { tabs.move(tab, to: index) }

    /// The tab being dragged in the tab bar: the drop mark of the tab under it is drawn on the edge it will land at.
    var draggedTab: TabID?

    /// A tab dropped on `target` lands after it when it came from its left, else before it: every place can be reached.
    func dropsAfter(_ target: TabID, dragged: TabID) -> Bool {
        guard let from = tabs.tabs.firstIndex(of: dragged), let to = tabs.tabs.firstIndex(of: target) else { return false }
        return from < to
    }

    func dropTab(_ tab: TabID, on target: TabID) {
        draggedTab = nil
        guard let to = tabs.tabs.firstIndex(of: target) else { return }
        tabs.move(tab, to: dropsAfter(target, dragged: tab) ? to + 1 : to)
    }
    func selectNextTab() { select { $0.selectNext() } }
    func selectPreviousTab() { select { $0.selectPrevious() } }
    func selectTab(number: Int) { select { $0.select(number: number) } }

    /// The shortcuts select as a click does: they leave a landing page and swap the panes of a split.
    private func select(_ step: (inout TabsModel) -> Void) {
        var target = tabs
        step(&target)
        if let tab = target.selected { select(tab) }
    }

    // MARK: Sidebar width (kept across launches)

    @ObservationIgnored lazy var initialSidebarWidth: CGFloat = {
        let w = defaults.double(forKey: "ccx.sidebarWidth")
        return w >= 220 && w <= 480 ? w : 284
    }()
    @ObservationIgnored private var sidebarSave: DispatchWorkItem?

    func noteSidebarWidth(_ width: CGFloat) {
        guard width >= 220, width <= 480 else { return }
        sidebarSave?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.defaults.set(Double(width), forKey: "ccx.sidebarWidth") }
        sidebarSave = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4, execute: work)
    }

    // MARK: Split (⌘D)

    /// ⌘D: show the next open tab beside the selected one (a new terminal when there is none); again: unsplit.
    func toggleSplit() {
        if split != nil {
            split = nil
            splitFocused = false
            readShown()
            if let sel = tabs.selected { focusMain(sel) }
            return
        }
        guard let sel = tabs.selected, !inboxOpen else { return }
        let others = tabs.tabs.filter { $0 != sel }
        if let i = tabs.tabs.firstIndex(of: sel), !others.isEmpty {
            let after = tabs.tabs[(i + 1)...].first ?? others[0]
            split = after
            return
        }
        guard let pid = currentProjectId else { return }
        Task {
            if let t = await store.newThread(projectId: pid, kind: .terminal) {
                tabs.open(.thread(t.id))
                tabs.select(sel)
                split = .thread(t.id)
                splitFocused = true
                focusMain(t.id)
            }
        }
    }

    /// `tab` beside the selected one, open as a tab or not; nil: no split.
    func setSplit(_ tab: TabID?) {
        guard let tab, tab != tabs.selected else {
            split = nil
            splitFocused = false
            return
        }
        guard let selected = tabs.selected else { return open(tab) }
        leaveLanding()
        tabs.add(tab)
        split = tab
        splitFocused = false
        readShown()
        focusMain(selected)
    }

    /// The tab keyboard commands act on (the focused pane of a split); none while the Inbox or a landing page covers it.
    var activeTab: TabID? { inboxOpen || landingShown ? nil : splitFocused ? (split ?? tabs.selected) : tabs.selected }

    var activeThread: CcxThread? {
        if case .thread(let id) = activeTab { return store.thread(id) }
        return nil
    }

    // MARK: Inbox and usage

    func toggleInbox() {
        let opens = !inboxOpen
        leaveLanding()
        inboxOpen = opens
        focusSelectedTerminal()
    }

    /// A row of the Inbox. A question opens in the terminal, the one place that takes every answer.
    func openFromInbox(_ threadId: String) {
        guard let t = store.thread(threadId) else { return }
        if t.status == .needsInput, !t.isUnmanaged { showTerminal(threadId) } else { open(.thread(threadId)) }
    }

    func toggleUsage() {
        if columnVisibility == .detailOnly { columnVisibility = .all }
        usageOpen.toggle()
    }

    /// Its pane is in front of the user (when this window is).
    func isOnScreen(_ threadId: String) -> Bool {
        guard !inboxOpen, projectLanding == nil, worktreeLanding == nil else { return false }
        return tabs.selected == .thread(threadId) || split == .thread(threadId)
    }

    /// The threads on screen are read, here and in every other app, while this window is the one in use.
    func readShown() {
        guard store.isConnected, !inboxOpen, projectLanding == nil, worktreeLanding == nil, notifier.isWindowKey() else { return }
        let shown = [tabs.selected, split].compactMap { tab -> String? in
            guard case .thread(let id)? = tab, store.state.current.thread(id)?.unread != nil else { return nil }
            return id
        }
        guard !shown.isEmpty else { return }
        // The window is only in front and nobody is there: the phone still has to show the thread as unread.
        guard isUserPresent() else { return readShownOnNextInput() }
        Task { await store.markRead(shown, quiet: true) }
    }

    /// Someone is at this Mac: a key, a click or the mouse within the last minute. Tests replace it.
    @ObservationIgnored var isUserPresent: @MainActor () -> Bool = {
        isUnitTestHost || CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!) < 60
    }
    @ObservationIgnored private var inputMonitor: Any?

    /// Back at the Mac: the first key, click or scroll in the app reads what is on screen.
    private func readShownOnNextInput() {
        guard inputMonitor == nil else { return }
        inputMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .leftMouseDown, .scrollWheel, .mouseMoved]) { [weak self] event in
            MainActor.assumeIsolated {
                self?.stopWaitingForInput()
                self?.readShown()
            }
            return event
        }
    }

    private func stopWaitingForInput() {
        if let inputMonitor { NSEvent.removeMonitor(inputMonitor) }
        inputMonitor = nil
    }

    // MARK: Chat

    func showsChat(_ thread: CcxThread) -> Bool {
        thread.canShowChat && chatThreads.contains(thread.id)
    }

    /// Unsent text stays across tab, agent and terminal switches, and when the app quits.
    func chatDraft(for threadId: String) -> ChatDraft { chatDrafts.draft(for: threadId) }

    func chatAgent(for thread: CcxThread) -> Agent? {
        guard showsChat(thread), let id = chatAgentIds[thread.id] else { return nil }
        return store.state.agents.first { $0.threadID == thread.id && $0.id == id && $0.kind == .subagent }
    }

    func showChat(_ thread: CcxThread, agent: Agent? = nil) {
        guard thread.canShowChat else { return }
        if let agent, agent.threadID != thread.id || agent.kind != .subagent { return }
        leaveLanding()
        splitFocused = split == .thread(thread.id)
        chatAgentIds[thread.id] = agent?.id
        earlierSessions[thread.id] = nil
        guard !showsChat(thread) else { return }
        // The focused view reports focus-out when detached. If a different control owns
        // focus, mark this view unfocused too so tmux keeps copy mode on the next focus-in.
        if let view = terminals.existing(.thread(thread.id))?.view, let window = view.window,
           window.firstResponder !== view {
            view.reportFocusLost()
        }
        chatThreads.insert(thread.id)
    }

    func toggleChat(_ thread: CcxThread) {
        if showsChat(thread) {
            splitFocused = split == .thread(thread.id)
            leaveChat(thread.id)
            focusMain(thread.id)
        } else {
            showChat(thread)
        }
    }

    /// The session before a handoff, to read. The active one is the chat itself.
    func showEarlier(_ thread: CcxThread, session: String) {
        showChat(thread)
        if session != thread.activeSessionID, showsChat(thread) { earlierSessions[thread.id] = session }
    }

    func earlierSession(for thread: CcxThread) -> String? {
        guard showsChat(thread), let session = earlierSessions[thread.id], session != thread.activeSessionID else { return nil }
        return session
    }

    private func leaveChat(_ threadId: String) {
        chatAgentIds[threadId] = nil
        earlierSessions[threadId] = nil
        chatThreads.remove(threadId)
    }

    // MARK: History / find (⌘F)

    func history(_ threadId: String) -> ThreadHistory {
        if let h = histories[threadId] { return h }
        let h = ThreadHistory(threadId: threadId, api: api)
        histories[threadId] = h
        if let s = terminals.existing(.thread(threadId)) { wire(s, to: h) }
        return h
    }

    /// Typing while scrolled back jumps to live first; the wheel refreshes the position indicator, which is polled only
    /// while the terminal is on screen.
    func wire(_ session: TerminalSession, to history: ThreadHistory) {
        session.jumpToLive = { [weak history] in await history?.jumpToLive() }
        session.onShownChange = { [weak history] shown in history?.isShown = shown }
        history.isShown = session.isShown
    }

    func terminalSession(_ target: PtyTarget) -> TerminalSession {
        let s = terminals.session(for: target)
        if case .thread(let id) = target, s.jumpToLive == nil {
            wire(s, to: history(id))
            s.shouldReattach = { [weak self] in
                guard let t = self?.store.thread(id) else { return true }
                return TabExitState.of(t) == nil
            }
        }
        if case .terminal(let id) = target, s.shouldReattach == nil {
            s.shouldReattach = { [weak self] in self?.store.state.terminals.first { $0.id == id }?.exited != true }
        }
        return s
    }

    /// Find needs the thread's terminal on screen: not its chat, not a notice in the terminal's place.
    func canFind(_ t: CcxThread) -> Bool {
        if case .terminal = ThreadPaneContent.of(t) { return !showsChat(t) }
        return false
    }

    func openFind() {
        guard let t = activeThread, canFind(t) else { return }
        history(t.id).open()
    }

    func findNext(backwards: Bool) {
        guard let t = activeThread, canFind(t) else { return }
        let h = history(t.id)
        if !h.findOpen { h.open() }
        backwards ? h.previous() : h.next()
    }

    /// "Show Terminal" / Review for a question only the terminal can answer: open the tab, back to live, keyboard in.
    func showTerminal(_ threadId: String) {
        leaveChat(threadId)
        open(.thread(threadId))
        showLive(threadId)
    }

    private func showLive(_ threadId: String) {
        let h = history(threadId)
        if h.isScrolledBack { Task { await h.jumpToLive() } }
        terminals.existing(.thread(threadId))?.scrolledBack = false
        focusMain(threadId)
    }

    /// ⌃⌘↓: the next thread that waits for you, in any project, open as a tab or not. It starts from the pane in use, so
    /// pressing it again goes on to the one after. The terminal takes every answer.
    func goToNextWaiting() {
        guard let row = store.sidebar.nextWaiting(after: activeThread?.id) else { return }
        let tab = TabID.thread(row.id)
        if split == tab {
            // Already on screen: move to its pane, the split stays.
            leaveLanding()
            splitFocused = true
            leaveChat(row.id)
            showLive(row.id)
        } else {
            splitFocused = false
            if row.unmanaged { open(tab) } else { showTerminal(row.id) }
        }
    }

    func jumpToLive() {
        guard let t = activeThread, canFind(t) else { return }
        let h = history(t.id)
        Task { await h.jumpToLive() }
        terminals.existing(.thread(t.id))?.scrolledBack = false
        terminals.existing(.thread(t.id))?.view.forgetProgramSelection()
    }

    // MARK: Shell vs Claude (Q6)

    /// The thread's agent can do this (`AgentInfo.features`).
    func supports(_ feature: AgentFeature, _ thread: CcxThread) -> Bool {
        store.state.availableAgents.supports(feature, agent: thread.agent)
    }

    // MARK: Agents

    /// The agents besides Claude a new thread can have; none with a daemon that cannot start them. One that is not ready is
    /// shown with its reason.
    var otherAgents: [AgentInfo] { daemon.supports("agents.codex") ? store.state.availableAgents.others : [] }

    /// Which agent new threads of a project start with: the last one chosen there, while it is ready.
    func newThreadAgent(_ projectId: String?) -> String {
        guard let projectId, let id = newThreadAgents[projectId], otherAgents.contains(where: { $0.id == id && $0.ready }) else {
            return CodingAgent.claude
        }
        return id
    }

    func chooseAgent(_ agent: String, projectId: String) {
        newThreadAgents[projectId] = agent == CodingAgent.claude ? nil : agent
    }

    private var newThreadAgents: [String: String] = [:] {
        didSet { defaults.set(newThreadAgents, forKey: Self.stateKey("ccx.newThreadAgents", remote)) }
    }

    /// The agents that can go on with this thread's work.
    func handoffTargets(_ thread: CcxThread) -> [AgentInfo] {
        guard daemon.supports("thread.handoff"), thread.kind != .terminal, !thread.isUnmanaged, thread.openElsewhere == nil,
              thread.activeSessionID != nil, !thread.isHandingOver, supports(.handoff, thread) else { return [] }
        let agents = store.state.availableAgents
        let claude = agents.filter { $0.id == CodingAgent.claude }
        return (claude + agents.others).filter { $0.id != thread.agentId && $0.features.contains(AgentFeature.handoff.rawValue) }
    }

    /// Handoffs that failed and were closed: thread → that handoff's `at`.
    private var dismissedHandoffs: [String: Int] = [:]

    func failedHandoffToShow(_ thread: CcxThread) -> ThreadHandoff? {
        thread.failedHandoff.flatMap { dismissedHandoffs[thread.id] == $0.at ? nil : $0 }
    }

    func dismissHandoff(_ thread: CcxThread) { dismissedHandoffs[thread.id] = thread.handoff?.at }

    /// After a handoff that failed: from the agent that had the thread, as the first time.
    func retryHandoff(_ thread: CcxThread) {
        guard let handoff = thread.handoff else { return }
        Task {
            if thread.agentId == handoff.to { guard await store.undoHandoff(thread.id, to: handoff.from) else { return } }
            terminals.existing(.thread(thread.id))?.reconnectIfNeeded()
            sheet = .handoff(thread.id, to: handoff.to)
        }
    }

    func undoHandoff(_ thread: CcxThread) {
        guard let handoff = thread.handoff else { return }
        Task {
            if await store.undoHandoff(thread.id, to: handoff.from) { terminals.existing(.thread(thread.id))?.reconnectIfNeeded() }
        }
    }

    /// Exit banners closed with Not Now: thread → that exit's `lastExit.at` (a later exit shows again).
    private var dismissedExits: [String: Int] = [:]

    func exitToShow(_ thread: CcxThread) -> TabExitState? {
        if let at = thread.lastExit?.at, dismissedExits[thread.id] == at { return nil }
        return TabExitState.of(thread)
    }

    func dismissExit(_ thread: CcxThread) { dismissedExits[thread.id] = thread.lastExit?.at }

    /// Start claude in a terminal tab's shell (typed at its prompt), or reopen a claude thread.
    func startClaude(_ threadId: String, resume sessionId: String? = nil) {
        guard let t = store.thread(threadId) else { return }
        Task {
            if t.kind == .terminal {
                let fresh = t.status == .exited || t.lastExit?.what == .shell
                if fresh {
                    guard await store.resume(threadId, doing: "Couldn't restart the shell") else { return }
                    terminals.existing(.thread(threadId))?.reconnectIfNeeded()
                }
                open(.thread(threadId))
                let session = terminalSession(.thread(threadId))
                let command = sessionId.map { "claude --resume \($0)" } ?? "claude"
                let ready = await session.whenReady {}
                if !fresh, let job = await store.foregroundJob(threadId) {
                    store.toast = Toast(message: "“\(job)” is running in this terminal. Quit it first, or start Claude in a new tab.")
                } else if ready {
                    session.sendText(Self.clearLine + command + "\r")
                }
            } else {
                if await store.resume(threadId, doing: sessionId == nil ? "Couldn't start \(t.agentName)" : "Couldn't resume the conversation") {
                    terminals.existing(.thread(threadId))?.reconnectIfNeeded()
                }
                open(.thread(threadId))
            }
        }
    }

    /// ⌃E ⌃U: a half-typed command goes, wherever its cursor is.
    static let clearLine = "\u{05}\u{15}"

    /// "Don't Trust": Esc in claude's own dialog, whose default is "No, exit".
    func declineTrust(_ threadId: String) {
        guard store.thread(threadId)?.awaitingTrust == true else { return }
        // Behind the chat the terminal may not be attached yet.
        if terminals.existing(.thread(threadId))?.phase != .ready { showTerminal(threadId) }
        let session = terminalSession(.thread(threadId))
        Task {
            await session.whenReady { [weak self] in
                if self?.store.thread(threadId)?.awaitingTrust == true { session.sendText("\u{1b}") }
            }
        }
    }

    func restartShell(_ threadId: String) {
        Task {
            if await store.resume(threadId, doing: "Couldn't restart the shell") {
                terminals.existing(.thread(threadId))?.reconnectIfNeeded()
            }
        }
    }

    /// Resume / retry in a claude thread: reopen, then re-attach the view that stayed on the exit screen.
    func reopenClaude(_ threadId: String) {
        Task {
            if await store.resume(threadId, doing: "Couldn't start \(store.thread(threadId)?.agentName ?? "Claude")") {
                terminals.existing(.thread(threadId))?.reconnectIfNeeded()
            }
        }
    }

    /// A new terminal tab running `claude` (sign-in, first run).
    func openClaudeTerminal(projectId: String? = nil) {
        guard let pid = projectId ?? currentProjectId else { return }
        Task {
            if let t = await store.newThread(projectId: pid, kind: .terminal) {
                open(.thread(t.id))
                let session = terminalSession(.thread(t.id))
                await session.whenReady { session.sendText("claude\r") }
            }
        }
    }

    /// First drag in a terminal: show the selection hint once.
    func noteTerminalDrag() {
        guard !defaults.bool(forKey: "ccx.selectionHintShown") else { return }
        defaults.set(true, forKey: "ccx.selectionHintShown")
        selectionHintVisible = true
    }

    // MARK: Recovery (Q7)

    /// The recovery notice: shown once per recovery (`at`).
    var recoveryToShow: RecoveryInfo? {
        _ = recoveryDismissals
        guard let r = store.recovery, r.at > defaults.integer(forKey: "ccx.recoveryShownAt.\(scope)") else { return nil }
        guard !r.stopped.isEmpty || !r.resumable.isEmpty else { return nil }
        return r
    }

    func dismissRecovery() {
        guard let r = store.recovery else { return }
        defaults.set(r.at, forKey: "ccx.recoveryShownAt.\(scope)")
        recoveryDismissals += 1
    }

    /// Observation hook for `recoveryToShow` (defaults are not observed).
    private(set) var recoveryDismissals = 0

    // MARK: Sign-in unverified (QA P1)

    /// The note shows while the daemon could not verify claude's sign-in, until dismissed or a Claude turn ran.
    var showsSignInUnverified: Bool {
        daemon.signInUnverified && !signInNoteDismissed && !claudeHasWorked
    }

    /// Latched once a Claude turn ran in some thread (working, or its spinner line): sign-in evidently works.
    private(set) var claudeHasWorked = false

    /// Called for every store event (cheap until the note is needed).
    func noteClaudeActivity() {
        guard !claudeHasWorked, daemon.signInUnverified else { return }
        if !store.state.activities.isEmpty || store.state.threads.contains(where: { $0.status == .working }) {
            claudeHasWorked = true
        }
    }

    private(set) var signInNoteDismissed = false

    func dismissSignInUnverified() { signInNoteDismissed = true }

    /// The selected tab came on screen: it is read, and its terminal takes the keyboard.
    private func focusSelectedTerminal() {
        readShown()
        guard let sel = tabs.selected, !inboxOpen else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self, self.tabs.selected == sel, self.selectedThread.map(self.showsChat) != true else { return }
            sel.ptyTarget.flatMap(self.terminals.existing)?.focus()
        }
    }

    private func pruneTabs() {
        guard store.hasLoaded, store.isConnected else { return }
        let liveTerminals = store.membership.terminals
        for s in terminals.all {
            if case .terminal(let id) = s.target, !liveTerminals.contains(id) { terminals.close(s.target) }
        }
        let threads = Set(store.state.threads.map(\.id))
        chatDrafts.retain(only: threads)
        sidebarMarks = sidebarMarks.filter { threads.contains($0.key) }
        if dismissedExits.contains(where: { !threads.contains($0.key) }) {
            dismissedExits = dismissedExits.filter { threads.contains($0.key) }
        }
        for id in chatThreads.subtracting(threads) { leaveChat(id) }
        let lanes = Set(store.state.lanes.map(\.id))
        let before = tabs.tabs
        tabs.prune { tab in
            switch tab {
            case .thread(let id): threads.contains(id)
            case .lane(let id): lanes.contains(id)
            case .file: true
            }
        }
        for t in before where !tabs.tabs.contains(t) { closeTerminals(of: t) }
    }

    private func persistTabs() {
        if let data = try? JSONEncoder().encode(tabs) { defaults.set(data, forKey: "ccx.tabs.\(scope)") }
    }

    private static func loadTabs(defaults: UserDefaults, key: String) -> TabsModel {
        guard let data = defaults.data(forKey: key), let t = try? JSONDecoder().decode(TabsModel.self, from: data) else {
            return TabsModel()
        }
        return t
    }

    // MARK: Actions

    /// The + of the tab bar: a terminal in the home folder, in no project. An older daemon: in the current project.
    func newHomeTerminal() {
        guard daemon.supports("terminals.home") else { return newThread(.terminal) }
        Task { if let t = await store.newHomeTerminal() { open(.thread(t.id)) } }
    }

    /// `agent`: who works in it, remembered for the project; nil: the one chosen there last.
    func newThread(_ kind: NewThreadChoice, projectId: String? = nil, groupId: String? = nil, agent: String? = nil) {
        guard let pid = projectId ?? currentProjectId else {
            if kind == .terminal, daemon.supports("terminals.home") { newHomeTerminal() } else { addProject() }
            return
        }
        if let agent { chooseAgent(agent, projectId: pid) }
        let agent = kind == .terminal ? CodingAgent.claude : newThreadAgent(pid)
        if kind == .worktree, store.project(pid)?.isWorkspace == true {
            store.info(store.project(pid)?.isPlainFolder == true
                ? "Worktrees need git. After git init, add this folder again."
                : "This folder holds several repositories, so its threads run in the folder itself. For a thread with its own worktree, add the repository as its own project.")
            return
        }
        if kind == .worktree, daemon.supports("branches") {
            pendingWorktreeGroup[pid] = groupId
            sheet = .newWorktree(pid)
            return
        }
        Task {
            if let t = await store.newThread(projectId: pid, kind: kind, groupId: groupId, agent: agent == CodingAgent.claude ? nil : agent) {
                if let groupId, t.groupID != groupId { await store.moveThread(t.id, toGroup: groupId) }
                open(.thread(t.id))
            }
        }
    }

    // MARK: Groups (§10)

    /// The group the thread of the pane in use is in (the palette's group commands).
    var currentGroupId: String? {
        guard let t = activeThread else { return nil }
        return ThreadGroupingRules.root(of: t, in: store.state.threads).groupID
    }

    /// New Group (⌥⌘N, project menu): made with the next free name, then renamed in place.
    func newGroup(projectId: String? = nil) {
        guard let pid = projectId ?? currentProjectId else { return }
        Task {
            if let g = await store.createGroup(projectId: pid, name: GroupRules.nextName(projectId: pid, in: store.groups)) {
                collapsedProjects.remove(pid)
                sidebarFilter = .all
                revealGroup = g.id
                renamingGroup = g.id
            }
        }
    }

    func toggleGroup(_ id: String) {
        guard let g = store.group(id) else { return }
        Task { await store.setGroupCollapsed(id, !g.collapsed) }
    }

    /// ⌘⇧E: keyboard focus to the sidebar (arrows move, Enter opens, Delete asks).
    func focusSidebar() {
        if columnVisibility == .detailOnly { columnVisibility = .all }
        sidebarFocusRequest += 1
    }

    /// Delete Group… (menu, Delete key): asks first; the group's threads stay, ungrouped.
    func askDeleteGroup(_ groupId: String) {
        guard let g = store.group(groupId) else { return }
        let threads = store.sidebar.project(g.projectId)?.groups.first { $0.id == g.id }?.trees.reduce(0) { $0 + $1.rows.count } ?? 0
        let ok = confirmAlert(title: "Delete the group “\(g.name)”?",
                              message: threads == 0 ? "It has no threads." : "Its \(threads) thread\(threads == 1 ? "" : "s") stay\(threads == 1 ? "s" : ""), ungrouped. Nothing is stopped or deleted.",
                              button: "Delete Group")
        if ok { Task { await store.deleteGroup(g.id) } }
    }

    func toggleDone(_ projectId: String) {
        if expandedDone.contains(projectId) { expandedDone.remove(projectId) } else { expandedDone.insert(projectId) }
        defaults.set(Array(expandedDone), forKey: Self.stateKey("ccx.expandedDone", remote))
    }

    func toggleWorktrees(_ projectId: String) {
        if expandedWorktrees.contains(projectId) { expandedWorktrees.remove(projectId) } else { expandedWorktrees.insert(projectId) }
        defaults.set(Array(expandedWorktrees), forKey: Self.stateKey("ccx.expandedWorktrees", remote))
    }

    func toggleLanes(_ threadId: String) {
        if foldedLanes.contains(threadId) { foldedLanes.remove(threadId) } else { foldedLanes.insert(threadId) }
        defaults.set(Array(foldedLanes), forKey: Self.stateKey("ccx.foldedLanes", remote))
    }

    func toggleAgents(_ threadId: String) {
        if foldedAgents.contains(threadId) { foldedAgents.remove(threadId) } else { foldedAgents.insert(threadId) }
        defaults.set(Array(foldedAgents), forKey: Self.stateKey("ccx.foldedAgents", remote))
    }

    func toggleAllAgents(_ threadId: String) {
        if allAgents.contains(threadId) { allAgents.remove(threadId) } else { allAgents.insert(threadId) }
    }

    /// A click on an agent in the sidebar: its thread shows that agent, in the terminal or in the chat, whichever is open.
    /// The chat too when the terminal cannot (an older daemon, a dialog in the way).
    func openAgent(_ agentId: String, of threadId: String) {
        open(.thread(threadId))
        // It may have ended since the click: then its thread is what opens.
        guard let thread = store.thread(threadId), let agent = store.state.agent(agentId, forThread: threadId) else { return }
        guard !showsChat(thread), daemon.supports("thread.viewAgent"), supports(.viewAgent, thread) else { return showChat(thread, agent: agent) }
        terminalAgentIds[threadId] = agentId
        Task {
            do { try await api.viewAgent(threadId: threadId, agentId: agentId) } catch {
                // Clicked on meanwhile: that click decides.
                guard terminalAgentIds[threadId] == agentId else { return }
                terminalAgentIds[threadId] = nil
                if selectedTab == .thread(threadId), let agent = store.state.agent(agentId, forThread: threadId) {
                    showChat(thread, agent: agent)
                }
            }
        }
    }

    /// A click on a thread in the sidebar. On the one in front it also goes back from an agent to Claude itself.
    func openRow(_ threadId: String) {
        let inFront = selectedTab == .thread(threadId)
        open(.thread(threadId))
        guard inFront, let thread = store.thread(threadId) else { return }
        if showsChat(thread) {
            if chatAgentIds[threadId] != nil { showChat(thread) }
        } else if terminalAgentIds.removeValue(forKey: threadId) != nil {
            Task { try? await api.viewAgent(threadId: threadId, agentId: nil) }
        }
    }

    /// The agent a thread shows, as far as it was opened from here.
    func shownAgentId(_ thread: CcxThread) -> String? {
        showsChat(thread) ? chatAgent(for: thread)?.id : terminalAgentIds[thread.id]
    }

    func toggleWorktreesShown(_ projectId: String, _ shown: Bool) {
        if expandedWorktrees.contains(projectId) != shown { toggleWorktrees(projectId) }
    }

    /// A worktree no thread works in, shown in the detail (path, branch, changes) with what to open there.
    func showWorktree(_ path: String, projectId: String) {
        worktreeLanding = path
        focusedProjectId = projectId
    }

    /// Claude or a shell in a worktree no thread works in; the new thread then owns the row (the folder stays ccx's
    /// only if ccx made it).
    func openInWorktree(_ path: String, projectId: String, kind: NewThreadChoice, agent: String? = nil) {
        if let agent { chooseAgent(agent, projectId: projectId) }
        let agent = kind == .terminal ? CodingAgent.claude : newThreadAgent(projectId)
        Task {
            if let t = await store.newThread(projectId: projectId, kind: kind, inWorktree: path, agent: agent == CodingAgent.claude ? nil : agent) { open(.thread(t.id)) }
        }
    }

    func groupColor(forThread id: String) -> GroupColor? { store.threadColors[id] }

    /// `ccx://thread/<id>`, as agents write it: goes to that thread. false: another kind of link.
    func openThreadLink(_ link: URL) -> Bool {
        guard let id = ThreadLink.id(link) else { return false }
        goToThread(id)
        return true
    }

    /// The thread as something else names it: it may be deleted.
    func goToThread(_ id: String) {
        if store.thread(id) != nil {
            open(.thread(id))
        } else {
            store.toast = Toast(message: "That thread isn't there any more", kind: .info)
        }
    }

    // MARK: Markdown files

    /// A clicked link in a terminal: a Markdown file peeks over the right of the terminal, and gets its own tab next
    /// to the current one (not selected: the keyboard stays in the terminal). Relative paths are taken from the
    /// terminal's folder, then its thread's, then where Claude is now. Other text opens in VS Code. Anything else is left to
    /// the terminal (false).
    func openTerminalLink(_ link: String, from target: PtyTarget) -> Bool {
        if let url = URL(string: link), openThreadLink(url) { return true }
        guard let folders = folders(of: target) else { return false }
        if let file = MarkdownLink.file(for: link, in: folders) {
            peek(file.path)
            return true
        }
        if let file = TerminalPath.file(linked: link, folders: folders) { return showFile(file, line: CodeEditor.line(in: link)) }
        // A web address is the terminal's to open.
        guard !TerminalPath.addressForms(link).isEmpty else { return false }
        let thread: String? = switch target {
        case .thread(let id): id
        case .terminal(let id): store.state.terminals.first { $0.id == id }?.threadID
        case .lane: nil
        }
        openPath(link, ofThread: thread)
        return true
    }

    /// Where Claude works in a thread now, up to the top of its checkout (`findFolders`).
    @ObservationIgnored var workingFolders: [String: [String]] = [:]
    @ObservationIgnored var openText: (URL, Int?) -> Bool = { CodeEditor.open($0, line: $1) }
    @ObservationIgnored var showInFinder: (URL) -> Void = { NSWorkspace.shared.activateFileViewerSelecting([$0]) }

    /// Where a terminal's relative paths may start: its folder, then its thread's. nil: no such terminal, or another
    /// Mac's, whose paths are not files here (reading them over its daemon comes later).
    func folders(of target: PtyTarget) -> [String]? {
        guard !isRemote else { return nil }
        var folders: [String] = []
        switch target {
        case .thread(let id):
            if let dir = store.thread(id)?.workingDirectory { folders.append(dir) }
            folders += workingFolders[id] ?? []
        case .terminal(let id):
            guard let term = store.state.terminals.first(where: { $0.id == id }) else { return nil }
            folders.append(term.cwd)
            if let dir = store.thread(term.threadID)?.workingDirectory { folders.append(dir) }
        case .lane(let id):
            guard let lane = store.state.lanes.first(where: { $0.id == id }) else { return nil }
            folders.append(lane.worktreePath)
        }
        return folders
    }

    /// Show a file in the peek card (its tab added, not selected). Already its tab's selected: nothing to do.
    func peek(_ path: String) {
        if tabs.selected == .file(path) { return }
        tabs.add(.file(path))
        peekFile = path
        peekBehind = false
    }

    /// The card back over the terminal (its handle was clicked).
    func bringPeekForward() {
        peekBehind = false
    }

    /// The card's file, full size in its tab.
    func expandPeek() {
        guard let path = peekFile else { return }
        peekFile = nil
        open(.file(path))
    }

    /// Hide the card (its tab stays) and give the keyboard back to the terminal.
    func closePeek() {
        peekFile = nil
        focusSelectedTerminal()
    }

    /// Shown over the selected tab, unless that tab is the file itself.
    var visiblePeek: String? {
        guard let path = peekFile, tabs.selected != .file(path), split != .file(path) else { return nil }
        return path
    }

    // MARK: Child terminals drawer (§11)

    func isDrawerOpen(_ threadId: String) -> Bool { drawerOpen.contains(threadId) }

    /// The terminal shown in a thread's drawer (the remembered one if it still exists, else the first).
    func drawerTerminal(_ threadId: String) -> AuxTerminal? {
        let list = store.terminals(forThread: threadId)
        if let id = drawerSelection[threadId], let t = list.first(where: { $0.id == id }) { return t }
        return list.first
    }

    func selectDrawerTerminal(_ threadId: String, _ terminalId: String) {
        drawerSelection[threadId] = terminalId
        focusDrawer(threadId)
    }

    /// ⌃`: hidden → show (a first terminal is made when there is none) and focus it; shown and focused → hide and
    /// focus the main terminal; shown, focus elsewhere → focus it.
    func toggleDrawer() {
        guard let t = activeThread, !t.isUnmanaged else { return }
        if !drawerOpen.contains(t.id) {
            openDrawer(t.id)
        } else if drawerHasFocus(t.id) {
            drawerOpen.remove(t.id)
            focusMain(t.id)
        } else {
            focusDrawer(t.id)
        }
    }

    func openDrawer(_ threadId: String) {
        drawerOpen.insert(threadId)
        if store.terminals(forThread: threadId).isEmpty {
            newDrawerTerminal(threadId)
        } else {
            focusDrawer(threadId)
        }
    }

    func hideDrawer(_ threadId: String) {
        drawerOpen.remove(threadId)
        focusMain(threadId)
    }

    func newDrawerTerminal(_ threadId: String) {
        drawerOpen.insert(threadId)
        Task {
            if let term = await store.createTerminal(threadId: threadId) {
                drawerSelection[threadId] = term.id
                focusDrawer(threadId)
            } else if store.terminals(forThread: threadId).isEmpty {
                drawerOpen.remove(threadId)
            }
        }
    }

    /// Close = DELETE (what runs in it stops); the caller confirmed when a job was running.
    func closeDrawerTerminal(_ terminal: AuxTerminal) {
        let threadId = terminal.threadID
        let list = store.terminals(forThread: threadId)
        if drawerSelection[threadId] == terminal.id, let i = list.firstIndex(where: { $0.id == terminal.id }) {
            let next = list.indices.contains(i + 1) ? list[i + 1] : (i > 0 ? list[i - 1] : nil)
            drawerSelection[threadId] = next?.id
        }
        Task {
            if await store.deleteTerminal(terminal.id) {
                terminals.close(.terminal(terminal.id))
                if store.terminals(forThread: threadId).isEmpty { hideDrawer(threadId) }
            }
        }
    }

    func drawerHasFocus(_ threadId: String) -> Bool {
        guard let term = drawerTerminal(threadId), let s = terminals.existing(.terminal(term.id)) else { return false }
        return s.view.window?.firstResponder === s.view
    }

    func focusDrawer(_ threadId: String) {
        focusWhenShown { [weak self] in
            guard let self, let term = self.drawerTerminal(threadId) else { return nil }
            return self.terminals.existing(.terminal(term.id))
        }
    }

    func focusMain(_ tab: TabID) {
        if case .thread(let id) = tab { focusMain(id) } else { tab.ptyTarget.flatMap(terminals.existing)?.focus() }
    }

    func focusMain(_ threadId: String) {
        if let t = store.thread(threadId), showsChat(t) { return chatDraft(for: threadId).focus() }
        focusWhenShown { [weak self] in self?.terminals.existing(.thread(threadId)) }
    }

    /// Focus a terminal once SwiftUI has put it in the window (a drawer just opened is not there yet).
    private func focusWhenShown(attempt: Int = 0, _ session: @escaping @MainActor () -> TerminalSession?) {
        DispatchQueue.main.asyncAfter(deadline: .now() + (attempt == 0 ? 0 : 0.05)) { [weak self] in
            guard let self else { return }
            guard let s = session() else {
                if attempt < 10 { self.focusWhenShown(attempt: attempt + 1, session) }
                return
            }
            if s.view.window == nil {
                if attempt < 10 { self.focusWhenShown(attempt: attempt + 1, session) }
                return
            }
            s.focus()
        }
    }

    /// On another Mac the server listens there: its Tailscale address (if the server listens beyond loopback).
    func portAddress(_ port: Int) -> String { "\(remote?.host ?? "localhost"):\(port)" }

    func openPort(_ port: Int) {
        if let url = URL(string: "http://\(portAddress(port))") { NSWorkspace.shared.open(url) }
    }

    func addProject() {
        #if DEBUG
        if let path = ProcessInfo.processInfo.environment["CCX_AUTOMATION_ADD_PROJECT"] {
            Task { await addProject(path: path) }
            return
        }
        #endif
        // Another Mac's folders are not in this Mac's open panel: browse them through its daemon.
        if isRemote { return sheet = .remoteFolder }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        panel.prompt = "Add Project"
        panel.message = "Choose a folder. In a git repository, threads can have a worktree each."
        guard panel.runModal() == .OK, let url = panel.url else { return }
        Task { await addProject(path: url.path) }
    }

    func addProject(path: String) async {
        if let p = await store.addProject(path: path) {
            focusedProjectId = p.id
            // A project in Desktop/Documents/… may need the macOS folder permission: show the prompt step.
            await daemon.refreshHealth()
            // A new project offers Start Claude / Open Terminal instead of guessing.
            if store.state.threads(inProject: p.id).isEmpty { projectLanding = p.id }
        }
    }

    func fork(_ threadId: String) {
        Task { if let t = await store.fork(threadId) { open(.thread(t.id)) } }
    }

    func openLane(_ laneId: String) {
        Task { if await store.openLaneShell(laneId) { open(.lane(laneId)) } }
    }

    /// This Mac's paths only: another Mac's folder is not in this Finder.
    var canRevealInFinder: Bool { !isRemote }

    func revealInFinder(_ path: String?) {
        guard let path, canRevealInFinder else { return }
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
    }

    func toggleAgentsPanel() {
        agentsPanelOpen.toggle()
    }

    func toggleSidebar() {
        withAnimation(.easeOut(duration: 0.18)) {
            columnVisibility = columnVisibility == .detailOnly ? .all : .detailOnly
        }
    }
}
