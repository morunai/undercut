import Foundation
import Observation

enum ConnectionState: Equatable, Sendable {
    case connecting
    case connected(label: String)
    case offline(reason: String)
}

/// Outcome of a composer send, so the composer can keep the draft and say why.
enum PromptOutcome: Equatable, Sendable {
    case sent(PromptDelivery?)
    /// The daemon's gate said no (409): claude is busy, a dialog or a permission prompt is on screen, ….
    case refused(String)
    case failed(String)
    /// The answer was lost on the way: the prompt may be there.
    case unsure(String)
}

/// Outcome of a delete that the daemon may refuse until the user confirms a second time (unmerged branch, a
/// project that still has threads).
enum DeleteOutcome: Equatable, Sendable {
    /// Done; the receipt says what stayed on disk.
    case deleted(DeleteReceipt)
    /// 409: `message` says why; retry with `force: true` after the user agrees.
    case needsForce(String)
    case failed(String)
}

/// UI-side projection of daemon state. Holds nothing that matters (SPEC §4.6):
/// it is rebuilt from `fetchState()` + `events()` on every launch and every reconnect.
@MainActor
@Observable
final class AppStore {
    /// Observed in parts: an event re-renders only the views that read what it changed.
    let state = ObservedState()
    private(set) var connection: ConnectionState = .connecting {
        didSet { retrying = false }
    }
    /// Retry was tapped while offline, and the Mac has not answered yet.
    private(set) var retrying = false
    /// A connection that worked is gone for more than a blip and is being made again; nothing is held back yet.
    private(set) var isReconnecting = false
    /// A snapshot is in; until then an empty state says nothing about the Mac.
    private(set) var hasLoaded = false
    /// Bumped on every successful (re)connect; transcript views reload on change (events may have been missed).
    private(set) var connectionEpoch = 0
    /// Bumped by `wake`: open terminals check their own connection then.
    private(set) var wakes = 0
    /// Exit cards closed over the terminal: thread id → when that exit happened. The next exit shows its card again.
    private var closedExits = UserDefaults.standard.dictionary(forKey: "ccx.exits.closed") as? [String: Int] ?? [:]
    /// What the daemon can do beyond the first version of a feature (`HealthResponse.capabilities`), asked for once it lists agents.
    private(set) var capabilities: Set<String> = []
    /// The agent chosen last for new threads, by project; Claude is not written down.
    private var newThreadAgents = UserDefaults.standard.dictionary(forKey: "ccx.newThreadAgents") as? [String: String] ?? [:]
    /// Handoffs that failed and were closed: thread id → that handoff's `at`.
    private var dismissedHandoffs: [String: Int] = [:]
    /// Notes of handoffs that have not got through yet, by thread: for the next try.
    @ObservationIgnored private var handoffNotes: [String: String] = [:]
    var lastError: AppError?
    /// What was picked for a question that is still open, by request: it is there again after a look elsewhere.
    var answering: [String: QuestionAnswers] = [:]
    /// Sheets open that show `lastError` themselves (`sheetSurface`); the app's own card would lie under them.
    var sheetsShowingErrors = 0
    /// This iPhone's device token was revoked on the Mac (4401, `device.revoked`, or a 401 for a device token).
    private(set) var revoked = false
    /// Called once when `revoked` turns true (AppModel goes back to pairing).
    @ObservationIgnored var onRevoked: (() -> Void)?
    /// A thread that needs the human, or finished (local notifications while backgrounded).
    @ObservationIgnored var onAttention: ((Attention) -> Void)?
    /// The same for the app itself, one per thread, newest last; each goes once it is answered or read.
    private(set) var notices: [Attention] = []

    /// The open thread whose question was just answered: its chat leads on to the next one that waits.
    private var answeredThread: String?
    @ObservationIgnored private var leadingOn: Task<Void, Never>?
    /// The way on is on screen; the notice of a thread that waits would say it twice.
    var showsNextWaiting = false

    @ObservationIgnored let client: any DaemonClient
    /// What is being written in each thread's composer.
    @ObservationIgnored let drafts: DraftStore
    /// Threads told to stop that have not stopped yet.
    private(set) var stopping: Set<String> = []
    /// How long a Stop is shown as under way when nothing comes of it.
    @ObservationIgnored var stopGrace: Duration = .seconds(5)
    @ObservationIgnored private let autoReconnect: Bool
    @ObservationIgnored private var loadedTranscripts: Set<TranscriptKey> = []
    /// Transcripts live outside `state` so a streamed message re-renders only the chat that shows it, and a
    /// statusline tick never re-groups a long transcript.
    @ObservationIgnored private var feeds: [TranscriptKey: TranscriptFeed] = [:]
    @ObservationIgnored private var liveReplies = LiveReplies()
    /// Last use of each feed (a counter); the least recently used beyond `maxFeeds` are dropped and refetched
    /// when shown again.
    @ObservationIgnored private var feedUse: [TranscriptKey: Int] = [:]
    @ObservationIgnored private var feedClock = 0
    @ObservationIgnored private var loadingOlder: Set<TranscriptKey> = []
    /// Bumped by every newest-page load and every session switch: a fetch that completes after a newer one started
    /// (or after the session changed) is dropped.
    @ObservationIgnored private var loadGeneration: [TranscriptKey: Int] = [:]
    /// Transcripts on screen (a chat, an agent sheet), counted. Only those take streamed messages; the others are
    /// marked unloaded instead and fetch their newest page when shown again.
    @ObservationIgnored private let shownFeeds = ShownTranscripts()
    /// Newest-page fetches in flight (their feed takes streamed messages, so the merge sees them).
    @ObservationIgnored private var fetching: [TranscriptKey: Int] = [:]
    /// Streamed transcript messages not yet applied: consecutive batches for one transcript are applied together
    /// (`receive`), once the events already buffered have been read.
    @ObservationIgnored private var pendingTranscripts: [(key: TranscriptKey, sessionId: String?, messages: [TranscriptMessage])] = []
    @ObservationIgnored private var flushScheduled = false
    static let maxFeeds = 8
    /// Shortest time between two applied event batches (bursts: at most 20 screen updates a second).
    @ObservationIgnored var batchInterval: Duration = .milliseconds(50)
    @ObservationIgnored private let mediaCache = NSCache<NSString, NSData>()
    @ObservationIgnored private var mediaFetches: [NSString: Task<Data?, Never>] = [:]
    @ObservationIgnored private var started = false
    @ObservationIgnored private var stopped = false
    @ObservationIgnored private var backoff: Task<Void, Never>?
    @ObservationIgnored private var attempt = 0
    /// The connection in use, from the subscription to the end of its stream.
    @ObservationIgnored private var session: Task<String?, Never>?
    @ObservationIgnored private var waking = false
    /// The state is on its way, and `wake` has cut that short since one last came through.
    @ObservationIgnored private var isLoading = false
    @ObservationIgnored private var cutLoading = false
    @ObservationIgnored private var goingOffline: Task<Void, Never>?
    @ObservationIgnored private var offlineReason = ""
    /// How long a lost connection may take to come back before the app says "Offline".
    @ObservationIgnored var offlineGrace: Duration = .seconds(6)
    /// How long of that nothing is said at all.
    @ObservationIgnored var blipGrace: Duration = .seconds(2)
    @ObservationIgnored private var checking: Task<Bool, Never>?
    /// How long a prompt waits for a connection that is being made again.
    @ObservationIgnored var sendPatience: Duration = .seconds(12)

