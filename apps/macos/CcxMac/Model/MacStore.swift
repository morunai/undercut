import Foundation
import Observation

enum ConnectionState: Equatable, Sendable {
    case connecting
    case connected
    case offline(String)
}

/// Outcome of a thread delete.
enum DeleteThreadResult: Equatable, Sendable {
    case deleted
    /// The daemon refused with `branch_unmerged`: deleting anyway discards that work (the user must confirm).
    case needsForce(String)
    /// Anything else: nothing was deleted; retry the same (non-forced) request.
    case failed(String)
    /// No answer: it may be deleted, or be about to.
    case unanswered(String)
}

/// A command's outcome, shown as a toast: a failure (a sentence; ids and raw codes only under Details) or a short
/// confirmation.
struct Toast: Identifiable, Equatable {
    enum Kind: Equatable { case error, info }
    let id = UUID()
    var message: String
    var details: String?
    var kind: Kind = .error
    /// Kept work the user may want to see: the toast offers "Reveal in Finder".
    var revealPath: String?
    /// An address that is opened only once the user has read it: the toast offers "Open Link".
    var link: URL?
    /// How long it stays: long enough to read an error, or to reach its buttons.
    var seconds: Double { kind == .error || revealPath != nil || details != nil || link != nil ? 12 : 6 }

    init(message: String, details: String? = nil, kind: Kind = .error, revealPath: String? = nil) {
        self.message = message
        self.details = details
        self.kind = kind
        self.revealPath = revealPath
    }
}

/// UI-side projection of daemon state (SPEC §4.6: holds nothing that matters; rebuilt from `GET /v1/state` + the event
/// stream on every launch and reconnect) plus every command the UI sends. Commands report failures as a toast and
/// return whether they succeeded; state changes arrive through events.
@MainActor
@Observable
final class MacStore {
    /// Observed in parts: an event re-renders only the views that read what it changed.
    let state = ObservedState()
    /// Follows thread statuses, so a view that reads a turn is told by the thread it belongs to (`indicator`).
    @ObservationIgnored private(set) var activity = ActivityTracker()
    private(set) var connection: ConnectionState = .connecting
    private(set) var hasLoaded = false
    /// Bumped on every successful (re)connect (terminals reconnect, transcripts reload).
    private(set) var connectionEpoch = 0
    /// The service stopped answering (QA P1: requests hung for tens of seconds): two health checks in a row got no
    /// answer in time. Shown as "isn't responding" instead of a frozen window; cleared by the next answer.
    private(set) var serviceStalled = false
    @ObservationIgnored private var watchdog: Task<Void, Never>?
    @ObservationIgnored private var missedHealth = 0
    /// Which threads and lanes exist. Its own property (only assigned when it changes) so tab pruning can observe
    /// it: observing `state` would fire on every transcript, activity or statusline event.
    private(set) var membership = Membership()

    struct Membership: Equatable {
        var threads: Set<String> = []
        var lanes: Set<String> = []
        var terminals: Set<String> = []
    }
    /// Thread groups of every project (§10), from the snapshot and `group.*` events.
    private(set) var groups: [GroupInfo] = []
    /// The sidebar as data. Rebuilt after events that can change it and only assigned when it changed, so the
    /// sidebar does not re-render for transcript, statusline or other events (hundreds of rows stay cheap).
    private(set) var sidebar = SidebarModel()
    /// Parts of `sidebar` the tab bar and the menu bar read, each assigned only when it changed: `sidebar` itself
    /// changes with every tool call of any working thread.
    private(set) var marks: [String: ThreadMark] = [:]
    private(set) var threadColors: [String: GroupColor] = [:]
    private(set) var waitingInput = 0
    private(set) var counts = SidebarCounts()
    /// What waits for the user and what runs, across projects; kept like `sidebar`.
    private(set) var inbox = Inbox()
    /// Its items on their own, for the sidebar's button: what runs changes with every tool call.
    private(set) var inboxItems: [InboxItem] = []
    /// Thread id → what its turn is doing now ("Edit LoginStep.tsx"), from the newest tool call streamed in. Not in
    /// `sidebar`: only a row's tooltip says it, and each call would draw the whole list again.
    @ObservationIgnored private var toolHints: [String: String] = [:]
    @ObservationIgnored private var hintSignals: [String: ObservedState.Signal] = [:]
    var toast: Toast?
    /// Phones waiting for "Allow" (Q1): `pairing.requested` events and `GET /v1/pairing/pending` on connect.
    private(set) var pairingClaims: [PairingClaim] = []
    /// Bumped when the devices list may have changed (approved, revoked).
    private(set) var devicesEpoch = 0
    /// The daemon's last recovery (event or snapshot), Q7.
    private(set) var recovery: RecoveryInfo?
    /// Linked git worktrees of repo projects (snapshot `worktrees`, `project.worktrees`), by project.
    private(set) var worktrees: [String: [ProjectWorktree]] = [:]
    /// Every event after it was applied, with the thread's status before it (notifications).
    @ObservationIgnored var onEvent: (@MainActor (MacEvent, _ statusBefore: ThreadStatus?) -> Void)?
    /// After a snapshot was loaded, with the state before it (nil: the first one). Events were missed in between.
    @ObservationIgnored var onLoad: (@MainActor (DaemonState?) -> Void)?
    /// Called when the daemon answers 503 `unavailable` (e.g. waiting for macOS folder access), so the app can
    /// re-read health and show the folder-access step.
    @ObservationIgnored var onUnavailable: (@MainActor () -> Void)?
    /// The daemon refused this client's key when the state was asked for (another Mac removed this one).
    @ObservationIgnored var onUnauthorized: (@MainActor () -> Void)?
    /// The daemon has `terminals.home` (terminals of no project, moving terminals between projects).
    @ObservationIgnored var supportsHomeTerminals: @MainActor () -> Bool = { true }

    @ObservationIgnored let api: any DaemonAPI
    @ObservationIgnored private var started = false
    @ObservationIgnored private var loadedOnce = false
    @ObservationIgnored private var stopped = false
    @ObservationIgnored private var backoff: Task<Void, Never>?
    /// The connection of now, and that `wake` ended it.
    @ObservationIgnored private var link: Task<Bool, Never>?
    @ObservationIgnored private var waking = false
    /// The state is on its way, and `wake` has cut that short since one last came through.
    @ObservationIgnored private var isLoading = false
    @ObservationIgnored private var cutLoading = false
    @ObservationIgnored private let autoReconnect: Bool
    /// Chats that were opened, each observed on its own (never through `state`). They take streamed messages also while hidden,
    /// so going back to a tab shows it up to date; other transcripts are fetched when they are opened.
    @ObservationIgnored private var feeds: [TranscriptKey: TranscriptFeed] = [:]
    @ObservationIgnored private var liveReplies = LiveReplies()
    /// Last use of each feed (a counter): beyond `maxFeeds`, or above `maxHiddenMessages`, a hidden one is dropped and
    /// fetched again when it is shown.
    @ObservationIgnored private var feedUse: [TranscriptKey: Int] = [:]
    @ObservationIgnored private var feedClock = 0
    /// Chats on screen, also read by the event pump (it parses their long replies off the main actor).
    @ObservationIgnored private let shownFeeds = ShownTranscripts()
    static let maxFeeds = 24
    static let maxHiddenMessages = 2_000
    @ObservationIgnored private var loadedTranscripts: Set<TranscriptKey> = []
    /// Notes of handoffs that have not got through yet, by thread: for the next try.
    @ObservationIgnored var handoffNotes: [String: String] = [:]
    @ObservationIgnored private var loadingOlder: Set<TranscriptKey> = []
    /// Bumped by every newest-page load and every session switch: an overtaken fetch is dropped.
    @ObservationIgnored private var loadGeneration: [TranscriptKey: Int] = [:]
    /// Shortest time between two applied event batches (bursts: at most 20 window updates a second).
    @ObservationIgnored var batchInterval: Duration = .milliseconds(50)
    /// Inside `apply(batch:)`: sidebar and membership rebuilds wait for the end of the batch.
    @ObservationIgnored private var batching = false
    @ObservationIgnored private var sidebarStale = false
    @ObservationIgnored private var inboxStale = false
    @ObservationIgnored private var membershipStale = false
    /// How often the sidebar model was rebuilt (tests: once per batch).
    @ObservationIgnored private(set) var sidebarBuilds = 0

