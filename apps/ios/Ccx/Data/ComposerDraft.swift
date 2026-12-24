import Foundation
import Observation
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// What is being written to one thread: the text and the photos and files for the next prompt. It belongs to the store,
/// not to the composer, so it stays (and its uploads go on) when the chat closes; `DraftStore` keeps it across launches.
@MainActor
@Observable
final class ComposerDraft {
    let threadId: String
    private(set) var text = ""
    /// The user asked for a slash command (menu, or typed "/" into an empty field): sent with `asCommand`.
    private(set) var isCommand = false
    /// Each is sent to the Mac as soon as it is picked.
    private(set) var attachments: [ComposerAttachment] = []
    /// Picks still being read or converted (a photo loading from iCloud), items left per batch: Send waits for
    /// them too, and a batch can be cancelled from its chip.
    private(set) var picking: [UUID: Int] = [:]
    private(set) var sending = false
    /// What is on its way: out of the field, and back in it when it was not delivered.
    @ObservationIgnored private var leaving: (text: String, isCommand: Bool, attachments: [ComposerAttachment])?
    /// Why the daemon refused the last send (a dialog, a permission) or a file could not be added; until the next edit.
    private(set) var problem: String?

    @ObservationIgnored private var pickTasks: [UUID: Task<Void, Never>] = [:]
    /// Each chip's upload, cancelled when the chip is removed.
    @ObservationIgnored private var uploads: [UUID: Task<Void, Never>] = [:]
    @ObservationIgnored private let client: any DaemonClient
    @ObservationIgnored private let changed: @MainActor (ComposerDraft) -> Void
    /// Between two tries of an upload that failed on the way.
    @ObservationIgnored var retryDelay: Duration = .seconds(2)

    init(threadId: String, client: any DaemonClient, changed: @escaping @MainActor (ComposerDraft) -> Void = { _ in }) {
        self.threadId = threadId
        self.client = client
        self.changed = changed
    }

    var hasText: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    var isEmpty: Bool { !hasText && attachments.isEmpty && picking.isEmpty }
    /// Everything in it has reached the Mac.
    var isReady: Bool { !isEmpty && !sending && picking.isEmpty && attachments.allSatisfy { $0.path != nil } }

    // MARK: Text

    func edit(_ new: String) {
        guard new != text else { return }
        problem = nil
        isCommand = SlashCommandIntent.after(edit: text, to: new, wasCommand: isCommand)
        text = new
        changed(self)
    }

    /// "Slash command" in the menu.
    func startCommand() {
        if !text.hasPrefix("/") { text = "/" + text }
        isCommand = true
        changed(self)
    }

    // MARK: Sending

    /// Empties it and sends that; what was not delivered comes back, with the reason in `problem`.
    func send(through store: AppStore, interrupting: Bool = false) async -> PromptOutcome? {
        guard isReady else { return nil }
        let sentText = text
        let sentIds = Set(attachments.map(\.id))
        let prompt = Attachments.prompt(text: text, paths: attachments.compactMap(\.path))
        let asCommand = isCommand && sentIds.isEmpty && prompt.hasPrefix("/")
        sending = true
        problem = nil
        leaving = (text, isCommand, attachments)
        text = ""
        isCommand = false
        attachments = []
        let outcome = await store.sendPrompt(prompt, to: threadId, asCommand: asCommand,
                                             interrupting: interrupting,
                                             arrivedLate: { [weak self] in self?.delivered(sentText, sentIds) })
        sending = false
        if case .sent = outcome {} else { takeBack() }
        leaving = nil
        changed(self)
        switch outcome {
        case .sent: break
        case .refused(let why): problem = "Not sent: \(why)"
        case .failed(let why), .unsure(let why): problem = why
        }
        return outcome
    }

    /// In front of what was typed or picked since.
    private func takeBack() {
        guard let leaving else { return }
        if hasText {
            text = leaving.text + "\n" + text
        } else {
            text = leaving.text
            isCommand = leaving.isCommand
        }
        attachments = leaving.attachments + attachments
    }

