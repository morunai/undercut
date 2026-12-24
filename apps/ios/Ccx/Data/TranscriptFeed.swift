import Foundation
import Observation
import os

/// One transcript (main session or a subagent) and its chat items, kept by the store outside the daemon state so
/// only the chat showing it re-renders when a message streams in. Upserts by uuid in O(1).
///
/// History is paged (GET /v1/threads/:id/transcript serves the newest page; `olderCursor` loads the page before
/// what is held) and scoped to one session: a fetch that reports another session, or `switchSession`, replaces
/// what is held.
/// Grouping is incremental (`ChatGrouper`): an append costs the new messages and the open activity group, not the
/// turn or the transcript; rows before the change keep their boxes.
@MainActor
@Observable
final class TranscriptFeed {
    private(set) var messages: [TranscriptMessage] = []
    /// The chat items, boxed with their id computed once: the chat's ForEach reads ids of every row on each update, and
    /// copying a box is a retain instead of copying a whole `TranscriptMessage`.
    private(set) var rows: [ChatRowBox] = []
    /// Cursor of the page before `messages.first` (nil: the start of the transcript is held, or not loaded yet).
    private(set) var olderCursor: String?
    /// Session the held messages belong to (from the last fetched page; nil until one is fetched).
    private(set) var sessionId: String?
    /// Whether the newest page is here: only then does an empty chat mean "no messages".
    enum Load { case loading, loaded, failed }
    var load = Load.loading
    /// The reply Claude is writing now, as far as it got, until its finished message is held.
    private(set) var live: LiveReply?
    /// The message that took the place of `live` last: it is on screen already, so its row does not fade in.
    @ObservationIgnored private(set) var settledLive: String?
    /// Prompts sent while Claude works that it has not read yet, oldest first.
    private(set) var queued: [QueuedPrompt] = []
    /// Prompts on their way to the Mac, and those it took whose message is not here yet.
    private(set) var outgoing: [QueuedPrompt] = []
    /// `live`, as the store handed it over.
    @ObservationIgnored private var liveHeld: LiveReply?
    /// A prompt that may have been sent (`awaitUnsure`).
    @ObservationIgnored private var unsure: (prompt: QueuedPrompt, arrived: @MainActor () -> Void)?
    @ObservationIgnored private var index: [String: Int] = [:]
    @ObservationIgnored private var grouper: ChatGrouper
    /// Messages the last update ran through the grouper (tests, signposts).
    @ObservationIgnored private(set) var lastRegroupCount = 0

    var hasOlder: Bool { olderCursor != nil }
    var items: [ChatItem] { rows.map(\.item) }

    init(turnActions: Bool = true) {
        grouper = ChatGrouper(turnActions: turnActions)
    }

    static let signposter = OSSignposter(subsystem: "dev.ccx.ios", category: "Transcript")

    func append(_ new: [TranscriptMessage]) {
        guard !new.isEmpty else { return }
        let grouped = grouper.count
        let held = messages.count
        var firstChanged: Int?
        var fresh: [TranscriptMessage] = []
        for m in new {
            if let i = index[m.uuid] {
                if i >= held {
                    fresh[i - held] = m
                } else {
                    messages[i] = m
                    if i < grouped { firstChanged = min(firstChanged ?? i, i) }
                }
            } else {
                index[m.uuid] = held + fresh.count
                fresh.append(m)
            }
        }
        messages.append(contentsOf: fresh)
        // A chat opened before its session began learns it here: a later session (`/clear`) is told by it.
        if sessionId == nil, let session = fresh.first(where: { $0.agentID == nil })?.sessionID, !session.isEmpty { sessionId = session }
        settleQueue()
        let state = Self.signposter.beginInterval("group", "\(self.messages.count) messages")
        if let firstChanged { grouper.replace(at: firstChanged, in: messages) } else { grouper.append(messages) }
        Self.signposter.endInterval("group", state)
        // The user's next message: what Claude was writing is over.
        if new.contains(where: { $0.kind == .user }) { liveHeld = nil }
        settleLive()
        sync()
    }

