import Foundation
import Observation
import os

/// One transcript (main session or a subagent) and its chat items, kept by `AppStore` outside `DaemonState` so
/// only the chat showing it re-renders when a message streams in. Upserts by uuid in O(1).
///
/// History is paged (GET /v1/threads/:id/transcript serves the newest page; `olderCursor` loads the page before
/// what is held) and scoped to one session: a fetch that reports another session replaces what is held.
/// Appends regroup only the tail: from the last user message before the first change (every turn boundary resets
/// the grouping), so a streamed message costs one turn, not the whole transcript.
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
    /// Messages regrouped by the last update (tests, signposts).
    @ObservationIgnored private(set) var lastRegroupCount = 0

    var hasOlder: Bool { olderCursor != nil }

    static let signposter = OSSignposter(subsystem: "dev.ccx.ios", category: "Transcript")

    func append(_ new: [TranscriptMessage]) {
        guard !new.isEmpty else { return }
        let heldCount = messages.count
        var firstChanged = messages.count
        for m in new {
            if let i = index[m.uuid] {
                messages[i] = m
                firstChanged = min(firstChanged, i)
            } else {
                index[m.uuid] = messages.count
                messages.append(m)
            }
        }
        regroup(from: firstChanged, heldCount: heldCount)
    }

    /// A fetched newest page plus what is held: older pages in front, anything that streamed in meanwhile behind
    /// (`TranscriptMerge.newest`). A page from another session replaces the held messages of the old one.
    func merge(page: TranscriptPage) {
        var held = messages
        let session = page.sessionID.isEmpty ? nil : page.sessionID
        if let session, let current = sessionId, current != session {
            held = held.filter { $0.sessionID == session }
            olderCursor = nil
        }
        let merged = TranscriptMerge.newest(cached: held, fetched: page.messages)
        if !merged.keptOlder { olderCursor = page.nextCursor }
        if let session { sessionId = session }
        set(merged.messages)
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
        regroup(from: 0)
    }

    /// Regroup `messages[cut...]`, where `cut` is the last user message at or before `firstChanged`, and keep the
    /// items (and row boxes) before it. Falls back to a full regroup when the tail has a tool result whose call is
    /// before the cut (it pairs with an earlier row).
    /// `heldCount`: messages grouped in `items` before this update (a new user message there starts after them).
    private func regroup(from firstChanged: Int, heldCount: Int = 0) {
        let state = Self.signposter.beginInterval("group", "\(self.messages.count) messages")
        defer { Self.signposter.endInterval("group", state) }
        if let cut = tailCut(firstChanged),
           let keep = cut == heldCount ? items.count : itemIndex(ofTurnStartingAt: cut) {
            let previousDate = items[..<keep].reversed().first { item in
                if case .note = item { return false }
                return item.date != nil
            }?.date
            let tail = ChatItem.grouped(from: Array(messages[cut...]), previousDate: previousDate)
            items.replaceSubrange(keep..., with: tail)
            rows.replaceSubrange(keep..., with: tail.map(ChatRowBox.init))
            lastRegroupCount = messages.count - cut
            return
        }
        items = ChatItem.grouped(from: messages)
        rows = items.map(ChatRowBox.init)
        lastRegroupCount = messages.count
    }

    private func tailCut(_ firstChanged: Int) -> Int? {
        guard firstChanged > 0, !items.isEmpty, firstChanged <= messages.count else { return nil }
        var cut = min(firstChanged, messages.count - 1)
        while cut > 0, messages[cut].kind != .user { cut -= 1 }
        guard cut > 0 else { return nil }
        let tail = messages[cut...]
        let uses = Set(tail.lazy.filter { $0.kind == .toolUse }.compactMap(\.toolUseID))
        if tail.contains(where: { $0.kind == .toolResult && $0.toolUseID.map { !uses.contains($0) } ?? false }) { return nil }
        return cut
    }

    /// Index in `items` where the user message at `messages[cut]` starts (its timestamp row, else its own row).
    private func itemIndex(ofTurnStartingAt cut: Int) -> Int? {
        let uuid = messages[cut].uuid
        guard let i = items.lastIndex(where: { $0.id == uuid }) else { return nil }
        if i > 0, case .timestamp(let id, _) = items[i - 1], id == uuid { return i - 1 }
        return i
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
