import Foundation
import Observation
import os

/// One transcript (main session or a subagent) and its chat items, kept by `AppStore` outside `DaemonState` so
/// only the chat showing it re-renders when a message streams in. Upserts by uuid in O(1); the grouped items are
/// rebuilt once per batch.
@MainActor
@Observable
final class TranscriptFeed {
    private(set) var messages: [TranscriptMessage] = []
    private(set) var items: [ChatItem] = []
    /// `items` boxed with their id computed once: the chat's ForEach reads ids of every row on each update, and
    /// copying a box is a retain instead of copying a whole `TranscriptMessage`.
    private(set) var rows: [ChatRowBox] = []
    @ObservationIgnored private var index: [String: Int] = [:]

    static let signposter = OSSignposter(subsystem: "dev.ccx.ios", category: "Transcript")

    func append(_ new: [TranscriptMessage]) {
        guard !new.isEmpty else { return }
        var list = messages
        for m in new {
            if let i = index[m.uuid] {
                list[i] = m
            } else {
                index[m.uuid] = list.count
                list.append(m)
            }
        }
        set(list)
    }

    /// A fetched transcript plus anything that streamed in meanwhile.
    func merge(fetched: [TranscriptMessage]) {
        let known = Set(fetched.map(\.uuid))
        let list = fetched + messages.filter { !known.contains($0.uuid) }
        index = Dictionary(list.enumerated().map { ($1.uuid, $0) }, uniquingKeysWith: { _, b in b })
        set(list)
    }

    private func set(_ list: [TranscriptMessage]) {
        let state = Self.signposter.beginInterval("group", "\(list.count) messages")
        messages = list
        items = ChatItem.grouped(from: list)
        rows = items.map(ChatRowBox.init)
        Self.signposter.endInterval("group", state)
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