    /// `autoReconnect: false` makes `run()` return when the stream ends (tests).
    init(client: any DaemonClient, drafts: DraftStore? = nil, autoReconnect: Bool = true) {
        self.client = client
        self.drafts = drafts ?? DraftStore(client: client)
        self.autoReconnect = autoReconnect
    }

    /// Reconnect delays: 1, 2, 4, then every 5 s. Only while the app is on screen: iOS stops it otherwise.
    static func reconnectDelay(attempt: Int) -> Duration {
        .seconds(min(5, 1 << min(max(attempt - 1, 0), 4)))
    }

    /// How long a try may go without an answer. Short at first: right after a change of network a connection can be
    /// lost on the way while the next one gets through. Then longer, for a line that is only slow.
    static func patience(attempt: Int) -> TimeInterval { attempt == 0 ? 5 : attempt == 1 ? 8 : 15 }

    /// Snapshot, then the events since it until their stream ends; reconnect with backoff.
    func run() async {
        guard !started else { return }
        started = true
        defer { started = false }
        attempt = 0
        var isFirst = true
        while !stopped && !Task.isCancelled {
            if !isFirst { client.renewConnections(patience: Self.patience(attempt: attempt)) }
            isFirst = false
            let session = Task { await connectOnce() }
            self.session = session
            let failure = await withTaskCancellationHandler { await session.value } onCancel: { session.cancel() }
            self.session = nil
            if revoked || stopped { return }
            if waking, !Task.isCancelled {
                waking = false
                continue
            }
            lost(failure ?? "Event stream closed")
            guard autoReconnect, !Task.isCancelled else { return }
            attempt += 1
            let delay = Self.reconnectDelay(attempt: attempt)
            let sleeper = Task<Void, Never> { try? await Task.sleep(for: delay) }
            backoff = sleeper
            await sleeper.value
            backoff = nil
        }
    }

    /// One connection until its stream ends; returns why the snapshot failed, nil when it was loaded.
    private func connectOnce() async -> String? {
        let stream: AsyncStream<DaemonEvent>
        isLoading = true
        defer { isLoading = false }
        do {
            let snapshot = try await client.fetchState()
            try Task.checkCancellation()
            (isLoading, cutLoading) = (false, false)
            client.watch(shownFeeds.keys)
            stream = await client.events(since: snapshot.seq)
            state.load(snapshot)
            loaded()
            reached()
            loadedTranscripts.removeAll()
            connectionEpoch += 1
            attempt = 0
        } catch {
            if Task.isCancelled { return nil }
            if Self.isRevocation(error, deviceId: client.deviceId) {
                markRevoked()
                return nil
            }
            return HumanError.describe(error).sentence
        }
        await drain(stream)
        return nil
    }

    /// A snapshot replaced the state; the events before it may be lost.
    private func loaded() {
        hasLoaded = true
        forgetLiveReplies()
        for t in state.current.threads {
            if t.status != .working && t.status != .needsInput {
                settleQueue(t.id)
            }
            leaveHandedOver(t)
        }
        settleNotices()
        if !state.current.availableAgents.isEmpty {
            Task { if let now = try? await client.capabilities(), now != capabilities { capabilities = now } }
        }
    }

    private func reached() {
        goingOffline?.cancel()
        goingOffline = nil
        isReconnecting = false
        connection = .connected(label: client.label)
        drafts.resume()
    }

    /// A blip is not worth a word: a connection that worked gets `offlineGrace` to come back first, and after `blipGrace`
    /// the app says that it is at it.
    private func lost(_ reason: String) {
        offlineReason = reason
        guard autoReconnect, !stopped, case .connected = connection else {
            connection = .offline(reason: reason)
            return
        }
        guard goingOffline == nil else { return }
        goingOffline = Task { [weak self, offlineGrace, quiet = min(blipGrace, offlineGrace)] in
            await Self.wait(quiet)
            guard !Task.isCancelled else { return }
            if quiet < offlineGrace {
                self?.isReconnecting = true
                await Self.wait(offlineGrace - quiet)
            }
            guard !Task.isCancelled, let self else { return }
            self.goingOffline = nil
            self.isReconnecting = false
            self.connection = .offline(reason: self.offlineReason)
        }
    }

    /// Waits that long with the app running. iOS can hold it still for hours in between: back on screen it would be
    /// "Offline" at once, so the wait starts over then.
    private static func wait(_ time: Duration) async {
        while !Task.isCancelled {
            let start = ContinuousClock.now
            try? await Task.sleep(for: time)
            if ContinuousClock.now - start < time + .seconds(1) { return }
        }
    }

    /// The app is back on screen, or the network changed. The old connection may be dead without saying so, and what
    /// it missed is not known: connect afresh now, over what is shown.
    func wake() {
        wakes += 1
        reconnect()
    }

    /// The app is back on screen. A socket that still answers has missed nothing (the Mac closes one that falls
    /// behind), so the connection and what is shown stay; only a silent one is made again.
    func resume() {
        guard started, !stopped, let current = session, !isLoading, isConnected else { return wake() }
        wakes += 1
        Task {
            if await client.eventsAnswer(within: .seconds(3)) { return }
            // The stream may have ended and been made again meanwhile.
            if session == current { reconnect() }
        }
    }

    private func reconnect() {
        guard started, !stopped else { return }
        attempt = 0
        if let backoff {
            backoff.cancel()
        } else if let session {
            // A load is cut once only: where a VPN keeps changing the network none would ever end. A dead one times out.
            if isLoading {
                guard !cutLoading else { return }
                cutLoading = true
            }
            waking = true
            session.cancel()
            // What is shown may be old until the snapshot is in.
            if case .connected = connection { lost("Can't reach your Mac.") }
        }
    }

    /// The user is about to send something: a connection that died unnoticed is found now, not by the message.
    func warmUp() {
        guard !client.heardLately, checking == nil, isConnected else { return }
        Task { await checkConnection() }
    }

    private var isConnected: Bool {
        if case .connected = connection, goingOffline == nil { true } else { false }
    }

    /// Asks the Mac for a sign of life after a silence, and connects afresh when none comes.
    private func checkConnection() async -> Bool {
        if let checking { return await checking.value }
        if client.heardLately { return true }
        let check = Task { [client] in await client.isReachable(within: 4) }
        checking = check
        let alive = await check.value
        checking = nil
        if !alive, isConnected { wake() }
        return alive
    }

    /// Whether something can be sent now; waits for a connection that is being made again.
    private func readyToSend() async -> Bool {
        guard started, hasLoaded else { return true }
        if isConnected, await checkConnection() { return true }
        let end = ContinuousClock.now + sendPatience
        while !isConnected, !stopped, .now < end { try? await Task.sleep(for: .milliseconds(50)) }
        return isConnected
    }

    func isExitClosed(_ thread: CcxThread) -> Bool { closedExits[thread.id] == ExitState.time(thread) }

    func closeExit(_ thread: CcxThread) {
        closedExits = closedExits.filter { state.thread($0.key) != nil }
        closedExits[thread.id] = ExitState.time(thread)
        UserDefaults.standard.set(closedExits, forKey: "ccx.exits.closed")
    }

    /// Applies the event stream in batches (`EventBatches`); long replies for a chat on screen are parsed on the way in.
    func drain(_ stream: AsyncStream<DaemonEvent>) async {
        await EventBatches.drain(stream, interval: { batchInterval }, prepare: { [shownFeeds] event in
            if case .transcriptAppended(let threadId, let agentId, let messages, _) = event,
               shownFeeds.contains(TranscriptKey(threadId: threadId, agentId: agentId)) {
                MarkdownCache.prepare(messages)
            }
        }, apply: { events in
            for event in events { receive(event) }
            flushTranscripts()
        })
    }