    /// The user messages held that say `text`. Taken before a prompt is sent: they are not that prompt.
    func said(_ text: String) -> Set<String> {
        Set(messages.lazy.filter { QueuedPrompt.matches($0, text) }.map(\.uuid))
    }

    /// `text` was delivered into Claude Code's queue. `earlier`: `said(text)` from before it was sent (its message can
    /// be here before the daemon's answer).
    /// `id`: it was shown as `outgoing` under this one.
    func queue(_ text: String, earlier: Set<String>, id: UUID? = nil) {
        queued.append(QueuedPrompt(id: id ?? UUID(), text: text, earlier: earlier))
        settleQueue()
    }

    /// Shows `text` at the end of the chat from the tap on Send.
    func show(outgoing text: String) -> UUID {
        let prompt = QueuedPrompt(text: text, earlier: said(text))
        outgoing.append(prompt)
        return prompt.id
    }

    /// The Mac has answered. `arrives`: its message is about to come and takes its place; else it goes now.
    func settle(outgoing id: UUID, arrives: Bool, within limit: Duration = .seconds(10)) {
        guard arrives else { return outgoing.removeAll { $0.id == id } }
        Task { [weak self] in
            try? await Task.sleep(for: limit)
            self?.outgoing.removeAll { $0.id == id }
        }
    }

    /// The turn is over: what still waits was taken back in the terminal, or read without a trace.
    func clearQueue() {
        if !queued.isEmpty { queued = [] }
    }

    /// `text` was sent and the answer lost: `arrived` is called when its message turns up.
    func awaitUnsure(_ text: String, earlier: Set<String>, arrived: @escaping @MainActor () -> Void) {
        unsure = (QueuedPrompt(text: text, earlier: earlier), arrived)
    }

    func forgetUnsure() { unsure = nil }

    /// Prompts leave the queue when their message is in the transcript, each its own.
    private func settleQueue() {
        if let (prompt, arrived) = unsure, !said(prompt.text).isSubset(of: prompt.earlier) {
            unsure = nil
            arrived()
        }
        if !outgoing.isEmpty { outgoing.removeAll { !said($0.text).isSubset(of: $0.earlier) } }
        guard !queued.isEmpty else { return }
        var used: Set<String> = []
        let left = queued.filter { prompt in
            guard let m = messages.first(where: {
                !prompt.earlier.contains($0.uuid) && !used.contains($0.uuid) && QueuedPrompt.matches($0, prompt.text)
            }) else { return true }
            used.insert(m.uuid)
            return false
        }
        guard left.count != queued.count else { return }
        queued = left.map { QueuedPrompt(id: $0.id, text: $0.text, earlier: $0.earlier.union(used), sentAt: $0.sentAt) }
    }

    /// The reply being written now; nil when it stopped without a finished message (interrupted, connection lost).
    func show(live reply: LiveReply?) {
        if let reply, let held = sessionId, held != reply.sessionId { return }
        liveHeld = reply
        settleLive()
    }

    /// This row's text was on screen before its message arrived.
    func isSettledLive(_ row: ChatRowBox) -> Bool {
        if case .assistant(let m) = row.item { m.uuid == settledLive } else { false }
    }

    /// The transcript's message and the live text of the same reply arrive in either order, and share no id.
    private func settleLive() {
        guard let reply = liveHeld else {
            if live != nil { live = nil }
            return
        }
        if let m = messages.suffix(8).last(where: { $0.kind == .assistantText && reply.isPart(of: $0) }) {
            if live != nil { settledLive = m.uuid }
            liveHeld = nil
            live = nil
        } else if live != reply {
            live = reply
        }
    }

