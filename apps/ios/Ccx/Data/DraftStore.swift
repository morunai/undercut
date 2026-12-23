import Foundation

/// The drafts of all threads: in memory while the app runs, and one small file each so they outlive it.
@MainActor
final class DraftStore {
    private var drafts: [String: ComposerDraft] = [:]
    private var saves: [String: Task<Void, Never>] = [:]
    private let client: any DaemonClient
    /// nil: nothing is written (tests).
    private let folder: URL?
    /// Files kept; the oldest beyond this go.
    static let maxSaved = 50
    /// The sample attachments of a mock screenshot were added.
    var sampled = false

    init(client: any DaemonClient, folder: URL? = nil) {
        self.client = client
        self.folder = folder
        load()
    }

    subscript(threadId: String) -> ComposerDraft {
        if let draft = drafts[threadId] { return draft }
        let draft = ComposerDraft(threadId: threadId, client: client) { [weak self] in self?.save($0) }
        drafts[threadId] = draft
        return draft
    }

    /// Connected: uploads that did not finish go on.
    func resume() {
        for draft in drafts.values { draft.resume() }
    }

    /// The thread was deleted.
    func remove(_ threadId: String) {
        saves.removeValue(forKey: threadId)?.cancel()
        drafts.removeValue(forKey: threadId)?.stop(discarding: true)
        if let file = file(threadId) { try? FileManager.default.removeItem(at: file) }
    }

    /// Writes what changed a moment ago.
    func flush() {
        for id in Array(saves.keys) { write(id) }
    }

    /// Another store takes over.
    func close() {
        flush()
        for draft in drafts.values { draft.stop() }
    }

    /// Deletes copies no draft needs, left by a run that ended while it was reading them. The drafts of the other Macs
    /// need theirs.
    func sweepFiles() {
        var kept = Set(drafts.values.flatMap(\.saved.attachments).compactMap(\.staged))
        let support = (try? FileManager.default.contentsOfDirectory(at: StagedFile.support, includingPropertiesForKeys: nil)) ?? []
        for other in support where other.lastPathComponent.hasPrefix("drafts") && other.lastPathComponent != folder?.lastPathComponent {
            kept.formUnion(Self.saved(in: other).flatMap(\.1.attachments).compactMap(\.staged))
        }
        StagedFile.sweep(keeping: kept)
    }

    // MARK: Files

    /// Each Mac has its own: a draft's files go to the Mac its thread is on. `mac` nil: the mock daemon.
    static func folder(mac: URL?) -> URL {
        let name = mac.map { $0.absoluteString.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "" } ?? "mock"
        return StagedFile.support.appending(path: "drafts-" + name, directoryHint: .isDirectory)
    }

    private static func saved(in folder: URL) -> [(URL, SavedDraft)] {
        ((try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []).compactMap { file in
            (try? JSONDecoder().decode(SavedDraft.self, from: Data(contentsOf: file))).map { (file, $0) }
        }
    }

    private func file(_ threadId: String) -> URL? {
        guard let name = threadId.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else { return nil }
        return folder?.appending(path: name + ".json")
    }

    private func load() {
        guard let folder else { return }
        let saved = Self.saved(in: folder).sorted { $0.1.changedAt > $1.1.changedAt }
        for (_, draft) in saved.prefix(Self.maxSaved) { self[draft.threadId].restore(draft) }
        for (file, _) in saved.dropFirst(Self.maxSaved) { try? FileManager.default.removeItem(at: file) }
    }

    private func save(_ draft: ComposerDraft) {
        let id = draft.threadId
        guard folder != nil, drafts[id] === draft, saves[id] == nil else { return }
        saves[id] = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(300))
            if !Task.isCancelled { self?.write(id) }
        }
    }

    private func write(_ threadId: String) {
        saves.removeValue(forKey: threadId)?.cancel()
        guard let folder, let file = file(threadId), let draft = drafts[threadId] else { return }
        let saved = draft.saved
        if saved.text.isEmpty, saved.attachments.isEmpty {
            try? FileManager.default.removeItem(at: file)
            return
        }
        guard let data = try? JSONEncoder().encode(saved) else { return }
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}
