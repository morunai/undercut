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
    /// `live`, as the store handed it over.
    @ObservationIgnored private var liveHeld: LiveReply?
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
        let state = Self.signposter.beginInterval("group", "\(self.messages.count) messages")
        if let firstChanged { grouper.replace(at: firstChanged, in: messages) } else { grouper.append(messages) }
        Self.signposter.endInterval("group", state)
        // The user's next message: what Claude was writing is over.
        if new.contains(where: { $0.kind == .user }) { liveHeld = nil }
        settleLive()
        sync()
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
        set(TranscriptMerge.older(page.messages, before: messages))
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
}

/// The replies being written in all threads, also those whose chat is not open: opened halfway, it shows all of the text.
struct LiveReplies {
    private var replies: [String: LiveReply] = [:]

    subscript(threadId: String) -> LiveReply? { replies[threadId] }

    /// The thread's reply with `p` added; nil when a part is missing (then the finished message is waited for).
    mutating func take(_ p: LivePart) -> LiveReply? {
        if p.part == 0 {
            replies[p.threadId] = LiveReply(sessionId: p.sessionId, messageId: p.messageId, text: p.text, isFinal: p.isFinal)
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

    init(_ item: ChatItem) {
        id = item.id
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
}