    /// A fetched newest page plus what is held: older pages in front, anything that streamed in meanwhile behind
    /// (`TranscriptMerge.newest`). `heldAtStart`: uuids held when the fetch started (default: all held now); only
    /// those can connect older history to the page. A page from another session replaces the held messages of the
    /// old one.
    func merge(page: TranscriptPage, heldAtStart: Set<String>? = nil) {
        var current = messages
        let session = page.sessionID.isEmpty ? nil : page.sessionID
        if let session, let held = sessionId, held != session {
            current = current.filter { $0.sessionID == session }
            olderCursor = nil
        }
        let merged = TranscriptMerge.newest(current: current, heldAtStart: heldAtStart ?? Set(messages.map(\.uuid)),
                                            fetched: page.messages)
        if !merged.keptOlder { olderCursor = page.nextCursor }
        if let session { sessionId = session }
        // Said before a prompt that was sent while this page was on its way: not that prompt.
        predates(page.messages)
        set(merged.messages)
    }

    /// The thread's active session is now `session`: keep only its messages (none, usually) until its newest page
    /// is fetched.
    func switchSession(to session: String) {
        sessionId = session
        olderCursor = nil
        if liveHeld?.sessionId != session { liveHeld = nil }
        set(messages.filter { $0.sessionID == session })
    }

    /// A fetched older page (`olderCursor`) goes in front.
    func prepend(page: TranscriptPage) {
        olderCursor = page.nextCursor
        // Said long ago: none of these is a prompt sent just now.
        let old = page.messages.map(\.uuid)
        for i in queued.indices { queued[i].earlier.formUnion(old) }
        for i in outgoing.indices { outgoing[i].earlier.formUnion(old) }
        unsure?.prompt.earlier.formUnion(old)
        set(TranscriptMerge.older(page.messages, before: messages))
    }

    /// Messages clearly older than a waiting prompt are not its own. The Mac's clock and this one can differ a little; a
    /// message as new as the prompt may be it.
    private func predates(_ page: [TranscriptMessage]) {
        func mark(_ prompt: inout QueuedPrompt) {
            let limit = prompt.sentAt - QueuedPrompt.clockSlack
            prompt.earlier.formUnion(page.lazy.filter { $0.ts < limit }.map(\.uuid))
        }
        for i in queued.indices { mark(&queued[i]) }
        for i in outgoing.indices { mark(&outgoing[i]) }
        if unsure != nil { mark(&unsure!.prompt) }
    }

    /// Back to empty (the cursor is no longer valid, the transcript is evicted).
    func reset() {
        olderCursor = nil
        sessionId = nil
        liveHeld = nil
        set([])
    }

    /// Tests: fetch-less convenience (`merge(page:)` with no cursor or session).
    func merge(fetched: [TranscriptMessage]) {
        merge(page: TranscriptPage(agentID: nil, messages: fetched, nextCursor: nil, sessionID: "", threadID: ""))
    }

    private func set(_ list: [TranscriptMessage]) {
        messages = list
        settleQueue()
        index = Dictionary(list.enumerated().map { ($1.uuid, $0) }, uniquingKeysWith: { _, b in b })
        let state = Self.signposter.beginInterval("group", "\(self.messages.count) messages")
        grouper.rebuild(list)
        Self.signposter.endInterval("group", state)
        settleLive()
        sync()
    }

    /// Bring `rows` up to the grouper: unchanged leading rows keep their boxes, rows patched in place
    /// (a tool result inside an earlier group) get a new box, everything after the stable prefix is replaced.
    private func sync() {
        let stable = min(grouper.stablePrefix, rows.count)
        for i in grouper.patched where i < stable {
            rows[i] = ChatRowBox(grouper.committed[i])
        }
        let fresh = Array(grouper.committed[stable...]) + grouper.tail
        rows.replaceSubrange(stable..., with: fresh.map(ChatRowBox.init))
        grouper.markSynced()
        lastRegroupCount = grouper.lastProcessed
    }
}

/// A prompt in Claude Code's queue.
struct QueuedPrompt: Identifiable, Equatable, Sendable {
    var id = UUID()
    let text: String
    fileprivate var earlier: Set<String>
    /// Epoch milliseconds, by this device's clock.
    var sentAt = Date.now.epochMs
    static let clockSlack = 60_000

