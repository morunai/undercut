import Foundation
import Observation
import os

/// One transcript (main session or a subagent) and its chat items, kept by `AppStore` outside `DaemonState` so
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
    private(set) var items: [ChatItem] = []
    /// `items` boxed with their id computed once: the chat's ForEach reads ids of every row on each update, and
    /// copying a box is a retain instead of copying a whole `TranscriptMessage`.
    private(set) var rows: [ChatRowBox] = []
    /// Cursor of the page before `messages.first` (nil: the start of the transcript is held, or not loaded yet).
    private(set) var olderCursor: String?
    /// Session the held messages belong to (from the last fetched page; nil until one is fetched).
    private(set) var sessionId: String?
    @ObservationIgnored private var index: [String: Int] = [:]
    @ObservationIgnored private var grouper = ChatGrouper()
    /// Messages the last update ran through the grouper (tests, signposts).
    @ObservationIgnored private(set) var lastRegroupCount = 0

    var hasOlder: Bool { olderCursor != nil }

    static let signposter = OSSignposter(subsystem: "dev.ccx.ios", category: "Transcript")

    func append(_ new: [TranscriptMessage]) {
        guard !new.isEmpty else { return }
        let grouped = grouper.count
        var firstChanged: Int?
        for m in new {
            if let i = index[m.uuid] {
                messages[i] = m
                if i < grouped { firstChanged = min(firstChanged ?? i, i) }
            } else {
                index[m.uuid] = messages.count
                messages.append(m)
            }
        }
        let state = Self.signposter.beginInterval("group", "\(self.messages.count) messages")
        if let firstChanged { grouper.replace(at: firstChanged, in: messages) } else { grouper.append(messages) }
        Self.signposter.endInterval("group", state)
        sync()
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
        sync()
    }

    /// Bring `items` / `rows` up to the grouper: unchanged leading rows keep their boxes, rows patched in place
    /// (a tool result inside an earlier group) get a new box, everything after the stable prefix is replaced.
    private func sync() {
        let stable = min(grouper.stablePrefix, items.count)
        for i in grouper.patched where i < stable {
            items[i] = grouper.committed[i]
            rows[i] = ChatRowBox(items[i])
        }
        let fresh = Array(grouper.committed[stable...]) + grouper.tail
        items.replaceSubrange(stable..., with: fresh)
        rows.replaceSubrange(stable..., with: fresh.map(ChatRowBox.init))
        grouper.markSynced()
        lastRegroupCount = grouper.lastProcessed
    }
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