    /// It turned up after all. What was typed or picked since stays for the next prompt.
    private func delivered(_ sentText: String, _ sentIds: Set<UUID>) {
        if text == sentText {
            text = ""
            isCommand = false
        }
        attachments.removeAll { sentIds.contains($0.id) }
        problem = nil
        changed(self)
    }

    // MARK: Keeping

    var saved: SavedDraft {
        // With what is on its way: the app can end before the answer.
        let whole = [leaving?.text ?? "", text].filter { !$0.isEmpty }.joined(separator: "\n")
        return SavedDraft(threadId: threadId, text: String(whole.prefix(SavedDraft.maxText)), isCommand: leaving?.isCommand ?? isCommand,
                          attachments: (leaving?.attachments ?? []) + attachments, changedAt: .now)
    }

    func restore(_ saved: SavedDraft) {
        text = saved.text
        isCommand = saved.isCommand
        attachments = saved.attachments
    }

    /// The Mac can be reached (again): send what has not arrived, and let go of what the Mac has deleted meanwhile.
    func resume(now: Date = .now) {
        let expired = attachments.filter { $0.isExpired(now: now) }
        if !expired.isEmpty {
            attachments.removeAll { a in expired.contains { $0.id == a.id } }
            report(["\(expired.map(\.name).joined(separator: ", ")) waited too long and your Mac deleted it. Attach it again."])
            changed(self)
        }
        for a in attachments where a.path == nil { upload(a.id) }
    }

    /// Stops its work: the store is closing, or (`discarding`) the thread is gone and its files with it.
    func stop(discarding: Bool = false) {
        for task in pickTasks.values { task.cancel() }
        for task in uploads.values { task.cancel() }
        if discarding { for a in attachments { a.stagedFile.map(StagedFile.discard) } }
    }
}

/// A draft on disk.
struct SavedDraft: Codable, Sendable {
    /// Longer text is kept only this far.
    static let maxText = 200_000

    var threadId: String
    var text: String
    var isCommand: Bool
    var attachments: [ComposerAttachment]
    var changedAt: Date
}

// MARK: - Attachments

/// A copy of a pick, ready to upload (`StagedFile`), with the chip's thumbnail.
struct Staged: Sendable {
    let file: URL
    let name: String
    let thumbnail: Data?
}

private enum Staging: Sendable {
    case ready(Staged)
    case problem(String)
}

extension ComposerDraft {
    /// Adds the chip and streams the copy to the Mac. Returns why it could not be added.
    @discardableResult
    func attach(_ staged: Staged) -> String? {
        guard !full else {
            StagedFile.discard(staged.file)
            return fullProblem
        }
        let item = ComposerAttachment(name: Attachments.uniqueName(staged.name, taken: attachments.map(\.name)),
                                      thumbnail: staged.thumbnail, staged: StagedFile.relativePath(staged.file))
        attachments.append(item)
        changed(self)
        upload(item.id)
        return nil
    }

    func remove(_ id: UUID) {
        uploads[id]?.cancel()
        uploads[id] = nil
        attachments.first { $0.id == id }?.stagedFile.map(StagedFile.discard)
        attachments.removeAll { $0.id == id }
        changed(self)
    }

    /// Sends the staged copy, which is deleted once the Mac has it. An upload that fails on the way is tried again; the
    /// chip then stays, to be retried by hand or with the next connection. What the daemon refuses is taken out.
    func upload(_ id: UUID) {
        guard uploads[id] == nil, let item = attachments.first(where: { $0.id == id }), item.path == nil else { return }
        guard let file = item.stagedFile, FileManager.default.fileExists(atPath: file.path) else {
            attachments.removeAll { $0.id == id }
            changed(self)
            return report(["Couldn't send \(item.name). Attach it again."])
        }
        set(id, .uploading)
        uploads[id] = Task {
            for attempt in 1...3 {
                do {
                    let path = try await client.upload(fileAt: file, name: item.name, threadId: threadId)
                    guard !Task.isCancelled else { return }
                    uploads[id] = nil
                    set(id, .ready(path: path))
                    changed(self)
                    StagedFile.discard(file)
                    return
                } catch {
                    guard !Task.isCancelled else { return }
                    if Attachments.isRefusal(error) {
                        remove(id)
                        return report([Attachments.failure(item.name, error)])
                    }
                    if attempt < 3 { try? await Task.sleep(for: retryDelay) }
                    guard !Task.isCancelled else { return }
                }
            }
            uploads[id] = nil
            set(id, .failed)
        }
    }