    /// An event from the stream. Transcript batches are coalesced: consecutive ones for the same transcript are
    /// applied together once the stream has no more buffered events (a long autonomous turn streams many small
    /// batches); any other event first applies what is pending, so the order is kept.
    func receive(_ event: DaemonEvent) {
        guard case .transcriptAppended(let threadId, let agentId, let messages, let sessionId) = event else {
            flushTranscripts()
            return apply(event)
        }
        let key = TranscriptKey(threadId: threadId, agentId: agentId)
        guard feeds[key] != nil else {
            if agentId == nil { _ = liveReplies.ended(by: messages, in: threadId) }
            return
        }
        if let last = pendingTranscripts.last, last.key == key, last.sessionId == sessionId {
            pendingTranscripts[pendingTranscripts.count - 1].messages += messages
        } else {
            pendingTranscripts.append((key, sessionId, messages))
        }
        guard !flushScheduled else { return }
        flushScheduled = true
        Task { @MainActor [weak self] in
            await Task.yield()
            self?.flushTranscripts()
        }
    }

    /// Apply the coalesced transcript batches now.
    func flushTranscripts() {
        flushScheduled = false
        guard !pendingTranscripts.isEmpty else { return }
        let pending = pendingTranscripts
        pendingTranscripts = []
        for p in pending {
            apply(.transcriptAppended(threadId: p.key.threadId, agentId: p.key.agentId, messages: p.messages, sessionId: p.sessionId))
        }
    }

    /// A 401 to a device token: the Mac revoked this iPhone (the Mac's own token is never "revoked").
    static func isRevocation(_ error: any Error, deviceId: String?) -> Bool {
        deviceId != nil && (error as? DaemonClientError)?.status == 401
    }

    private func markRevoked() {
        guard !revoked else { return }
        revoked = true
        stop()
        connection = .offline(reason: "This iPhone was unpaired on your Mac.")
        onRevoked?()
    }

    /// Reduce one event. Transcript events go to their feed only.
    func apply(_ event: DaemonEvent) {
        if hasLoaded, var attention = Attention.detect(event, in: state.current) {
            if case .threadUpserted(let t) = event, t.unread?.failed == true, ChatError.isUsageLimit(t.unread?.text ?? "") {
                attention.handoffTo = handoffTargets(t).first(where: \.ready)?.id
            }
            onAttention?(attention)
            notices.removeAll { $0.threadId == attention.threadId }
            notices.append(attention)
        }
        defer { settleNotices() }
        followLiveReplies(event)
        switch event {
        case .transcriptPartial(let part):
            // Also for a chat that is not open: opened halfway, it shows all of the text.
            let reply = liveReplies.take(part)
            feeds[TranscriptKey(threadId: part.threadId, agentId: nil)]?.show(live: reply)
        case .transcriptGap(let key):
            // Sent just before the Mac heard that this chat is on screen: what was left out is on the newest page.
            loadedTranscripts.remove(key)
            guard isShown(key) else { return }
            Task { await loadTranscript(key) }
        case .deviceRevoked(let id):
            if id.isEmpty || id == client.deviceId { markRevoked() }
        case .transcriptAppended(let threadId, let agentId, let messages, let sessionId):
            // Only transcripts someone has open: others are fetched (newest page) when they are shown.
            let key = TranscriptKey(threadId: threadId, agentId: agentId)
            defer {
                if agentId == nil, liveReplies.ended(by: messages, in: threadId) { feeds[key]?.show(live: nil) }
            }
            guard let f = feeds[key] else { return }
            // The last words of an agent whose work was handed over: they are in the earlier conversation.
            if let sessionId, let thread = state.current.thread(threadId), thread.handoff?.sessionID == sessionId,
               thread.activeSessionID != sessionId { return }
            if agentId == nil, let sessionId, let held = f.sessionId, held != sessionId {
                // Another session of this thread: the new active one (`/clear`), else an old one still written to.
                let active = state.current.thread(threadId)?.activeSessionID
                guard active == nil || active == sessionId else { return }
                switchSession(key, to: sessionId)
            }
            guard isShown(key) || fetching[key] != nil else {
                // Off screen: no regrouping in the background; its newest page is fetched when it is shown again.
                loadedTranscripts.remove(key)
                return
            }
            f.append(messages)
        case .threadUpserted(let t):
            let before = state.current.thread(t.id)
            state.apply(event)
            if t.handoff?.state == "done" { handoffNotes[t.id] = nil }
            let key = TranscriptKey(threadId: t.id, agentId: nil)
            if let active = t.activeSessionID, !active.isEmpty, let feed = feeds[key] {
                if let held = feed.sessionId {
                    if held != active { switchSession(key, to: active) }
                } else if t.handoff != nil || before?.handoff != nil, before?.activeSessionID != active || !loadedTranscripts.contains(key) {
                    // Emptied by a handoff, or opened while the new agent had no conversation: there is one (again).
                    loadedTranscripts.remove(key)
                    if isShown(key) { Task { await loadTranscript(key) } }
                }
            }
            leaveHandedOver(t)
        case .threadRemoved(let id):
            dropFeeds { $0.threadId == id }
            drafts.remove(id)
            state.apply(event)
        case .projectRemoved(let id):
            let gone = Set(state.current.threads(inProject: id).map(\.id))
            dropFeeds { gone.contains($0.threadId) }
            for id in gone { drafts.remove(id) }
            state.apply(event)
        case .jobUpdated(let job):
            if let pid = job.projectID, let current = projectJobs[pid], current.id == job.id, job.updatedAt >= current.updatedAt {
                projectJobs[pid] = job
            }
        case .snapshot:
            state.apply(event)
            loaded()
        default:
            state.apply(event)
        }
    }

    /// Handed over, and the new agent has no session yet: what the chat holds is the other one's conversation.
    private func leaveHandedOver(_ t: CcxThread) {
        let key = TranscriptKey(threadId: t.id, agentId: nil)
        guard let handoff = t.handoff, t.activeSessionID?.isEmpty ?? true, let feed = feeds[key], feed.sessionId == handoff.sessionID else { return }
        liveReplies.forget(t.id)
        feed.reset()
        feed.show(live: nil)
        feed.load = .loaded
        loadGeneration[key, default: 0] += 1
        loadedTranscripts.remove(key)
    }

    private func settleNotices() {
        guard !notices.isEmpty else { return }
        let left = notices.filter { $0.stands(in: state.current) }
        if left.count != notices.count { notices = left }
    }

    func dismissNotice(_ threadId: String) { notices.removeAll { $0.threadId == threadId } }

    func dismissNotices() {
        if !notices.isEmpty { notices = [] }
    }