    fileprivate static func matches(_ m: TranscriptMessage, _ text: String) -> Bool {
        guard m.kind == .user, m.agentID == nil, let said = m.text?.trimmingCharacters(in: .whitespacesAndNewlines),
              !said.isEmpty else { return false }
        let mine = text.trimmingCharacters(in: .whitespacesAndNewlines)
        // The transcript has the pictures themselves where the prompt had their paths.
        if (m.imageCount ?? 0) > 0, SentAttachments.withoutImageMarks(said) == SentAttachments(mine).text { return true }
        return said == mine || (m.truncated == true && mine.hasPrefix(said))
    }
}

/// A reply while Claude writes it (`transcript.partial`): whole lines of Markdown so far.
struct LiveReply: Equatable, Sendable {
    var sessionId: String
    var messageId: String
    var text: String
    /// Complete; its message is about to arrive.
    var isFinal: Bool
    /// The part expected next.
    fileprivate var next = 1

    /// The same reply as a transcript message, as far as either goes.
    func isPart(of m: TranscriptMessage) -> Bool {
        guard m.sessionID == sessionId, let whole = m.text else { return false }
        let mine = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let theirs = whole.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !mine.isEmpty else { return false }
        return theirs.hasPrefix(mine) || (m.truncated == true && !theirs.isEmpty && mine.hasPrefix(theirs))
    }
}

/// One event of a live reply.
struct LivePart: Equatable, Sendable {
    var threadId: String
    var sessionId: String
    var messageId: String
    var part: Int
    var text: String
    var isFinal: Bool
    /// All of parts 0 to `part`, for a client that just connected.
    var isWhole = false
}

/// The replies being written in all threads, also those whose chat is not open: opened halfway, it shows all of the text.
struct LiveReplies {
    private var replies: [String: LiveReply] = [:]

    subscript(threadId: String) -> LiveReply? { replies[threadId] }

    /// The thread's reply with `p` added; nil when a part is missing (then the finished message is waited for).
    mutating func take(_ p: LivePart) -> LiveReply? {
        if p.part == 0 || p.isWhole {
            replies[p.threadId] = LiveReply(sessionId: p.sessionId, messageId: p.messageId, text: p.text, isFinal: p.isFinal,
                                            next: p.part + 1)
        } else if var reply = replies[p.threadId], reply.messageId == p.messageId, reply.next == p.part {
            reply.text += p.text
            reply.isFinal = p.isFinal
            reply.next += 1
            replies[p.threadId] = reply
        } else {
            replies[p.threadId] = nil
        }
        return replies[p.threadId]
    }

    /// The turn is over. A complete reply stays: its message can arrive after this.
    mutating func turnEnded(_ threadId: String) {
        if replies[threadId]?.isFinal != true { replies[threadId] = nil }
    }

    /// Messages of the main transcript: the reply is over once its own is among them, or the user's next one. True then.
    mutating func ended(by messages: [TranscriptMessage], in threadId: String) -> Bool {
        guard let reply = replies[threadId],
              messages.contains(where: { $0.kind == .user || ($0.kind == .assistantText && reply.isPart(of: $0)) }) else { return false }
        replies[threadId] = nil
        return true
    }

    mutating func forget(_ threadId: String) { replies[threadId] = nil }
    mutating func forgetAll() { replies = [:] }
}

/// One chat row: an immutable `ChatItem` with its id.
final class ChatRowBox: Identifiable, Sendable {
    let id: String
    let item: ChatItem
    let role: TurnFold.Role

    init(_ item: ChatItem) {
        id = item.id
        role = item.role
        self.item = item
    }
}

/// Which chats are on screen, counted (a split can show one twice). Locked: the event pump asks from its own thread.
final class ShownTranscripts: @unchecked Sendable {
    private let lock = NSLock()
    private var counts: [TranscriptKey: Int] = [:]

    func add(_ key: TranscriptKey) { lock.withLock { counts[key, default: 0] += 1 } }

    func remove(_ key: TranscriptKey) {
        lock.withLock {
            let n = (counts[key] ?? 0) - 1
            counts[key] = n > 0 ? n : nil
        }
    }

    func contains(_ key: TranscriptKey) -> Bool { lock.withLock { counts[key] != nil } }

    var keys: Set<TranscriptKey> { lock.withLock { Set(counts.keys) } }
}