    private func set(_ id: UUID, _ state: ComposerAttachment.State) {
        guard let i = attachments.firstIndex(where: { $0.id == id }) else { return }
        attachments[i].state = state
        if case .ready = state {
            attachments[i].staged = nil
            attachments[i].sentAt = .now
        }
    }

    /// Problems are added to what the line already says, each once (a later add never hides an earlier one).
    func report(_ problems: [String]) {
        var all = problem.map { [$0] } ?? []
        for p in problems where !all.contains(where: { $0.contains(p) }) { all.append(p) }
        if !all.isEmpty { problem = all.joined(separator: " ") }
    }

    /// Runs one pick (photos, files, camera, paste) as a batch of `count` items that its chip can cancel.
    func startBatch(_ count: Int, _ work: @escaping @MainActor (UUID) async -> Void) {
        guard count > 0 else { return }
        let id = UUID()
        picking[id] = count
        pickTasks[id] = Task {
            await work(id)
            picking[id] = nil
            pickTasks[id] = nil
        }
    }

    /// Stops waiting for a batch at once (Send is free again); what it still produces is thrown away.
    func cancelBatch(_ id: UUID) {
        pickTasks[id]?.cancel()
        pickTasks[id] = nil
        picking[id] = nil
    }

    /// One item of a batch is done. False when the batch was cancelled: drop the item.
    private func itemDone(_ batch: UUID) -> Bool {
        guard let left = picking[batch], !Task.isCancelled else { return false }
        picking[batch] = left - 1
        return true
    }

    private var full: Bool { attachments.count >= Attachments.maxCount }
    private var fullProblem: String { "Up to \(Attachments.maxCount) photos or files per message." }

    func addPhotos(_ items: [PhotosPickerItem], batch: UUID) async {
        var problems: [String] = []
        for item in items {
            if full { problems.append(fullProblem); break }
            var staged: Staged?
            if item.supportedContentTypes.contains(where: { $0.conforms(to: .movie) }) {
                var problem: String?
                if let video = try? await item.loadTransferable(type: PickedVideo.self) {
                    switch await Self.stageVideo(video.file) {
                    case .ready(let ready): staged = ready
                    case .problem(let why): problem = why
                    }
                }
                guard itemDone(batch) else { staged.map { StagedFile.discard($0.file) }; return }
                if let staged { problem = attach(staged) } else if problem == nil { problem = "Couldn't read a video." }
                if let problem { problems.append(problem) }
                continue
            }
            if let data = try? await item.loadTransferable(type: Data.self) {
                staged = await Self.stageImage(data, name: "Photo.jpg")
            }
            guard itemDone(batch) else { staged.map { StagedFile.discard($0.file) }; return }
            guard let staged else { problems.append("Couldn't read a photo."); continue }
            if let problem = attach(staged) { problems.append(problem) }
        }
        report(problems)
    }

    /// A photo from the camera or the clipboard, encoded off the main thread (JPEG keeps its orientation, which
    /// the conversion applies).
    func addImage(_ image: UIImage, name: String, batch: UUID) async {
        if full { return report([fullProblem]) }
        let staged = await Self.stageImage(image, name: name)
        guard itemDone(batch) else { staged.map { StagedFile.discard($0.file) }; return }
        guard let staged else { return report(["Couldn't read that image."]) }
        report([attach(staged)].compactMap { $0 })
    }

    /// Files from the Files app (iCloud Drive, On My iPhone, other apps' providers): sent as they are, except
    /// images Claude can't read (HEIC…), which go as JPEG.
    func addFiles(_ urls: [URL], batch: UUID) async {
        var problems: [String] = []
        for url in urls {
            if full { problems.append(fullProblem); break }
            let scoped = url.startAccessingSecurityScopedResource()
            let result = await Self.stageFile(url)
            if scoped { url.stopAccessingSecurityScopedResource() }
            guard itemDone(batch) else {
                if case .ready(let staged) = result { StagedFile.discard(staged.file) }
                return
            }
            switch result {
            case .ready(let staged): if let problem = attach(staged) { problems.append(problem) }
            case .problem(let problem): problems.append(problem)
            }
        }
        report(problems)
    }