    /// Events may have been lost on the way to this snapshot: what is being written shows again with its next message.
    private func forgetLiveReplies() {
        liveReplies.forgetAll()
        for feed in feeds.values { feed.show(live: nil) }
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
            stopping.remove(id)
            liveReplies.turnEnded(id)
            settleQueue(id)
            if liveReplies[id] == nil { feeds[TranscriptKey(threadId: id, agentId: nil)]?.show(live: nil) }
        case .threadRemoved(let id): liveReplies.forget(id)
        default: break
        }
    }

    /// The chat model of one transcript (created empty on first use; `loadTranscript` fills it).
    func feed(threadId: String, agentId: String?) -> TranscriptFeed { feed(TranscriptKey(threadId: threadId, agentId: agentId)) }

    func feed(_ key: TranscriptKey) -> TranscriptFeed {
        feedClock += 1
        feedUse[key] = feedClock
        if let f = feeds[key] { return f }
        let f = TranscriptFeed()
        if key.isMain { f.show(live: liveReplies[key.threadId]) }
        feeds[key] = f
        evictFeeds(keeping: key)
        return f
    }

    /// Feeds held in memory (tests).
    var heldFeeds: Set<TranscriptKey> { Set(feeds.keys) }

    /// A view showing this transcript appeared / went away (`View.showsTranscript`).
    func feedShown(_ key: TranscriptKey) {
        shownFeeds.add(key)
        client.watch(shownFeeds.keys)
    }

    /// Read in every app. The open thread is while someone looks at it (`ReadsOpenThread`).
    func markRead(_ threadId: String) async {
        try? await client.markThreadRead(threadId: threadId)
    }

    func setDone(_ threadId: String, _ done: Bool) async {
        do {
            try await client.setThreadDone(threadId: threadId, done: done)
        } catch {
            lastError = AppError(done ? "Couldn't mark the thread done" : "Couldn't reopen the thread", error)
        }
    }

    func feedHidden(_ key: TranscriptKey) {
        shownFeeds.remove(key)
        client.watch(shownFeeds.keys)
    }

    func isShown(_ key: TranscriptKey) -> Bool { shownFeeds.contains(key) }

    /// The thread's active session changed: the feed keeps only that session's messages, a fetch still running
    /// for the old one is dropped, and the new session's newest page is loaded (if on screen; else when shown).
    private func switchSession(_ key: TranscriptKey, to session: String) {
        guard let f = feeds[key] else { return }
        f.switchSession(to: session)
        f.load = .loading
        loadGeneration[key, default: 0] += 1
        loadedTranscripts.remove(key)
        if isShown(key) {
            Task { await loadTranscript(key) }
        }
    }

    private func evictFeeds(keeping key: TranscriptKey) {
        while feeds.count > Self.maxFeeds,
              let oldest = feedUse.filter({ $0.key != key && feeds[$0.key] != nil && !isShown($0.key) })
                .min(by: { $0.value < $1.value })?.key {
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

    /// Stop reconnecting (disconnect / switching daemons).
    func stop() {
        stopped = true
        drafts.close()
        backoff?.cancel()
        goingOffline?.cancel()
        isReconnecting = false
    }

    /// Retry now, without waiting for the next try.
    func retry() async {
        guard started else { return await run() }
        // Still offline until the Mac has answered.
        if isOffline { retrying = backoff != nil || session != nil } else { connection = .connecting }
        if let backoff {
            backoff.cancel()
        } else if let session {
            waking = true
            session.cancel()
        }
    }

    var isOffline: Bool {
        if case .offline = connection { return true }
        return false
    }

    /// `agentId` is the Claude agent id (`Agent.agentID`); `nil` = main session.
    /// Image bytes for a transcript reference, cached in memory (the daemon also sends cache headers).
    func media(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async -> Data? {
        await media(TranscriptKey(threadId: threadId, agentId: agentId), uuid: uuid, index: index, source: source)
    }

    func media(_ transcript: TranscriptKey, uuid: String, index: Int, source: MediaSource) async -> Data? {
        let key = "\(transcript.threadId)|\(transcript.agentId ?? "")|\(transcript.sessionId ?? "")|\(uuid)|\(index)|\(source.rawValue)" as NSString
        if let hit = mediaCache.object(forKey: key) { return hit as Data }
        // Like `loadTranscript`, the download goes on when the view that asked goes away or reconnects, and one
        // image is fetched once for every view that shows it.
        let fetch = mediaFetches[key] ?? Task { [client] in
            try? await client.fetchMedia(transcript, uuid: uuid, index: index, source: source)
        }
        mediaFetches[key] = fetch
        let data = await fetch.value
        if mediaFetches[key] == fetch { mediaFetches[key] = nil }
        if let data { mediaCache.setObject(data as NSData, forKey: key, cost: data.count) }
        return data
    }

    /// Loads the newest page. It goes on when the view that asked is closed: `.task` cancels its work, and a cancelled
    /// request looks like a Mac that can't be reached.
    func loadTranscript(threadId: String, agentId: String?) async {
        await loadTranscript(TranscriptKey(threadId: threadId, agentId: agentId))
    }

    func loadTranscript(_ key: TranscriptKey) async {
        await Task { await loadNewest(key) }.value
    }

    /// The newest page, merged with what the feed holds. Only messages held when the fetch started can connect
    /// older history to the page (a message streamed in meanwhile may be on the page across a gap). A completion
    /// that a newer load, a session switch or an eviction overtook is dropped.
    private func loadNewest(_ key: TranscriptKey) async {
        guard !loadedTranscripts.contains(key) else { return }
        loadedTranscripts.insert(key)
        let f = feed(key)
        loadGeneration[key, default: 0] += 1
        let generation = loadGeneration[key]
        let heldAtStart = Set(f.messages.map(\.uuid))
        f.load = .loading
        fetching[key, default: 0] += 1
        defer {
            let n = (fetching[key] ?? 1) - 1
            fetching[key] = n > 0 ? n : nil
        }
        do {
            let page = try await client.fetchTranscriptPage(key, cursor: nil)
            await MarkdownCache.prepareOffMain(page.messages)
            guard loadGeneration[key] == generation, feeds[key] === f else { return }
            flushTranscripts()
            guard loadGeneration[key] == generation else { return }
            f.merge(page: page, heldAtStart: heldAtStart)
            f.load = .loaded
        } catch {
            guard loadGeneration[key] == generation else { return }
            loadedTranscripts.remove(key)
            f.load = .failed
            // An empty chat says it itself. Without anyone looking it is loaded when shown again.
            if isShown(key), !f.rows.isEmpty { lastError = AppError("Couldn't load the conversation", error) }
        }
    }

    /// The page before what the feed holds (scrolling to the top). A cursor the daemon no longer accepts (the
    /// chain changed) reloads the newest page.
    func loadOlder(threadId: String, agentId: String?) async {
        await loadOlder(TranscriptKey(threadId: threadId, agentId: agentId))
    }

    func loadOlder(_ key: TranscriptKey) async {
        await Task { await loadPageBefore(key) }.value
    }

    private func loadPageBefore(_ key: TranscriptKey) async {
        let f = feed(key)
        guard let cursor = f.olderCursor, !loadingOlder.contains(key) else { return }
        loadingOlder.insert(key)
        defer { loadingOlder.remove(key) }
        do {
            let page = try await client.fetchTranscriptPage(key, cursor: cursor)
            await MarkdownCache.prepareOffMain(page.messages)
            // Another load (reconnect, session change) replaced the feed meanwhile: this page no longer fits.
            guard feeds[key] === f, f.olderCursor == cursor,
                  page.sessionID.isEmpty || f.sessionId == nil || page.sessionID == f.sessionId else { return }
            f.prepend(page: page)
        } catch let error as DaemonClientError where error.status == 400 {
            f.reset()
            loadedTranscripts.remove(key)
            await loadTranscript(key)
        } catch {
            if isShown(key) { lastError = AppError("Couldn't load earlier messages", error) }
        }
    }

    /// Sends a composer prompt. A refusal is not an alert: the composer shows it inline and keeps the draft.
    /// `asCommand`: the user chose a slash command (menu or typed "/" into an empty composer), so `/clear` runs
    /// as a Claude command instead of reaching the model as text.
    /// While Claude works the prompt waits in Claude Code's queue; `interrupting` stops the turn so Claude reads it now.
    /// `arrivedLate`: after `.unsure`, when its message turns up in the chat after all.
    func sendPrompt(_ text: String, to threadId: String, asCommand: Bool = false, interrupting: Bool = false,
                    arrivedLate: @escaping @MainActor () -> Void = {}) async -> PromptOutcome {
        let feed = feed(threadId: threadId, agentId: nil)
        let key = TranscriptKey(threadId: threadId, agentId: nil)
        // A command leaves no message to wait for.
        let shown = asCommand ? nil : feed.show(outgoing: text)
        var arrives = false
        defer { if let shown { feed.settle(outgoing: shown, arrives: arrives) } }
        guard await readyToSend() else { return .failed("Not sent. Can't reach your Mac.") }
        // Before the chat is loaded an old message with the same words would pass for this prompt.
        let known = loadedTranscripts.contains(key) && fetching[key] == nil
        let earlier = feed.said(text)
        feed.forgetUnsure()
        let mode: PromptWhileWorking = interrupting ? .interrupt : .queue
        let working = state.current.thread(threadId)?.status == .working
        do {
            let response: PromptResponse
            do {
                response = try await client.sendPrompt(threadId: threadId, text: text, asCommand: asCommand,
                                                       whileWorking: working ? mode : nil)
            } catch let error as DaemonClientError where !working && error.status == 409
                && error.localizedDescription.contains("is working") {
                // It began to work a moment ago.
                response = try await client.sendPrompt(threadId: threadId, text: text, asCommand: asCommand, whileWorking: mode)
            }
            // It is in the terminal's input, but a dialog that opened meanwhile kept it from being sent.
            if response.delivery == .pending {
                return .unsure("Your message is waiting in the terminal. Check it there before sending again.")
            }
            if response.delivery == .queued { feed.queue(text, earlier: earlier, id: shown) }
            arrives = response.delivery != .queued
            return .sent(response.delivery)
        } catch let error as DaemonClientError where error.status == 400 && working
            && !error.localizedDescription.hasPrefix("prompt ") { // about the text itself
            return .refused("\(agentName(threadId)) is working. Update \(Brand.name) on your Mac to send meanwhile.")
        } catch let error as DaemonClientError where error.status == 409 {
            return .refused(HumanError.stripIds(Self.refusalText(error.localizedDescription, threadId: threadId, agent: agentName(threadId))))
        } catch where HumanError.mayHaveArrived(error) {
            if isConnected { wake() }
            if known {
                guard feed.said(text).isSubset(of: earlier) else { return .sent(nil) }
                feed.awaitUnsure(text, earlier: earlier, arrived: arrivedLate)
            }
            return .unsure("This may have been sent. Check the chat before sending again.")
        } catch {
            return .failed("Not sent. " + HumanError.describe(error).sentence)
        }
    }

    /// Claude is on a turn: by the thread's status, or by the terminal's own working line when the status lags behind it.
    func isWorking(_ threadId: String) -> Bool {
        switch state.thread(threadId)?.status {
        case .working: true
        case .idle, .done: activity(threadId: threadId)?.state == .working
        default: false
        }
    }

    /// The last turn is not over: Claude works or waits for you.
    func isTurnOpen(_ threadId: String) -> Bool {
        state.thread(threadId)?.status == .needsInput || isWorking(threadId)
    }

    /// Stops Claude's turn. The status follows from the daemon; until then the thread is in `stopping`.
    @discardableResult
    func interrupt(_ threadId: String) async -> Bool {
        guard stopping.insert(threadId).inserted else { return false }
        do {
            try await client.interruptThread(threadId: threadId)
            Task {
                try? await Task.sleep(for: stopGrace)
                guard stopping.remove(threadId) != nil else { return }
                // Nothing ran after all: only a working line was left over.
                if state.current.thread(threadId)?.status != .working { apply(.threadActivity(threadId: threadId, activity: nil)) }
            }
            return true
        } catch let error as DaemonClientError where error.status == 404 {
            lastError = AppError(message: "Update \(Brand.name) on your Mac to stop \(agentName(threadId)) from here.")
        } catch let error as DaemonClientError where error.status == 409 {
            lastError = AppError(message: "Couldn't stop \(agentName(threadId)): " + HumanError.stripIds(Self.refusalText(error.localizedDescription, threadId: threadId, agent: agentName(threadId))))
        } catch {
            lastError = AppError("Couldn't stop \(agentName(threadId))", error)
        }
        stopping.remove(threadId)
        return false
    }

    /// "thread thr_x is working; prompts are accepted when idle" → "Claude is working; prompts are accepted when idle".
    static func refusalText(_ message: String, threadId: String, agent: String = CodingAgent.name(nil)) -> String {
        let prefix = "thread \(threadId) "
        guard message.hasPrefix(prefix) else { return message }
        return "\(agent) " + message.dropFirst(prefix.count)
    }

    // MARK: Agents

    private func agentName(_ threadId: String) -> String { state.current.thread(threadId)?.agentName ?? CodingAgent.name(nil) }

    /// The thread's agent can do this (`AgentInfo.features`).
    func supports(_ feature: AgentFeature, _ thread: CcxThread) -> Bool {
        state.availableAgents.supports(feature, agent: thread.agent)
    }

    /// The agents besides Claude a new thread can have; none with a daemon that cannot start them. One that is not ready is
    /// shown with its reason.
    var otherAgents: [AgentInfo] { capabilities.contains("agents.codex") ? state.availableAgents.others : [] }

    /// Which agent new threads of a project start with: the last one chosen there, while it is ready.
    func newThreadAgent(_ projectId: String) -> String {
        guard let id = newThreadAgents[projectId], otherAgents.contains(where: { $0.id == id && $0.ready }) else { return CodingAgent.claude }
        return id
    }

    func chooseAgent(_ agent: String, projectId: String) {
        newThreadAgents[projectId] = agent == CodingAgent.claude ? nil : agent
        UserDefaults.standard.set(newThreadAgents, forKey: "ccx.newThreadAgents")
    }

    /// An agent may have been installed, updated or signed in since. No answer: what is known stays.
    func refreshAgents() async {
        guard capabilities.contains("agents.codex"), let agents = try? await client.listAgents(), agents != state.current.availableAgents else { return }
        state.set(availableAgents: agents)
    }

    /// What the thread's agent last reported. A figure from before a handoff is the other agent's: its model, its context.
    func statusline(_ threadId: String) -> Statusline? {
        guard let line = state.statusline(threadId) else { return nil }
        if let handoff = state.thread(threadId)?.handoff, line.updatedAt < handoff.at { return nil }
        return line
    }

    /// The agents that can go on with this thread's work.
    func handoffTargets(_ thread: CcxThread) -> [AgentInfo] {
        guard capabilities.contains("thread.handoff"), thread.kind != .terminal, !thread.isUnmanaged, thread.openElsewhere == nil,
              thread.activeSessionID?.isEmpty == false, !thread.isHandingOver, supports(.handoff, thread) else { return [] }
        let agents = state.availableAgents
        return (agents.filter { $0.id == CodingAgent.claude } + agents.others)
            .filter { $0.id != thread.agentId && $0.features.contains(AgentFeature.handoff.rawValue) }
    }

    /// A handoff that did not get through, until it is closed.
    func failedHandoffToShow(_ thread: CcxThread) -> ThreadHandoff? {
        thread.failedHandoff.flatMap { dismissedHandoffs[thread.id] == $0.at ? nil : $0 }
    }

    func dismissHandoff(_ thread: CcxThread) { dismissedHandoffs[thread.id] = thread.handoff?.at }

    func handoffDraft(_ threadId: String, to agent: String) -> HandoffDraft {
        HandoffDraft(to: agent, note: handoffNotes[threadId] ?? "", load: { [client] in try await client.handoffPreview(threadId: threadId, to: agent) },
                     handOver: { [weak self, client] in
                         let thread = try await client.handOff(threadId: threadId, $0)
                         self?.handoffNotes[threadId] = $0.note
                         self?.apply(.threadUpserted(thread))
                     },
                     sentence: {
                         HumanError.mayHaveArrived($0) ? "No answer yet, so it may still be under way. " + HandoffDraft.look : HumanError.describe($0).sentence
                     })
    }

    /// Back to the agent the thread was handed over from.
    @discardableResult
    func undoHandoff(_ thread: CcxThread) async -> Bool {
        guard let handoff = thread.handoff else { return false }
        do {
            apply(.threadUpserted(try await client.undoHandoff(threadId: thread.id)))
            return true
        } catch {
            lastError = AppError("Couldn't go back to \(CodingAgent.name(handoff.from))", error)
            return false
        }
    }

    /// After a handoff that failed: from the agent that had the thread, as the first time. True when the sheet can ask again.
    func canRetryHandoff(_ thread: CcxThread) async -> Bool {
        thread.agentId == thread.handoff?.to ? await undoHandoff(thread) : true
    }

    /// Decide a pending request. The decision echoes threadId + inputDigest of the record (ADR 0002 D15), so it
    /// needs the request from the snapshot; a push action for a request we no longer hold is refused.
    /// The decision that holds, nil when none arrived: one given on the Mac a moment earlier wins.
    @discardableResult
    func resolve(_ permissionId: String, _ decision: PermissionDecision) async -> PermissionDecision? {
        guard let request = state.permissions.first(where: { $0.id == permissionId }) else {
            lastError = AppError(message: "Couldn't \(decision.rawValue) the request: it was already answered or expired.")
            return nil
        }
        do {
            try await client.decide(request, decision: decision)
            return decision
        } catch {
            if let held = Self.settled(error) {
                if held != decision { lastError = AppError(message: "Already answered on your Mac: \(held == .allow ? "allowed" : "denied").") }
                return held
            }
            lastError = AppError("Couldn't \(decision.rawValue) the request", error)
            return nil
        }
    }

    /// The answer the daemon already has, from its refusal "permission already allowed" (409).
    private static func settled(_ error: any Error) -> PermissionDecision? {
        guard let error = error as? DaemonClientError, error.status == 409 else { return nil }
        let text = error.localizedDescription
        return text.contains("already allowed") ? .allow : text.contains("already denied") ? .deny : nil
    }

    /// Answer what Claude asks. The daemon wants an answer to each question.
    func answer(_ permissionId: String, _ answers: [String: String]) async -> Bool {
        guard let request = state.permissions.first(where: { $0.id == permissionId }) else {
            lastError = AppError(message: "Couldn't send the answer: the question was already answered or expired.")
            return false
        }
        do {
            try await client.answer(request, answers)
            answering[permissionId] = nil
            return true
        } catch let error where Self.settled(error) != nil {
            answering[permissionId] = nil
            if Self.settled(error) == .deny { lastError = AppError(message: "Already answered on your Mac.") }
            return true
        } catch let error as DaemonClientError where error.localizedDescription.contains("unknown property \"answers\"") {
            lastError = AppError(message: "Update \(Brand.name) on your Mac to answer from here, or answer in the terminal.")
        } catch {
            lastError = AppError("Couldn't send the answer", error)
        }
        return false
    }

    // MARK: On to the next that waits

    /// Something is asked of you there: a permission, a question, a plan, the trust dialog.
    func isWaiting(_ thread: CcxThread) -> Bool {
        ThreadSections.needsYou(thread) || state.pendingPermission(forThread: thread.id) != nil
    }

    /// The same once Claude had a moment to ask on: requests of one turn often come in a row.
    func answered(_ threadId: String, after pause: Duration) {
        leadingOn?.cancel()
        leadingOn = Task { [weak self] in
            try? await Task.sleep(for: pause)
            if !Task.isCancelled { self?.answered(threadId) }
        }
    }

    /// The open thread waited and does not any more, here or in its terminal. One that ended was not answered.
    func answered(_ threadId: String) {
        guard let status = state.current.thread(threadId)?.status, status != .exited, status != .failed else { return }
        answeredThread = threadId
    }

    /// It was left, or you write in it.
    func forgetAnswer(in threadId: String) {
        leadingOn?.cancel()
        if answeredThread == threadId { answeredThread = nil }
    }

    /// After an answer in `threadId`: the thread that waits longest, for requests run out. Not one started outside: here
    /// it can only be read.
    func nextWaiting(after threadId: String) -> CcxThread? {
        guard answeredThread == threadId, !isOffline, let open = state.thread(threadId), !isWaiting(open) else { return nil }
        func since(_ t: CcxThread) -> Int { state.pendingPermission(forThread: t.id)?.createdAt ?? t.pendingInput?.since ?? t.updatedAt }
        return state.threads.filter { $0.id != threadId && !$0.isUnmanaged && ThreadSections.needsYou($0) }
            .min { (since($0), $0.id) < (since($1), $1.id) }
    }

    /// Resume an exited or dormant thread (`POST /v1/threads/:id/open`).
    @discardableResult
    func resume(_ threadId: String) async -> Bool {
        do {
            try await client.openThread(threadId: threadId)
            return true
        } catch {
            lastError = AppError("Couldn't resume the thread", error)
            return false
        }
    }

    /// "Move into ccx": returns the daemon's refusal (e.g. still running in another terminal) or nil on success.
    func adopt(_ threadId: String, force: Bool = false) async -> ProcessCheckRefusal? {
        do {
            try await client.adoptThread(threadId: threadId, force: force)
            return nil
        } catch {
            return ProcessCheckRefusal(error)
        }
    }

    /// "Check Again" after `writers_unknown`: the daemon's preflight; nil when moving is possible again.
    func adoptRecheck(_ threadId: String) async -> ProcessCheckRefusal? {
        guard let r = try? await client.adoptCheck(threadId: threadId) else { return nil }
        guard r.writersUnknown == true else { return nil }
        return ProcessCheckRefusal(message: r.reason.map { HumanError.sentence(HumanError.stripIds($0)) }
                                       ?? "\(Brand.name) couldn't check which claude processes are running. Check again in a moment.",
                                   writersUnknown: true)
    }

    /// New thread or terminal tab; returns its id (the list navigates to it).
    func createThread(projectId: String, kind: NewThreadKind, worktree: Bool = false,
                      branch: BranchChoice? = nil, groupId: String? = nil) async -> String? {
        let agent = kind == .terminal ? CodingAgent.claude : newThreadAgent(projectId)
        do {
            // Claude is not named: older daemons do not know the key.
            let thread = agent == CodingAgent.claude
                ? try await client.createThread(projectId: projectId, kind: kind, worktree: worktree, branch: branch, groupId: groupId)
                : try await client.createThread(projectId: projectId, kind: kind, worktree: worktree, branch: branch, groupId: groupId, agent: agent)
            apply(.threadUpserted(thread))
            return thread.id
        } catch where HumanError.mayHaveArrived(error) {
            lastError = Self.stillWorking("The \(kind == .terminal ? "terminal" : "thread") appears in the list when it's ready.", error)
            return nil
        } catch {
            lastError = AppError(kind == .terminal ? "Couldn't open a terminal" : "Couldn't create the thread", error)
            return nil
        }
    }

    /// No answer to something that takes the Mac a while: it may well finish.
    private static func stillWorking(_ outcome: String, _ error: any Error) -> AppError {
        AppError(message: "Your Mac may still be working on it. " + outcome, details: HumanError.describe(error).details)
    }

    /// Fork the thread's conversation into a new thread (only offered while `canFork`); returns its id.
    func fork(_ threadId: String) async -> String? {
        do {
            let thread = try await client.forkThread(threadId: threadId)
            apply(.threadUpserted(thread))
            return thread.id
        } catch where HumanError.mayHaveArrived(error) {
            lastError = Self.stillWorking("The fork appears in the list when it's ready.", error)
            return nil
        } catch {
            lastError = AppError("Couldn't fork", error)
            return nil
        }
    }

    /// "Start Claude" / "Resume Conversation" / "Retry Claude" in a terminal tab: types the command into its shell.
    @discardableResult
    func typeIntoTerminal(_ threadId: String, command: String) async -> Bool {
        do {
            try await client.typeIntoTerminal(threadId: threadId, command: command)
            return true
        } catch {
            lastError = AppError(command.hasPrefix("claude") ? "Couldn't start Claude" : "Couldn't type into the terminal", error)
            return false
        }
    }

    /// A new child terminal of the thread; returns it (the sheet opens it).
    func createTerminal(threadId: String) async -> AuxTerminal? {
        do {
            let t = try await client.createTerminal(threadId: threadId)
            apply(.terminalUpserted(t))
            return t
        } catch {
            lastError = AppError("Couldn't open a terminal", error)
            return nil
        }
    }

    func renameTerminal(_ terminalId: String, to title: String) async {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return }
        do {
            apply(.terminalUpserted(try await client.renameTerminal(terminalId: terminalId, title: title)))
        } catch {
            lastError = AppError("Couldn't rename the terminal", error)
        }
    }

    func deleteTerminal(_ terminalId: String) async {
        do {
            do {
                try await client.deleteTerminal(terminalId: terminalId)
            } catch let error as DaemonClientError where error.status == 404 {} // already gone
            apply(.terminalRemoved(terminalId: terminalId))
        } catch {
            lastError = AppError("Couldn't stop the terminal", error)
        }
    }

    /// Run an exit card's action (`ExitState`).
    @discardableResult
    func perform(_ exit: ExitState, on threadId: String) async -> Bool {
        switch exit.action {
        case .reopen: await resume(threadId)
        case .type(let command): await typeIntoTerminal(threadId, command: command)
        }
    }

    @discardableResult
    func renameThread(_ threadId: String, to title: String) async -> Bool {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return false }
        do {
            try await client.renameThread(threadId: threadId, title: title)
            return true
        } catch {
            lastError = AppError("Couldn't rename the thread", error)
            return false
        }
    }

    /// The user's choice of icon, or nil for the automatic one.
    @discardableResult
    func setIcon(_ threadId: String, _ kind: WorkKind?) async -> Bool {
        do {
            try await client.setThreadIcon(threadId: threadId, kind: kind?.rawValue)
            return true
        } catch let DaemonClientError.http(400, code, message) {
            // A daemon from before Thread.icon refuses the field: say what to do, like for a route it does not have.
            lastError = AppError("Couldn't change the icon", DaemonClientError.http(status: 501, code: code, message: message))
            return false
        } catch {
            lastError = AppError("Couldn't change the icon", error)
            return false
        }
    }

    func deleteThread(_ threadId: String, force: Bool = false, request: DeleteThreadRequest? = nil) async -> DeleteOutcome {
        let title = state.thread(threadId)?.title ?? "Thread"
        do {
            let response = try await client.deleteThread(threadId: threadId, force: force, request: request)
            // The daemon also sends `thread.deleted`; drop it now so the list does not wait for the event.
            apply(.threadRemoved(id: threadId))
            return .deleted(.thread(response, title: title))
        } catch let error as DaemonClientError where error.status == 409 && !force && request == nil {
            return .needsForce(HumanError.sentence(HumanError.stripIds(error.localizedDescription)))
        } catch where HumanError.mayHaveArrived(error) {
            return .failed(Self.stillWorking("The thread leaves the list when it's deleted.", error).message)
        } catch {
            return .failed(AppError("Couldn't delete the thread", error).message)
        }
    }

    func threadDeletePreview(_ threadId: String, force: Bool = false) async throws -> ThreadDeletePreview {
        try await client.threadDeletePreview(threadId: threadId, force: force)
    }

    func projectDeletePreview(_ projectId: String) async throws -> ProjectDeletePreview {
        try await client.projectDeletePreview(projectId: projectId)
    }

    func branches(projectId: String, query: String = "") async throws -> BranchList {
        try await client.listBranches(projectId: projectId, query: query)
    }

    /// Nest under `parent`, or `nil` = top level (remembered by the daemon). Checked against the same rules first.
    @discardableResult
    func moveThread(_ threadId: String, under parent: String?) async -> Bool {
        guard let t = state.thread(threadId) else { return false }
        if let parent {
            guard let p = state.thread(parent), ThreadNesting.canNest(t, under: p, in: state.threads) else { return false }
        }
        do {
            try await client.moveThread(threadId: threadId, parentThreadId: parent)
            return true
        } catch {
            lastError = AppError("Couldn't move the thread", error)
            return false
        }
    }

    // MARK: Groups (api-changes §10)

    /// A new group, last in order; returns it. The name is checked first (unique per project, ignoring case).
    @discardableResult
    func createGroup(projectId: String, name: String, color: ThreadGroupColor?) async -> ThreadGroup? {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if let problem = ThreadSections.nameProblem(name, existing: state.groups(inProject: projectId)) {
            lastError = AppError(message: problem)
            return nil
        }
        do {
            let group = try await client.createGroup(projectId: projectId, name: name, color: color)
            apply(.groupUpserted(group))
            return group
        } catch {
            lastError = AppError("Couldn't create the group", error)
            return nil
        }
    }

    @discardableResult
    func renameGroup(_ groupId: String, to name: String) async -> Bool {
        guard let group = state.group(groupId) else { return false }
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard name != group.name else { return true }
        if let problem = ThreadSections.nameProblem(name, existing: state.groups(inProject: group.projectID), except: groupId) {
            lastError = AppError(message: problem)
            return false
        }
        return await updateGroup(groupId, UpdateGroupRequest(collapsed: nil, color: nil, name: name, order: nil),
                                 failure: "Couldn't rename the group")
    }

    @discardableResult
    func setGroupColor(_ groupId: String, _ color: ThreadGroupColor) async -> Bool {
        await updateGroup(groupId, UpdateGroupRequest(collapsed: nil, color: color, name: nil, order: nil),
                          failure: "Couldn't change the color")
    }

    /// Move the group up (-1) or down (+1) among the project's groups.
    @discardableResult
    func moveGroup(_ groupId: String, by offset: Int) async -> Bool {
        guard let group = state.group(groupId) else { return false }
        let count = state.groups(inProject: group.projectID).count
        let target = min(max(group.order + offset, 0), max(count - 1, 0))
        guard target != group.order else { return false }
        return await updateGroup(groupId, UpdateGroupRequest(collapsed: nil, color: nil, name: nil, order: target),
                                 failure: "Couldn't move the group")
    }

    /// Fold or unfold a group. Stored by the daemon, so the Mac shows the same; shown at once (and kept while
    /// offline until the next snapshot), put back if the daemon refuses.
    func setGroupCollapsed(_ groupId: String, _ collapsed: Bool) async {
        guard let group = state.group(groupId), group.collapsed != collapsed else { return }
        apply(.groupUpserted(group.patched(["collapsed": .bool(collapsed)])))
        guard !isOffline else { return }
        do {
            apply(.groupUpserted(try await client.updateGroup(
                groupId: groupId, UpdateGroupRequest(collapsed: collapsed, color: nil, name: nil, order: nil))))
        } catch {
            if let now = state.group(groupId), now.collapsed == collapsed {
                apply(.groupUpserted(now.patched(["collapsed": .bool(!collapsed)])))
            }
            lastError = AppError(collapsed ? "Couldn't collapse the group" : "Couldn't expand the group", error)
        }
    }

    /// Delete a group: its threads become ungrouped, never deleted.
    @discardableResult
    func deleteGroup(_ groupId: String) async -> Bool {
        do {
            let response = try await client.deleteGroup(groupId: groupId)
            for id in response.threadIDS {
                if let t = state.thread(id), t.groupID == groupId { apply(.threadUpserted(t.patched(["groupId": nil]))) }
            }
            apply(.groupRemoved(groupId: groupId))
            return true
        } catch {
            lastError = AppError("Couldn't delete the group", error)
            return false
        }
    }

    /// Put the thread's tree (its root and every fork) into `groupId`, or no group (`nil`).
    @discardableResult
    func moveThread(_ threadId: String, toGroup groupId: String?) async -> Bool {
        guard state.thread(threadId) != nil else { return false }
        do {
            try await client.setThreadGroup(threadId: threadId, groupId: groupId)
            return true
        } catch {
            lastError = AppError("Couldn't move the thread", error)
            return false
        }
    }

    private func updateGroup(_ groupId: String, _ change: UpdateGroupRequest, failure: String) async -> Bool {
        do {
            apply(.groupUpserted(try await client.updateGroup(groupId: groupId, change)))
            return true
        } catch {
            lastError = AppError(failure, error)
            return false
        }
    }

    func listFolder(_ path: String) async throws -> DirListResponse { try await client.listFolder(path) }

    /// The project of the Mac's folder at `path`; nil: `lastError` says why not.
    func addProject(path: String) async -> Project? {
        do {
            let project = try await client.addProject(path: path)
            apply(.projectUpserted(project))
            return project
        } catch where HumanError.mayHaveArrived(error) {
            lastError = Self.stillWorking("The project appears in the list when it's ready.", error)
        } catch {
            lastError = AppError("Couldn't add the project", error)
        }
        return nil
    }

    @discardableResult
    func renameProject(_ projectId: String, to name: String) async -> Bool {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return false }
        do {
            try await client.renameProject(projectId: projectId, name: name)
            return true
        } catch {
            lastError = AppError("Couldn't rename the project", error)
            return false
        }
    }

    /// Running project removals (202 + job), by project id: the delete sheet shows their progress.
    private(set) var projectJobs: [String: Job] = [:]
    @ObservationIgnored var jobPollInterval: Duration = .seconds(1)

    func deleteProject(_ projectId: String, force: Bool = false) async -> DeleteOutcome {
        let name = state.project(projectId)?.name ?? "Project"
        do {
            switch try await client.deleteProject(projectId: projectId, force: force) {
            case .done(let response?):
                apply(.projectRemoved(id: projectId))
                return .deleted(.project(response, name: name))
            case .done(nil):
                apply(.projectRemoved(id: projectId))
                return .deleted(DeleteReceipt(title: name, keptPaths: [], removedPaths: [], deletedBranches: []))
            case .job(let job):
                // A large project (QA P1): follow the job, through reconnects, to its receipt.
                projectJobs[projectId] = job
                defer { projectJobs[projectId] = nil }
                let client = self.client
                let final = await JobFollower.follow(job, interval: jobPollInterval,
                                                     fetch: { try await client.job(id: $0) },
                                                     latest: { [weak self] in self?.projectJobs[projectId] },
                                                     update: { [weak self] in self?.projectJobs[projectId] = $0 })
                switch final.state {
                case .succeeded:
                    apply(.projectRemoved(id: projectId))
                    if let r = final.result { return .deleted(.project(r, name: name)) }
                    return .deleted(DeleteReceipt(title: name, keptPaths: [], removedPaths: [], deletedBranches: []))
                case .failed:
                    // What was removed before the failure stays removed: show that before offering Retry.
                    if let snapshot = try? await client.fetchState() { apply(.snapshot(snapshot)) }
                    return .failed(final.failureText)
                case .running:
                    return .failed("The removal is still running on your Mac; its result appears when it ends.")
                }
            }
        } catch let error as DaemonClientError where error.status == 409 && !force {
            return .needsForce(HumanError.sentence(HumanError.stripIds(error.localizedDescription)))
        } catch {
            return .failed(AppError("Couldn't remove the project", error).message)
        }
    }

    /// Take the session over from another terminal: returns the daemon's refusal, or nil on success.
    func takeover(_ threadId: String, confirmed: OpenElsewhere) async -> ProcessCheckRefusal? {
        do {
            try await client.takeoverThread(threadId: threadId, processes: confirmed.confirmedProcesses)
            return nil
        } catch {
            return ProcessCheckRefusal(error)
        }
    }

    /// One-click human answer to the folder-trust dialog (Q12: never automatic).
    @discardableResult
    func trust(_ threadId: String) async -> Bool {
        do {
            try await client.trustThread(threadId: threadId)
            return true
        } catch {
            lastError = AppError("Couldn't trust the folder", error)
            return false
        }
    }

    // MARK: Derived

    func transcript(threadId: String, agentId: String?) -> [TranscriptMessage] {
        feed(threadId: threadId, agentId: agentId).messages
    }

    /// The TUI's working / done line for a thread, if the daemon reported one.
    func activity(threadId: String) -> ThreadActivity? { state.activity(threadId) }

    func treeRows(projectId: String) -> [ThreadTreeRow] {
        ThreadTree.rows(for: state.threads(inProject: projectId))
    }

    /// Projects: pinned first, then by name, so a project keeps its place while its threads change. The terminals of
    /// no project come last, while there are some.
    var sortedProjects: [Project] {
        state.projects.filter { !$0.isHome || !state.threads(inProject: $0.id).isEmpty }.sorted { a, b in
            if a.isHome != b.isHome { return b.isHome }
            if a.pinned != b.pinned { return a.pinned }
            return a.name.localizedStandardCompare(b.name) == .orderedAscending
        }
    }

    /// Subagents for the agent strip (main is implicit): starting/running ones, plus
    /// those that ended within the last hour. Live first, then newest.
    func stripAgents(threadId: String, now: Date = .now) -> [Agent] {
        state.agents(forThread: threadId)
            .filter { a in
                a.kind == .subagent
                    && (a.isLive || a.endedDate.map { now.timeIntervalSince($0) < 3600 } == true)
            }
            .sorted { a, b in
                if a.isLive != b.isLive { return a.isLive }
                return a.startedAt > b.startedAt
            }
    }

    func runningAgents(threadId: String) -> [Agent] {
        state.liveAgents(forThread: threadId)
    }

    func agentCounts(threadId: String) -> (finished: Int, failed: Int, interrupted: Int) {
        let all = state.agents(forThread: threadId)
        return (all.count { $0.status == .done }, all.count { $0.status == .failed },
                all.count { $0.status == .interrupted || $0.status == .stopped })
    }
}