    init(api: any DaemonAPI, autoReconnect: Bool = true) {
        self.api = api
        self.autoReconnect = autoReconnect
    }

    static func reconnectDelay(attempt: Int) -> Duration {
        .seconds(min(10, 1 << min(max(attempt - 1, 0), 4)))
    }

    /// Subscribe, snapshot, drain events; reconnect with backoff.
    func run() async {
        guard !started else { return }
        started = true
        defer { started = false }
        var attempt = 0
        if autoReconnect { startWatchdog() }
        while !stopped && !Task.isCancelled {
            let link = Task { await connectOnce() }
            self.link = link
            let worked = await withTaskCancellationHandler { await link.value } onCancel: { link.cancel() }
            self.link = nil
            if worked { attempt = 0 }
            hasLoaded = true
            guard autoReconnect, !stopped, !Task.isCancelled else {
                if case .connected = connection { connection = .offline("Lost the connection to the daemon") }
                return
            }
            api.renewConnections()
            if waking {
                waking = false
                attempt = 0
                continue
            }
            if case .connected = connection { connection = .offline("Lost the connection to the daemon") }
            attempt += 1
            let delay = Self.reconnectDelay(attempt: attempt)
            let sleeper = Task<Void, Never> { try? await Task.sleep(for: delay) }
            backoff = sleeper
            await sleeper.value
            backoff = nil
            if !stopped { connection = .connecting }
        }
    }

    /// One connection until its stream ends; whether the state was loaded. The state comes once, over HTTP; the stream goes on
    /// from there.
    private func connectOnce() async -> Bool {
        isLoading = true
        defer { isLoading = false }
        do {
            let snapshot = try await api.fetchState()
            try Task.checkCancellation()
            (isLoading, cutLoading) = (false, false)
            let stream = await api.events(since: snapshot.seq)
            load(snapshot)
            connection = .connected
            connectionEpoch += 1
            hasLoaded = true
            Task { await refreshPairingClaims() }
            await drain(stream)
            return true
        } catch {
            if !waking, !Task.isCancelled { connection = .offline(error.localizedDescription) }
            if (error as? DaemonClientError)?.status == 401 { onUnauthorized?() }
            return false
        }
    }

    /// The network changed or this Mac woke up: a connection to another Mac may be dead without saying so. Connects afresh
    /// now; the window shows it only when that fails.
    func wake() {
        guard started, !stopped else { return }
        if let backoff {
            backoff.cancel()
        } else if let link {
            // A load is cut once only: where a VPN keeps changing the network none would ever end. A dead one times out.
            if isLoading {
                guard !cutLoading else { return }
                cutLoading = true
            }
            waking = true
            link.cancel()
        }
    }

    /// Applies the event stream in batches (`EventBatches`), with one sidebar rebuild and one window update each.
    func drain(_ stream: AsyncStream<MacEvent>) async {
        await EventBatches.drain(stream, interval: { batchInterval }, prepare: { [shownFeeds] event in
            if case .daemon(.transcriptAppended(let threadId, let agentId, let messages, _)) = event,
               shownFeeds.contains(TranscriptKey(threadId: threadId, agentId: agentId)) {
                MarkdownCache.prepare(messages)
            }
        }, apply: { apply(batch: $0) })
    }

    /// Several events as one change: the sidebar and membership are rebuilt once at the end. Order is kept (an
    /// update followed by a delete of the same thread ends deleted); daemon events before a snapshot are dropped.
    func apply(batch events: [MacEvent], now: Date = .now) {
        guard !events.isEmpty else { return }
        batching = true
        for event in Self.coalesced(events) { apply(event, now: now) }
        batching = false
        if membershipStale { updateMembership() }
        if sidebarStale { refreshSidebar() }
        if inboxStale { refreshInbox() }
    }

    /// A `snapshot` holds the daemon state every earlier daemon event led to, so those are not replayed. Mac-only
    /// events (pairing, devices, groups, worktrees) are not in it and keep their place.
    nonisolated static func coalesced(_ events: [MacEvent]) -> [MacEvent] {
        guard let last = events.lastIndex(where: { if case .daemon(.snapshot) = $0 { true } else { false } }) else { return events }
        return events.enumerated().compactMap { i, e in
            if i < last, case .daemon = e { return nil }
            return e
        }
    }

    /// Fetch the whole state again (after a failed job: some of it already happened).
    func reconcile() async {
        if let snapshot = try? await api.fetchState() { load(snapshot) }
    }

    func stop() {
        stopped = true
        backoff?.cancel()
        watchdog?.cancel()
    }

    // MARK: Service watchdog