    /// Off the main thread: an upright JPEG of at most 2048 px, written to a staged file, and its thumbnail.
    nonisolated static func stageImage(_ data: Data, name: String) async -> Staged? {
        await Task.detached(priority: .userInitiated) { () -> Staged? in
            guard let jpeg = Attachments.jpeg(from: data), let file = try? StagedFile.write(jpeg, name: name) else { return nil }
            return Staged(file: file, name: name, thumbnail: Attachments.jpeg(from: jpeg, maxPixel: 168, quality: 0.7))
        }.value
    }

    private nonisolated static func stageImage(_ image: UIImage, name: String) async -> Staged? {
        await Task.detached(priority: .userInitiated) { () -> Staged? in
            guard let data = image.jpegData(compressionQuality: 0.95) else { return nil }
            guard let jpeg = Attachments.jpeg(from: data), let file = try? StagedFile.write(jpeg, name: name) else { return nil }
            return Staged(file: file, name: name, thumbnail: Attachments.jpeg(from: jpeg, maxPixel: 168, quality: 0.7))
        }.value
    }

    /// A staged copy of a video, made smaller when it is big.
    private nonisolated static func stageVideo(_ copy: URL) async -> Staging {
        do {
            let file = try await VideoShrinker.shrink(copy)
            return .ready(Staged(file: file, name: file.lastPathComponent, thumbnail: await VideoShrinker.thumbnail(file)))
        } catch VideoShrinker.Failure.tooLong {
            return .problem("Couldn't send \(copy.lastPathComponent): it's too long. Trim it and try again.")
        } catch VideoShrinker.Failure.notMade {
            return .problem("Couldn't prepare \(copy.lastPathComponent). Keep the app open and try again.")
        } catch {
            return .problem("Couldn't read \(copy.lastPathComponent).")
        }
    }

    /// Off the main thread: a copy of the file (streamed by the upload, never read whole), or a JPEG of an image
    /// Claude can't read.
    private nonisolated static func stageFile(_ url: URL) async -> Staging {
        if UTType(filenameExtension: url.pathExtension)?.conforms(to: .movie) == true {
            let copy = await Task.detached(priority: .userInitiated) { try? StagedFile.copy(url, name: url.lastPathComponent) }.value
            guard let copy else { return .problem("Couldn't read \(url.lastPathComponent).") }
            return await stageVideo(copy)
        }
        return await stageOtherFile(url)
    }

    private nonisolated static func stageOtherFile(_ url: URL) async -> Staging {
        await Task.detached(priority: .userInitiated) { () -> Staging in
            let name = url.lastPathComponent
            let values = try? url.resourceValues(forKeys: [.fileSizeKey, .isDirectoryKey, .isPackageKey])
            if values?.isDirectory == true || values?.isPackage == true {
                return .problem("Couldn't send \(name): folders can't be sent, zip it first.")
            }
            if let size = values?.fileSize, size > Attachments.maxBytes {
                return .problem("Couldn't send \(name): it's over 50 MB.")
            }
            let type = UTType(filenameExtension: url.pathExtension)
            // An image Claude can't read goes as JPEG; one ImageIO can't decode either (SVG) goes as it is.
            if let type, type.conforms(to: .image), !Attachments.claudeReads(type), let jpeg = Attachments.jpeg(fromFile: url) {
                let jpegName = Attachments.jpegName(name)
                guard let file = try? StagedFile.write(jpeg, name: jpegName) else { return .problem("Couldn't read \(name).") }
                return .ready(Staged(file: file, name: jpegName,
                                     thumbnail: Attachments.jpeg(from: jpeg, maxPixel: 168, quality: 0.7)))
            }
            guard let file = try? StagedFile.copy(url, name: name) else { return .problem("Couldn't read \(name).") }
            let thumbnail = type?.conforms(to: .image) == true
                ? Attachments.jpeg(fromFile: file, maxPixel: 168, quality: 0.7) : nil
            return .ready(Staged(file: file, name: name, thumbnail: thumbnail))
        }.value
    }
}