    /// Health every `interval`; `timeout` without an answer is a miss, two misses mark the service stalled.
    func startWatchdog(interval: Duration = .seconds(10), timeout: Duration = .seconds(5)) {
        guard watchdog == nil else { return }
        watchdog = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                guard let self, !self.stopped else { return }
                await self.checkHealth(timeout: timeout)
            }
        }
    }

    #if DEBUG
    func debugMarkStalled() { serviceStalled = true }
    /// Screenshot aid: a running removal job for a project.
    func debugShowJob(_ job: Job?, projectId: String) { projectJobs[projectId] = job }
    #endif

    func checkHealth(timeout: Duration = .seconds(5)) async {
        let api = self.api
        let ok = await Self.answers(within: timeout) { _ = try await api.health() }
        if ok {
            missedHealth = 0
            if serviceStalled { serviceStalled = false }
        } else {
            missedHealth += 1
            if missedHealth >= 2, !serviceStalled { serviceStalled = true }
        }
    }

    /// Whether `work` finishes without error within `timeout` (a hung request counts as no answer; it is left to
    /// finish or time out on its own).
    nonisolated static func answers(within timeout: Duration, _ work: @escaping @Sendable () async throws -> Void) async -> Bool {
        await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            let once = ResumeOnce(c)
            Task {
                do { try await work(); once.resume(true) } catch { once.resume(false) }
            }
            Task {
                try? await Task.sleep(for: timeout)
                once.resume(false)
            }
        }
    }

    /// Cut a reconnect wait short.
    func retryNow() {
        backoff?.cancel()
    }

    var isConnected: Bool { connection == .connected }

    /// Disconnected after the first load, between attempts and during one: the banner must not come and go with each retry.
    var isReconnecting: Bool { hasLoaded && !isConnected }

    // MARK: Reducer

    func load(_ snapshot: StateSnapshot) {
        let before = loadedOnce ? state.current : nil
        loadedOnce = true
        state.load(snapshot)
        forgetLiveReplies()
        if let r = snapshot.recovery, (recovery?.at ?? 0) < r.at { recovery = r }
        worktrees = Dictionary(grouping: snapshot.worktrees ?? [], by: \.projectID)
        groups = (snapshot.groups ?? []).map(GroupInfo.init)
        activity.seed(threads: state.current.threads)
        loadedTranscripts.removeAll()
        updateMembership()
        refreshSidebar()
        onLoad?(before)
    }

    private func updateMembership() {
        if batching { membershipStale = true; return }
        membershipStale = false
        let m = Membership(threads: Set(state.current.threads.map(\.id)), lanes: Set(state.current.lanes.map(\.id)),
                           terminals: Set(state.current.terminals.map(\.id)))
        if m != membership { membership = m }
    }

    /// Rebuild the sidebar model; assigned only when something it shows changed.
    func refreshSidebar() {
        if batching { sidebarStale = true; return }
        sidebarStale = false
        sidebarBuilds += 1
        refreshInbox()
        let next = SidebarModel.build(state: state.current, groups: groups, worktrees: worktrees)
        if next != sidebar {
            sidebar = next
            if next.marks != marks { marks = next.marks }
            if next.threadColors != threadColors { threadColors = next.threadColors }
            if next.counts.input != waitingInput { waitingInput = next.counts.input }
            if next.counts != counts { counts = next.counts }
            if TerminalSession.perfProbe {
                let rows = next.projects.reduce(0) { n, p in
                    n + (p.groups.flatMap(\.trees) + p.ungrouped + p.done).reduce(0) { $0 + $1.rows.count }
                }
                print("SIDEBAR rows=\(rows) ms=\(Int(Date().timeIntervalSince1970 * 1000))")
                fflush(stdout)
            }
        }
    }

    private func refreshInbox() {
        if batching { inboxStale = true; return }
        inboxStale = false
        let next = Inbox.build(state.current, hints: toolHints)
        guard next != inbox else { return }
        inbox = next
        if next.items != inboxItems { inboxItems = next.items }
    }

    /// What a working thread's turn does now, as far as its messages say.
    func toolHint(_ threadId: String) -> String? {
        let signal = hintSignals[threadId] ?? ObservedState.Signal()
        hintSignals[threadId] = signal
        _ = signal.changes
        return toolHints[threadId]
    }

    private func setToolHint(_ hint: String?, _ threadId: String) {
        toolHints[threadId] = hint
        hintSignals[threadId]?.bump()
        if hint == nil { hintSignals[threadId] = nil }
    }

    /// Whether an event can change what the sidebar shows.
    static func affectsSidebar(_ e: DaemonEvent) -> Bool {
        switch e {
        case .statusline, .sessionUpserted, .transcriptAppended, .transcriptPartial, .recovery, .deviceRevoked, .terminalUpserted, .terminalRemoved,
             .threadWaits: false
        default: true
        }
    }

    /// Pairing / device / recovery events here; everything else through the shared reducer.
    func apply(_ event: MacEvent, now: Date = .now) {
        switch event {
        case .daemon(let e):
            let before = Self.threadId(of: e).flatMap { state.current.thread($0)?.status }
            apply(e, now: now)
            onEvent?(event, before)
            return
        case .pairingRequested(let claim):
            if claim.status == .pending {
                pairingClaims.removeAll { $0.id == claim.id }
                pairingClaims.append(claim)
            }
        case .pairingResolved(let claim, _):
            pairingClaims.removeAll { $0.id == claim.id }
            devicesEpoch += 1
        case .deviceRevoked:
            devicesEpoch += 1
        case .recovery(let r):
            recovery = r
        case .projectWorktrees(let pid, let list):
            worktrees[pid] = list
            refreshSidebar()
        case .groupUpserted(let g):
            if let i = groups.firstIndex(where: { $0.id == g.id }) { groups[i] = g } else { groups.append(g) }
            refreshSidebar()
        case .groupRemoved(let id, _):
            groups.removeAll { $0.id == id }
            refreshSidebar()
        }
        onEvent?(event, nil)
    }

    private static func threadId(of e: DaemonEvent) -> String? {
        switch e {
        case .threadStatus(let id, _): id
        case .threadUpserted(let t): t.id
        case .permission(let p): p.threadID
        default: nil
        }
    }

    /// A linked worktree of any project, by its folder.
    func worktree(at path: String) -> ProjectWorktree? {
        for list in worktrees.values { if let w = list.first(where: { $0.path == path }) { return w } }
        return nil
    }

    /// Worktrees of a project that no thread works in (made outside ccx, or left behind): "Open Terminal Here".
    func idleWorktrees(projectId: String) -> [ProjectWorktree] {
        (worktrees[projectId] ?? []).filter { $0.threadIDS.isEmpty }
    }

    func newThread(projectId: String, kind: NewThreadChoice, inWorktree path: String, agent: String? = nil) async -> CcxThread? {
        do {
            let t = try await api.createThread(projectId: projectId, kind: kind, inWorktree: path, agent: agent)
            apply(.threadUpserted(t))
            return t
        } catch {
            report(error, doing: "Couldn't open a thread in that worktree", unanswered: Self.newThreadLook)
            return nil
        }
    }

    func refreshPairingClaims() async {
        guard let claims = try? await api.pendingPairingClaims() else { return }
        let known = Set(pairingClaims.map(\.id))
        pairingClaims = claims.filter { $0.status == .pending }
        // They asked while this app was closed or disconnected: the same as an event now.
        for claim in pairingClaims where !known.contains(claim.id) { onEvent?(.pairingRequested(claim), nil) }
    }

    /// Approve / deny a phone; the claim disappears either way (the `pairing.resolved` event confirms it).
    func decidePairing(_ claimId: String, approve: Bool) async -> PairingDecisionResponse? {
        do {
            let r = try await api.decidePairing(claimId: claimId, approve: approve)
            pairingClaims.removeAll { $0.id == claimId }
            devicesEpoch += 1
            return r
        } catch {
            pairingClaims.removeAll { $0.id == claimId }
            report(error, doing: approve ? "Couldn't allow the device" : "Couldn't deny the device")
            return nil
        }
    }

    func noteDevicesChanged() { devicesEpoch += 1 }

    func apply(_ event: DaemonEvent, now: Date = .now) {
        if case .transcriptAppended(let threadId, let agentId, let messages, let sessionId) = event {
            return append(messages, to: TranscriptKey(threadId: threadId, agentId: agentId), sessionId: sessionId)
        }
        if case .transcriptGap(let key) = event {
            // What was left out is on the newest page: a chat on screen fetches it now, another one when it is shown.
            loadedTranscripts.remove(key)
            if shownFeeds.contains(key) { Task { await loadTranscript(key) } }
            return
        }
        if case .transcriptPartial(let part) = event {
            // Also for a chat that is not open: opened halfway, it shows all of the text.
            let reply = liveReplies.take(part)
            feeds[TranscriptKey(threadId: part.threadId, agentId: nil)]?.show(live: reply)
            return
        }
        followLiveReplies(event)
        var refreshes = Self.affectsSidebar(event)
        switch event {
        case .threadStatus(let id, let status):
            activity.observe(threadId: id, from: state.current.thread(id)?.status, to: status, at: now)
        case .threadUpserted(let t):
            activity.observe(threadId: t.id, from: state.current.thread(t.id)?.status, to: t.status, at: now)
        case .threadRemoved(let id):
            activity.forget(id)
            setToolHint(nil, id)
            dropFeeds { $0.threadId == id }
        case .projectRemoved(let id):
            let gone = Set(state.current.threads(inProject: id).map(\.id))
            dropFeeds { gone.contains($0.threadId) }
            groups.removeAll { $0.projectId == id }
        case .threadActivity(let id, let next):
            // Its clock and token count move every second; the sidebar shows neither.
            let held = state.current.activities[id]
            refreshes = held?.state != next?.state || held?.verb != next?.verb || held?.startedAt != next?.startedAt
        case .agentUpserted(let next):
            // What a running agent does moves every other second, for each of them; neither the sidebar nor the inbox shows it.
            if let held = state.current.agents.first(where: { $0.id == next.id }), held.doing != next.doing {
                refreshes = held.status != next.status || held.label != next.label || held.startedAt != next.startedAt
                    || held.endedAt != next.endedAt || held.turnEndedAt != next.turnEndedAt || held.threadID != next.threadID
                    || held.agentID != next.agentID || held.parentAgentID != next.parentAgentID
            }
        case .jobUpdated(let job):
            // Only removals this app follows (it started them); the follower polls as well.
            if let pid = job.projectID, let current = projectJobs[pid], current.id == job.id, job.updatedAt >= current.updatedAt {
                projectJobs[pid] = job
            }
        default:
            break
        }
        let before: CcxThread? = if case .threadUpserted(let t) = event { state.current.thread(t.id) } else { nil }
        state.apply(event, now: now)
        if case .snapshot = event { activity.seed(threads: state.current.threads) }
        if case .threadUpserted(let t) = event {
            let key = TranscriptKey(threadId: t.id, agentId: nil)
            if t.handoff?.state == "done" { handoffNotes[t.id] = nil }
            if let active = t.activeSessionID, !active.isEmpty {
                if let held = feeds[key]?.sessionId {
                    if held != active { switchSession(key, to: active) }
                } else if t.handoff != nil || before?.handoff != nil, before?.activeSessionID != active || !loadedTranscripts.contains(key) {
                    // Emptied by a handoff, or opened while the new agent had no conversation: there is one (again).
                    loadedTranscripts.remove(key)
                    if shownFeeds.contains(key) { Task { await loadTranscript(key) } }
                }
            } else if let before, before.agentId != t.agentId, let feed = feeds[key] {
                // Handed over, and the new agent has no session yet: what is held is the other one's conversation.
                feed.reset()
                feed.load = .loaded
                loadGeneration[key, default: 0] += 1
                loadedTranscripts.remove(key)
            }
        }
        switch event {
        case .snapshot, .projectRemoved, .threadUpserted, .threadRemoved, .laneUpserted, .laneRemoved, .laneConflict,
             .terminalUpserted, .terminalRemoved:
            updateMembership()
        default:
            break
        }
        if refreshes { refreshSidebar() }
    }

    /// Events may have been lost on the way to this snapshot: what is being written shows again with its next message.
    private func forgetLiveReplies() {
        liveReplies.forgetAll()
        for (key, feed) in feeds {
            feed.show(live: nil)
            // Its turn may have ended meanwhile, without an event.
            if key.agentId == nil { settleQueue(key.threadId) }
        }
    }

    /// Prompts still shown as queued once the turn is over: their messages may be on the way, then they are gone.
    private func settleQueue(_ threadId: String) {
        guard let feed = feeds[TranscriptKey(threadId: threadId, agentId: nil)], !feed.queued.isEmpty else { return }
        Task { [weak self, weak feed] in
            try? await Task.sleep(for: .seconds(3))
            if let status = self?.state.current.thread(threadId)?.status, status == .working || status == .needsInput { return }
            feed?.clearQueue()
        }
    }

    /// Replies still being written end with their turn, their thread, or a snapshot (events before it may be lost).
    private func followLiveReplies(_ event: DaemonEvent) {
        switch event {
        case .threadStatus(let id, let status) where status != .working && status != .needsInput:
            liveReplies.turnEnded(id)
            settleQueue(id)
            if liveReplies[id] == nil { feeds[TranscriptKey(threadId: id, agentId: nil)]?.show(live: nil) }
        case .threadRemoved(let id): liveReplies.forget(id)
        case .snapshot: forgetLiveReplies()
        default: break
        }
    }

    /// Streamed messages: the thread's tool hint, and its chat if that was opened.
    private func append(_ messages: [TranscriptMessage], to key: TranscriptKey, sessionId: String?) {
        let feed = feeds[key]
        defer {
            if key.agentId == nil, liveReplies.ended(by: messages, in: key.threadId) { feed?.show(live: nil) }
        }
        // The last words of an agent whose work was handed over: they are in the earlier conversation.
        if let sessionId, let thread = state.current.thread(key.threadId), thread.handoff?.sessionID == sessionId,
           thread.activeSessionID != sessionId { return }
        if key.agentId == nil, let sessionId, let held = feed?.sessionId, held != sessionId {
            // Another session of this thread: the new active one (`/clear`), else an old one still written to.
            let active = state.current.thread(key.threadId)?.activeSessionID
            guard active == nil || active == sessionId else { return }
            switchSession(key, to: sessionId)
        }
        // After a reconnect a hidden chat may miss messages: it takes no more until it is shown and has its newest page.
        if let feed, loadedTranscripts.contains(key) || shownFeeds.contains(key) {
            feed.append(messages)
            if feed.messages.count > Self.maxHiddenMessages, !shownFeeds.contains(key) { dropFeeds { $0 == key } }
        }
        let tid = key.threadId
        if key.agentId == nil, let hint = Self.toolHint(messages), toolHints[tid] != hint {
            setToolHint(hint, tid)
            if state.current.thread(tid)?.status == .working || state.current.activities[tid]?.state == .working { refreshInbox() }
        }
    }

    /// "Edit LoginStep.tsx" from the newest tool call among streamed messages.
    static func toolHint(_ messages: [TranscriptMessage]) -> String? {
        guard let m = messages.last(where: { $0.kind == .toolUse }), let name = m.name else { return nil }
        let detail = ToolSummary.summary(toolName: name, input: m.inputValue)
        let short: String
        switch name {
        case "Read", "Write", "Edit", "MultiEdit", "NotebookEdit": short = (detail as NSString).lastPathComponent
        default: short = detail
        }
        let line = short.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? short
        return line.isEmpty ? name : "\(name) \(line)"
    }

    // MARK: Queries

    func thread(_ id: String) -> CcxThread? { state.thread(id) }
    func project(_ id: String) -> Project? { state.project(id) }
    func isTerminalThread(_ t: CcxThread) -> Bool { t.kind == .terminal }

    /// A terminal thread with no claude running in it: show it as a plain shell.
    func isPlainShell(_ t: CcxThread) -> Bool { t.kind == .terminal && t.claudeRunning != true }

    /// What the thread's agent last reported. A figure from before a handoff is the other agent's: its model, its context.
    func statusline(_ threadId: String) -> Statusline? {
        guard let line = state.statusline(threadId) else { return nil }
        if let handoff = state.thread(threadId)?.handoff, line.updatedAt < handoff.at { return nil }
        return line
    }
    func openElsewhere(_ threadId: String) -> OpenElsewhere? { state.thread(threadId)?.openElsewhere }

    func indicator(for t: CcxThread, now: Date) -> WorkingIndicator? {
        if isPlainShell(t) && t.status != .working { return nil }
        _ = state.thread(t.id)  // `activity` changes with it
        return WorkingIndicator.make(thread: t, activity: state.activity(t.id), local: activity.turns[t.id], now: now)
    }

    /// Projects: pinned first, then by name. Without the terminals of no project.
    var sortedProjects: [Project] {
        state.projects.filter { !$0.isHome }.sorted { a, b in
            if a.pinned != b.pinned { return a.pinned }
            return a.name.localizedStandardCompare(b.name) == .orderedAscending
        }
    }

    func treeRows(projectId: String) -> [ThreadTreeRow] {
        ThreadTree.rows(for: state.threads(inProject: projectId))
    }

    func workingCount(projectId: String) -> Int {
        state.threads(inProject: projectId).count { $0.status == .working }
    }

    func needsInputCount(projectId: String) -> Int {
        state.threads(inProject: projectId).count { $0.status == .needsInput }
    }

    func runningAgents(threadId: String) -> [Agent] {
        state.liveAgents(forThread: threadId)
    }

    // MARK: Chats

    /// The chat model of one transcript (created empty on first use; `loadTranscript` fills it).
    func feed(_ key: TranscriptKey) -> TranscriptFeed {
        feedClock += 1
        feedUse[key] = feedClock
        if let feed = feeds[key] { return feed }
        let feed = TranscriptFeed(turnActions: false)
        if key.agentId == nil, key.sessionId == nil { feed.show(live: liveReplies[key.threadId]) }
        feeds[key] = feed
        evictFeeds(keeping: key)
        return feed
    }

    /// Chats held in memory (tests).
    var heldFeeds: Set<TranscriptKey> { Set(feeds.keys) }

    /// A view showing this transcript appeared / went away.
    func transcriptShown(_ key: TranscriptKey) { shownFeeds.add(key) }
    func transcriptHidden(_ key: TranscriptKey) { shownFeeds.remove(key) }

    private func evictFeeds(keeping key: TranscriptKey) {
        while feeds.count > Self.maxFeeds,
              let oldest = feedUse.filter({ $0.key != key && !shownFeeds.contains($0.key) }).min(by: { $0.value < $1.value })?.key {
            dropFeeds { $0 == oldest }
        }
    }

    private func dropFeeds(where gone: (TranscriptKey) -> Bool) {
        for key in feeds.keys where gone(key) {
            feeds[key] = nil
            feedUse[key] = nil
            loadedTranscripts.remove(key)
            loadGeneration[key, default: 0] += 1
        }
    }

    func transcript(threadId: String, agentId: String?) -> [TranscriptMessage] {
        feeds[TranscriptKey(threadId: threadId, agentId: agentId)]?.messages ?? []
    }

    /// The newest page, merged with older pages and streamed messages already held; a page from another session
    /// replaces what is held. Only messages held when the fetch started can connect older history to the page (a
    /// message streamed in meanwhile may be on the page across a gap). A completion that a newer load, a session
    /// switch or an eviction overtook is dropped. False when the fetch failed.
    @discardableResult
    func loadTranscript(threadId: String, agentId: String?) async -> Bool {
        await loadTranscript(TranscriptKey(threadId: threadId, agentId: agentId))
    }

    @discardableResult
    func loadTranscript(_ key: TranscriptKey) async -> Bool {
        guard !loadedTranscripts.contains(key) else { return true }
        loadedTranscripts.insert(key)
        loadGeneration[key, default: 0] += 1
        let generation = loadGeneration[key]
        let feed = feed(key)
        feed.load = .loading
        let heldAtStart = Set(feed.messages.map(\.uuid))
        do {
            let page = try await api.fetchTranscript(threadId: key.threadId, agentId: key.agentId, cursor: nil, sessionId: key.sessionId)
            await MarkdownCache.prepareOffMain(page.messages)
            guard loadGeneration[key] == generation else { return true }
            feed.merge(page: page, heldAtStart: heldAtStart)
            feed.load = .loaded
            return true
        } catch {
            guard loadGeneration[key] == generation else { return true }
            loadedTranscripts.remove(key)
            feed.load = .failed
            return false
        }
    }

    /// The thread's active session changed: keep only that session's messages, drop a fetch still running for the
    /// old one, and load the new session's newest page.
    private func switchSession(_ key: TranscriptKey, to session: String) {
        feeds[key]?.switchSession(to: session)
        loadGeneration[key, default: 0] += 1
        loadedTranscripts.remove(key)
        Task { await loadTranscript(key) }
    }

    func hasOlderTranscript(threadId: String, agentId: String?) -> Bool {
        feeds[TranscriptKey(threadId: threadId, agentId: agentId)]?.hasOlder ?? false
    }

    /// The page before what is held. A cursor the daemon no longer accepts (400: the chain changed) reloads.
    func loadOlderTranscript(threadId: String, agentId: String?) async {
        await loadOlderTranscript(TranscriptKey(threadId: threadId, agentId: agentId))
    }

    func loadOlderTranscript(_ key: TranscriptKey) async {
        guard let feed = feeds[key], let cursor = feed.olderCursor, !loadingOlder.contains(key) else { return }
        loadingOlder.insert(key)
        defer { loadingOlder.remove(key) }
        do {
            let page = try await api.fetchTranscript(threadId: key.threadId, agentId: key.agentId, cursor: cursor, sessionId: key.sessionId)
            await MarkdownCache.prepareOffMain(page.messages)
            guard feeds[key] === feed, feed.olderCursor == cursor,
                  page.sessionID.isEmpty || feed.sessionId.map({ $0 == page.sessionID }) ?? true else { return }
            feed.prepend(page: page)
        } catch let DaemonClientError.http(status, _, _) where status == 400 {
            feed.reset()
            loadedTranscripts.remove(key)
            await loadTranscript(key)
        } catch {
            report(error, doing: "Couldn't load earlier messages")
        }
    }

    // MARK: Commands

    @discardableResult
    func run(_ what: String, unanswered look: String? = nil, _ body: () async throws -> Void) async -> Bool {
        do {
            try await body()
            return true
        } catch {
            report(error, doing: what, unanswered: look)
            return false
        }
    }

    /// Where a thread turns up whose request was not answered in time.
    static let newThreadLook = "The thread appears in the sidebar when it's ready."

    /// A failure as a sentence the user can act on; ids and status codes go under Details. `unanswered`: where to look
    /// before trying again, for a request that may have worked although no answer came.
    func report(_ error: any Error, doing what: String, unanswered look: String? = nil) {
        let human = ErrorText.humanize(error)
        toast = Toast(message: look.flatMap { ErrorText.unanswered(error, $0) } ?? "\(what). \(human.sentence)", details: human.details)
        noteUnavailable(error)
        if Self.isOutOfTerminals(error) {
            // The daemon's own sentence says what to do; add how many shells ccx holds (health counts them).
            let api = self.api, shown = toast?.id
            Task { [weak self] in
                guard let n = (try? await api.health())?.shells, let self, let t = self.toast, t.id == shown else { return }
                self.toast = Toast(message: "\(t.message) \(Brand.name) has \(n) shell\(n == 1 ? "" : "s") open.", details: t.details)
            }
        }
    }

    /// 503 "the Mac has no free terminal left" (tmux could not fork a pty).
    nonisolated static func isOutOfTerminals(_ error: any Error) -> Bool {
        guard case DaemonClientError.http(503, _, let message?) = error else { return false }
        return message.contains("no free terminal")
    }

    func info(_ message: String, revealPath: String? = nil) {
        toast = Toast(message: message, kind: .info, revealPath: revealPath)
    }

    private func noteUnavailable(_ error: any Error) {
        if case DaemonClientError.http(503, _, _) = error { onUnavailable?() }
    }

    /// How often, and for how long, adding a project is tried again while macOS asks about its folder.
    var folderPromptWait: (retry: Duration, limit: Duration) = (.seconds(1), .seconds(90))

    func addProject(path: String) async -> Project? {
        var project: Project?
        var waiting: UUID?
        let deadline = ContinuousClock.now + folderPromptWait.limit
        await run("Couldn't add the project") {
            while project == nil {
                do {
                    let p = try await api.createProject(path: path, name: nil)
                    apply(.projectUpserted(p))
                    project = p
                } catch let DaemonClientError.http(503, _, message?)
                    where message.contains("waiting for access") && ContinuousClock.now < deadline {
                    // In Desktop, Documents and the like macOS asks first: it goes on by itself once that is answered.
                    if waiting == nil {
                        info("Waiting for access to the folder. Answer the macOS prompt.")
                        waiting = toast?.id
                    }
                    try await Task.sleep(for: folderPromptWait.retry)
                }
            }
        }
        if project != nil, let waiting, toast?.id == waiting { toast = nil }
        return project
    }

    func renameProject(_ id: String, to name: String) async -> Bool {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return await run("Couldn't rename the project") { try await api.renameProject(id: id, name: trimmed) }
    }

    /// The receipt (what was kept on disk), or the daemon's refusal as a sentence.
    /// Running project removals (202 + job), by project id: the sheet shows their progress.
    private(set) var projectJobs: [String: Job] = [:]
    /// How often a followed job is polled (tests shorten it).
    @ObservationIgnored var jobPollInterval: Duration = .seconds(1)

    /// A large project is removed by a daemon job (QA P1: the answer never came): its progress shows in
    /// `projectJobs` until it ends; then the receipt (`job.result`), or on failure the state is fetched again
    /// (what was removed stays removed) before the sheet offers Retry.
    func deleteProject(_ id: String, force: Bool) async -> Result<DeleteProjectResponse?, DeleteFailure> {
        do {
            switch try await api.deleteProject(id: id, force: force) {
            case .done(let r):
                apply(.projectRemoved(id: id))
                return .success(r)
            case .job(let job):
                projectJobs[id] = job
                defer { projectJobs[id] = nil }
                let api = self.api
                let final = await JobFollower.follow(job, interval: jobPollInterval,
                                                     fetch: { try await api.job(id: $0) },
                                                     latest: { [weak self] in self?.projectJobs[id] },
                                                     update: { [weak self] in self?.projectJobs[id] = $0 })
                switch final.state {
                case .succeeded:
                    apply(.projectRemoved(id: id))
                    return .success(final.result)
                case .failed:
                    await reconcile()
                    return .failure(DeleteFailure(sentence: final.failureText, details: final.error?.message))
                case .running:
                    return .failure(DeleteFailure(sentence: "The removal is still running on your Mac. Its result appears here when it ends; check again in a moment.",
                                                  details: final.id))
                }
            }
        } catch let DaemonClientError.http(status, _, message) where status == 409 {
            return .failure(DeleteFailure(sentence: ErrorText.humanize(message ?? "The project still has running threads.").sentence,
                                          details: message))
        } catch {
            let h = ErrorText.humanize(error)
            return .failure(DeleteFailure(sentence: ErrorText.unanswered(error, "The project leaves the sidebar when it's removed.") ?? h.sentence,
                                          details: h.details))
        }
    }

    func newThread(projectId: String, kind: NewThreadChoice, title: String? = nil, groupId: String? = nil, agent: String? = nil) async -> CcxThread? {
        do {
            // No title: the daemon names it ("Terminal", the foreground job, the first prompt) until the user renames it.
            let t = try await api.createThread(projectId: projectId, kind: kind, title: title, groupId: groupId, agent: agent)
            apply(.threadUpserted(t))
            return t
        } catch let DaemonClientError.http(400, _, message?) where kind == .terminal && message.contains("kind") {
            toast = Toast(message: "This \(Brand.name) background service can't open plain terminals yet. Update it in Settings → Background Service, or start a Claude thread (⌘N).")
        } catch {
            report(error, doing: "Couldn't create the \(kind == .terminal ? "terminal" : "thread")", unanswered: Self.newThreadLook)
        }
        return nil
    }

    /// A terminal in the home folder, in no project.
    func newHomeTerminal() async -> CcxThread? {
        do {
            let t = try await api.createHomeTerminal()
            apply(.threadUpserted(t))
            return t
        } catch {
            report(error, doing: "Couldn't create the terminal", unanswered: Self.newThreadLook)
        }
        return nil
    }

    /// The daemon can move this terminal to `projectId` (nil: out of every project).
    func canMoveTerminal(_ id: String, toProject projectId: String?) -> Bool {
        guard supportsHomeTerminals(), let t = state.thread(id), TerminalMoving.canMove(t, in: state.threads) else { return false }
        if let projectId { return projectId != t.projectID && state.project(projectId) != nil }
        return state.project(t.projectID)?.isHome != true
    }

    @discardableResult
    func moveTerminal(_ id: String, toProject projectId: String?, group groupId: String? = nil) async -> Bool {
        guard canMoveTerminal(id, toProject: projectId) else { return false }
        return await run("Couldn't move the terminal") {
            if let t = try await api.moveTerminal(threadId: id, projectId: projectId, groupId: groupId) { apply(.threadUpserted(t)) }
            refreshSidebar()
        }
    }

    /// What a thread dropped on a project's header does: into the project from another one; in its own project out of
    /// its group, or to the top level. False: nothing to do.
    func dropThread(_ id: String, onProject projectId: String) -> Bool {
        guard let t = state.thread(id) else { return false }
        if t.projectID != projectId {
            let target = state.project(projectId)?.isHome == true ? nil : projectId
            guard canMoveTerminal(id, toProject: target) else { return false }
            Task { await moveTerminal(id, toProject: target) }
        } else if ThreadNesting.isNested(t, in: state.threads) {
            Task { await moveThread(id, under: nil) }
        } else if t.groupID != nil {
            Task { await moveThread(id, toGroup: nil) }
        } else {
            return false
        }
        return true
    }

    func dropThread(_ id: String, onRow row: SidebarRow) -> Bool {
        if let t = state.thread(id), t.projectID != row.projectId {
            return dropThread(id, onGroup: row.groupId, inProject: row.projectId)
        }
        guard canNest(id, under: row.id) else { return false }
        Task { await moveThread(id, under: row.id) }
        return true
    }

    func dropThread(_ id: String, onGroup groupId: String?, inProject projectId: String) -> Bool {
        guard let t = state.thread(id) else { return false }
        if t.projectID == projectId {
            Task { await moveThread(id, toGroup: groupId) }
        } else {
            // The place of terminals without a project is an ordinary project to the daemon, groups included.
            guard canMoveTerminal(id, toProject: projectId) else { return false }
            Task { await moveTerminal(id, toProject: projectId, group: groupId) }
        }
        return true
    }

    func renameThread(_ id: String, to title: String) async -> Bool {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return await run("Couldn't rename the thread") { try await api.updateThread(id: id, patch: ThreadPatch(title: trimmed)) }
    }

    /// Nest `id` under `parent` (`nil`: top level). Checked here first with the daemon's rules, so a drop on an
    /// invalid target does nothing.
    @discardableResult
    func moveThread(_ id: String, under parent: String?) async -> Bool {
        guard let t = state.thread(id) else { return false }
        if let parent {
            guard let p = state.thread(parent), ThreadNesting.canNest(t, under: p, in: state.threads),
                  t.parentThreadID != parent else { return false }
        } else if !ThreadNesting.isNested(t, in: state.threads) && t.parentThreadID == nil {
            return false
        }
        return await run(parent == nil ? "Couldn't move the thread to the top level" : "Couldn't nest the thread") {
            if let updated = try await api.moveThread(id: id, parentThreadId: parent) { apply(.threadUpserted(updated)) }
        }
    }

    func canNest(_ id: String, under parent: String) -> Bool {
        guard let t = state.thread(id), let p = state.thread(parent) else { return false }
        return ThreadNesting.canNest(t, under: p, in: state.threads) && t.parentThreadID != parent
    }

    func forkedFromHint(_ t: CcxThread) -> String? { state.forkedFromHint(t) }

    /// The user's choice of icon, or nil for the automatic one.
    func setIcon(_ id: String, _ kind: WorkKind?) async {
        await run("Couldn't change the icon") { try await api.setIcon(id: id, kind: kind?.rawValue) }
    }

    func setPinned(_ id: String, _ pinned: Bool) async {
        await run("Couldn't \(pinned ? "pin" : "unpin") the thread") {
            try await api.updateThread(id: id, patch: ThreadPatch(pinned: pinned))
        }
    }

    func setDone(_ id: String, _ done: Bool) async {
        await run("Couldn't \(done ? "mark the thread done" : "reopen the thread")") {
            try await api.updateThread(id: id, patch: ThreadPatch(done: done))
        }
    }

    /// The user has seen these threads: shown at once here, then in every app. `quiet`: not asked for (a thread came on
    /// screen), so a failure says nothing.
    func markRead(_ ids: [String], quiet: Bool = false) async {
        let unread = ids.compactMap { state.current.thread($0) }.filter { $0.unread != nil }
        guard !unread.isEmpty else { return }
        apply(batch: unread.map { .daemon(.threadUpserted($0.patched(["unread": nil]))) })
        do {
            for t in unread { try await api.updateThread(id: t.id, patch: ThreadPatch(read: true)) }
        } catch {
            if !quiet { report(error, doing: "Couldn't mark it as read") }
            await reconcile()
        }
    }

    /// Only the daemon's explicit `branch_unmerged` refusal may lead to a forced retry (it discards uncommitted
    /// files and an unmerged branch); any other failure (connection, 404, 500) is retried without force.
    func deleteThread(_ id: String, force: Bool) async -> DeleteThreadResult {
        await deleteThreadWithReceipt(id, force: force).result
    }

    /// The delete and what the daemon reports it did (stopped processes, folder and branch removed or kept).
    func deleteThreadWithReceipt(_ id: String, force: Bool) async -> (result: DeleteThreadResult, response: DeleteThreadResponse?) {
        await deleteThreadWithReceipt(id, choices: force ? .forced : .defaults)
    }

    func deleteThreadWithReceipt(_ id: String, choices: DeleteRequestChoices) async -> (result: DeleteThreadResult, response: DeleteThreadResponse?) {
        let force = choices.force
        do {
            let r = try await api.deleteThread(id: id, choices: choices)
            apply(.threadRemoved(id: id))
            return (.deleted, r)
        } catch let DaemonClientError.http(_, code, message) where (code == "branch_unmerged" || code == "worktree_dirty") && !force {
            return (.needsForce(ErrorText.humanize(message ?? "The branch has work that is not merged.").sentence), nil)
        } catch {
            return (ErrorText.unanswered(error, "The thread leaves the sidebar when it's deleted.").map(DeleteThreadResult.unanswered)
                ?? .failed(ErrorText.humanize(error).sentence), nil)
        }
    }

    func threadDeletePreview(_ id: String, choices: DeleteRequestChoices = .defaults) async -> Result<ThreadDeletePreview, DeleteFailure> {
        do { return .success(try await api.threadDeletePreview(id: id, choices: choices)) } catch {
            let h = ErrorText.humanize(error)
            return .failure(DeleteFailure(sentence: h.sentence, details: h.details))
        }
    }

    /// The program that has a terminal tab's keyboard now ("vim notes.md"); nil at the shell's prompt, and from a daemon
    /// that can't tell.
    func foregroundJob(_ threadId: String) async -> String? {
        var job: String?
        // More than one look: a shell that just opened still runs its startup files.
        for attempt in 0..<3 {
            if attempt > 0 { try? await Task.sleep(for: .milliseconds(400)) }
            guard let preview = try? await api.threadDeletePreview(id: threadId, choices: .defaults) else { return nil }
            job = preview.processes.first { $0.foreground == true }?.command
            if job == nil { return nil }
        }
        return job
    }

    func projectDeletePreview(_ id: String) async -> Result<ProjectDeletePreview, DeleteFailure> {
        do { return .success(try await api.projectDeletePreview(id: id)) } catch {
            let h = ErrorText.humanize(error)
            return .failure(DeleteFailure(sentence: h.sentence, details: h.details))
        }
    }

    func fork(_ id: String) async -> CcxThread? {
        var created: CcxThread?
        await run("Couldn't fork the thread", unanswered: Self.newThreadLook) {
            let t = try await api.forkThread(id: id)
            apply(.threadUpserted(t))
            created = t
        }
        return created
    }

    @discardableResult
    func resume(_ id: String, doing what: String = "Couldn't resume the thread") async -> Bool {
        await run(what) { try await api.openThread(id: id) }
    }

    /// The agents again, now: one may have been installed or signed in since. An older daemon has no such list.
    func refreshAgents() async {
        guard !state.current.availableAgents.isEmpty, let agents = try? await api.listAgents(), agents != state.current.availableAgents else { return }
        state.set(availableAgents: agents)
    }

    /// Back to the agent the thread was handed over from.
    @discardableResult
    func undoHandoff(_ id: String, to agent: String) async -> Bool {
        await run("Couldn't go back to \(CodingAgent.name(agent))") { apply(.threadUpserted(try await api.undoHandoff(threadId: id))) }
    }

    @discardableResult
    func trust(_ id: String) async -> Bool {
        await run("Couldn't trust the folder") { try await api.trustThread(id: id) }
    }

    func adopt(_ id: String, force: Bool) async -> ProcessCheckRefusal? {
        do {
            try await api.adoptThread(id: id, force: force)
            return nil
        } catch {
            return ProcessCheckRefusal(error)
        }
    }

    /// "Check Again" after `writers_unknown`: the daemon's preflight; nil when moving is possible again.
    func adoptRecheck(_ id: String) async -> ProcessCheckRefusal? {
        guard let r = try? await api.adoptCheck(id: id), r.writersUnknown == true else { return nil }
        return ProcessCheckRefusal(message: r.reason.map { HumanError.sentence(HumanError.stripIds($0)) }
                                       ?? "\(Brand.name) couldn't check which claude processes are running. Check again in a moment.",
                                   writersUnknown: true)
    }

    /// `confirmed`: the `openElsewhere` the sheet showed; only those processes are ended. Returns why it did not
    /// happen (shown in the sheet, with Retry when the process check failed), nil on success.
    func takeover(_ id: String, confirmed: OpenElsewhere) async -> ProcessCheckRefusal? {
        do {
            if let t = try await api.takeoverThread(id: id, processes: confirmed.confirmedProcesses) { apply(.threadUpserted(t)) }
            return nil
        } catch {
            return ProcessCheckRefusal(error)
        }
    }

    // MARK: Groups (§10)

    func groups(inProject projectId: String) -> [GroupInfo] {
        groups.filter { $0.projectId == projectId }.sorted { $0.order < $1.order }
    }

    func group(_ id: String) -> GroupInfo? { groups.first { $0.id == id } }

    private func upsertGroup(_ g: GroupInfo) {
        if let i = groups.firstIndex(where: { $0.id == g.id }) { groups[i] = g } else { groups.append(g) }
        refreshSidebar()
    }

    @discardableResult
    func createGroup(projectId: String, name: String, color: GroupColor? = nil) async -> GroupInfo? {
        guard let clean = GroupRules.cleanName(name) else { return nil }
        if GroupRules.nameTaken(clean, projectId: projectId, in: groups) {
            toast = Toast(message: "A group named “\(clean)” already exists in this project.")
            return nil
        }
        do {
            let g = try await api.createGroup(projectId: projectId, name: clean, color: color)
            upsertGroup(g)
            return g
        } catch {
            report(error, doing: "Couldn't create the group")
            return nil
        }
    }

    @discardableResult
    func renameGroup(_ id: String, to name: String) async -> Bool {
        guard let g = group(id), let clean = GroupRules.cleanName(name), clean != g.name else { return false }
        if GroupRules.nameTaken(clean, projectId: g.projectId, except: id, in: groups) {
            toast = Toast(message: "A group named “\(clean)” already exists in this project.")
            return false
        }
        return await patchGroup(id, GroupPatch(name: clean), optimistic: { $0.name = clean }, doing: "Couldn't rename the group")
    }

    func recolorGroup(_ id: String, _ color: GroupColor) async {
        await patchGroup(id, GroupPatch(color: color), optimistic: { $0.color = color }, doing: "Couldn't change the color")
    }

    /// Collapsed is stored by the daemon (the phone shows the same); applied here at once.
    func setGroupCollapsed(_ id: String, _ collapsed: Bool) async {
        await patchGroup(id, GroupPatch(collapsed: collapsed), optimistic: { $0.collapsed = collapsed }, doing: "Couldn't collapse the group")
    }

    /// Move to `index` among the project's groups (0 = first).
    func moveGroup(_ id: String, to index: Int) async {
        guard let g = group(id) else { return }
        let count = groups(inProject: g.projectId).count
        let target = max(0, min(index, count - 1))
        guard target != g.order else { return }
        let before = groups
        groups = GroupRules.reordered(groups, moving: id, to: target)
        refreshSidebar()
        do {
            upsertGroup(try await api.updateGroup(id: id, patch: GroupPatch(order: target)))
        } catch {
            groups = before
            refreshSidebar()
            report(error, doing: "Couldn't move the group")
        }
    }

    @discardableResult
    private func patchGroup(_ id: String, _ patch: GroupPatch, optimistic change: (inout GroupInfo) -> Void, doing what: String) async -> Bool {
        guard var g = group(id) else { return false }
        let before = g
        change(&g)
        upsertGroup(g)
        do {
            upsertGroup(try await api.updateGroup(id: id, patch: patch))
            return true
        } catch {
            upsertGroup(before)
            report(error, doing: what)
            return false
        }
    }

    /// Its threads become ungrouped (never deleted).
    func deleteGroup(_ id: String) async {
        guard let g = group(id) else { return }
        do {
            try await api.deleteGroup(id: id)
            groups.removeAll { $0.id == id }
            refreshSidebar()
            info("Deleted the group “\(g.name)”. Its threads are now ungrouped.")
        } catch {
            report(error, doing: "Couldn't delete the group")
        }
    }

    /// Put a thread's whole tree in a group (`nil`: ungrouped). Forks follow their root.
    @discardableResult
    func moveThread(_ id: String, toGroup groupId: String?) async -> Bool {
        guard let t = state.thread(id) else { return false }
        if let groupId {
            guard let g = group(groupId), g.projectId == t.projectID else { return false }
        }
        let root = ThreadGroupingRules.root(of: t, in: state.threads)
        guard root.groupID != groupId else { return false }
        return await run(groupId == nil ? "Couldn't ungroup the thread" : "Couldn't move the thread to the group") {
            if let updated = try await api.setThreadGroup(threadId: id, groupId: groupId) { apply(.threadUpserted(updated)) }
            refreshSidebar()
        }
    }

    // MARK: Child terminals (§11)

    func terminals(forThread threadId: String) -> [AuxTerminal] { state.terminals(forThread: threadId) }

    func createTerminal(threadId: String) async -> AuxTerminal? {
        do {
            let t = try await api.createTerminal(threadId: threadId, cwd: nil)
            apply(.terminalUpserted(t))
            updateMembership()
            return t
        } catch let DaemonClientError.http(409, _, _) {
            toast = Toast(message: "This session runs outside \(Brand.name), so it can't have terminals here. Move it into \(Brand.name) first.")
        } catch {
            report(error, doing: "Couldn't open a terminal")
        }
        return nil
    }

    @discardableResult
    func renameTerminal(_ id: String, to title: String) async -> Bool {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return await run("Couldn't rename the terminal") {
            apply(.terminalUpserted(try await api.renameTerminal(id: id, title: trimmed)))
        }
    }

    @discardableResult
    func deleteTerminal(_ id: String) async -> Bool {
        await run("Couldn't close the terminal") {
            try await api.deleteTerminal(id: id)
            apply(.terminalRemoved(terminalId: id))
            updateMembership()
        }
    }

    func openLaneShell(_ laneId: String) async -> Bool {
        await run("Couldn't open a shell in the lane") { try await api.openLaneShell(laneId: laneId) }
    }
}

typealias EventInbox = EventQueue<MacEvent>
