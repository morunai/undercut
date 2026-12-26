import AppKit
import ImageIO

@MainActor
@Observable
final class ChatDraft {
    var text = "" {
        didSet {
            guard oldValue != text else { return }
            isCommand = SlashCommandIntent.after(edit: oldValue, to: text, wasCommand: isCommand)
            notice = nil
            changed()
        }
    }
    /// The text was typed as a slash command: it runs. A pasted path that starts with "/" does not.
    private(set) var isCommand = false
    /// Pictures that go with the text, as they lie in the uploads folder of the thread's Mac.
    private(set) var pictures: [Picture] = [] {
        didSet { if oldValue.map(\.path) != pictures.map(\.path) { changed() } }
    }
    /// Pictures on their way there.
    private(set) var attaching = 0
    private(set) var sending = false
    /// The turn is being stopped: until the status says so, or a moment later.
    private(set) var stopping = false
    private(set) var notice: String?
    /// The notice that says why Return did nothing.
    @ObservationIgnored private var blockNotice: String?
    /// How many messages were delivered: the chat goes to its end after each.
    private(set) var sent = 0
    /// Requests to put the cursor in the composer.
    private(set) var focusRequests = 0

    let threadId: String
    /// Something to keep changed (`ChatDrafts`).
    @ObservationIgnored fileprivate(set) var changed: () -> Void = {}

    struct Picture: Identifiable {
        let path: String
        var thumbnail: NSImage?
        var id: String { path }
    }

    init(threadId: String, saved: String = "", isCommand: Bool = false, isRemote: Bool = false) {
        self.threadId = threadId
        let sent = SentAttachments(saved)
        let paths = Self.pathLines(sent.files.map(\.path))
        text = !paths.isEmpty && saved.hasSuffix(paths) ? String(saved.dropLast(paths.count)) : sent.text
        self.isCommand = isCommand && text.hasPrefix("/")
        // The uploads folder is emptied after a week.
        pictures = sent.files.filter { isRemote || FileManager.default.fileExists(atPath: $0.path) }
            .map { Picture(path: $0.path, thumbnail: Self.thumbnail(URL(fileURLWithPath: $0.path))) }
    }

    /// The text as it was typed, and the pictures' paths: what is kept for the next launch.
    var kept: String { isEmpty ? "" : text + Self.pathLines(pictures.map(\.path)) }
    private static func pathLines(_ paths: [String]) -> String {
        paths.isEmpty ? "" : "\n\n" + SentAttachments.prompt(text: "", paths: paths)
    }

    /// The text and the pictures' paths, as Claude gets them.
    var prompt: String { SentAttachments.prompt(text: text, paths: pictures.map(\.path)) }
    var isEmpty: Bool { pictures.isEmpty && !text.contains { !$0.isWhitespace } }

    /// `upload` gives the path of a copy on the thread's Mac; nil when it did not get there (it said why).
    @discardableResult
    func attach(_ files: [URL], through upload: @escaping @MainActor ([URL]) async -> [String]?) -> Task<Void, Never> {
        attaching += 1
        return Task {
            defer { attaching -= 1 }
            for file in files {
                let readable = await Task.detached { Self.readable(file) }.value
                guard let path = await upload([readable])?.first else { continue }
                pictures.append(Picture(path: path, thumbnail: Self.thumbnail(file)))
            }
        }
    }

    /// A picture as Claude can read it: a HEIC photo (an iPhone's) goes as a JPEG copy, at most 2048 pixels on the
    /// long side and upright, as the iPhone app sends it. Any other, or one that cannot be converted, as it is.
    nonisolated static func readable(_ file: URL) -> URL {
        let options = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                       kCGImageSourceThumbnailMaxPixelSize: 2048] as CFDictionary
        guard !["png", "jpg", "jpeg", "gif", "webp"].contains(file.pathExtension.lowercased()),
              let source = CGImageSourceCreateWithURL(file as CFURL, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options),
              let folder = try? TerminalDrop.promiseDestination() else { return file }
        let copy = folder.appending(path: file.deletingPathExtension().lastPathComponent + ".jpg")
        guard let jpeg = CGImageDestinationCreateWithURL(copy as CFURL, "public.jpeg" as CFString, 1, nil) else { return file }
        CGImageDestinationAddImage(jpeg, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        return CGImageDestinationFinalize(jpeg) ? copy : file
    }

    /// A file that becomes text is on its way to the thread's Mac, or has arrived.
    func uploading(_ started: Bool) { attaching += started ? 1 : -1 }

    func remove(_ picture: Picture) { pictures.removeAll { $0.path == picture.path } }

    private static func thumbnail(_ file: URL) -> NSImage? {
        let options = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                       kCGImageSourceThumbnailMaxPixelSize: 160] as CFDictionary
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options) else { return nil }
        return NSImage(cgImage: image, size: .zero)
    }

    func focus() { focusRequests += 1 }

    /// Hands a key to the composer; false when it has none on screen (`ChatComposer`).
    @ObservationIgnored var type: (NSEvent) -> Bool = { _ in false }

    func isWorking(in model: AppModel) -> Bool {
        model.store.thread(threadId)?.status == .working || model.store.state.activity(threadId)?.state == .working
    }

    private func agent(in model: AppModel) -> String { model.store.thread(threadId)?.agentName ?? CodingAgent.name(nil) }

    /// The thread, while Main's chat is on show.
    private func shownThread(in model: AppModel) -> CcxThread? {
        model.store.thread(threadId).flatMap { model.showsChat($0) && model.chatAgent(for: $0) == nil && model.earlierSession(for: $0) == nil ? $0 : nil }
    }

    /// The dialog that is open in the terminal: what is typed would answer it.
    private func dialog(of thread: CcxThread, in model: AppModel) -> String? {
        if thread.awaitingTrust == true || model.store.state.pendingPermission(forThread: threadId) != nil {
            return "Answer \(thread.agentName)'s request first."
        }
        return thread.status == .needsInput ? "\(thread.agentName) is waiting for an answer in the terminal." : nil
    }

    private func reachesClaude(in model: AppModel) -> Bool {
        shownThread(in: model).map { dialog(of: $0, in: model) == nil } ?? false
    }

    /// Why nothing can be sent now, or nil.
    func blockReason(in model: AppModel) -> String? {
        guard let thread = shownThread(in: model) else { return nil }
        return dialog(of: thread, in: model) ?? thread.handoffBlock ?? (attaching > 0 ? "Still attaching. Send again in a moment." : nil)
    }

    /// `reason` is what `blockReason` says now: a notice about an earlier one follows it, or goes.
    func blockChanged(to reason: String?) {
        guard notice != nil, notice == blockNotice else { return }
        notice = reason
        blockNotice = reason
    }

    func canSend(in model: AppModel) -> Bool {
        !sending && attaching == 0 && reachesClaude(in: model) && !isEmpty
    }

    func canStop(in model: AppModel) -> Bool { isWorking(in: model) && reachesClaude(in: model) }

    /// Take the snapshot before yielding. Another Return cannot submit it twice, and the
    /// response must not erase a new draft typed while the daemon was checking the terminal.
    /// While Claude works the message waits in Claude Code's queue; `interrupting` stops the turn, so it is read now.
    @discardableResult
    func send(in model: AppModel, interrupting: Bool = false) -> Task<Void, Never>? {
        guard canSend(in: model) else {
            if !sending, !isEmpty || attaching > 0, let reason = blockReason(in: model) {
                notice = reason
                blockNotice = reason
            }
            return nil
        }
        let asCommand = isCommand && pictures.isEmpty && prompt.hasPrefix("/")
        let (said, prompt) = (text, prompt)
        let mode: PromptWhileWorking = interrupting ? .interrupt : .queue
        let working = isWorking(in: model)
        let feed = model.store.feed(TranscriptKey(threadId: threadId, agentId: nil))
        let earlier = feed.said(prompt)
        // Before the chat is loaded an old message with the same words would pass for this one.
        let known = feed.load == .loaded
        sending = true
        notice = nil
        feed.forgetUnsure()
        return Task {
            defer { sending = false }
            do {
                let response: PromptResponse
                do {
                    response = try await model.api.sendPrompt(threadId: threadId, text: prompt, asCommand: asCommand, whileWorking: working ? mode : nil)
                } catch let error as DaemonClientError where !working && error.status == 409
                    && error.localizedDescription.contains("is working") {
                    // It began to work a moment ago.
                    response = try await model.api.sendPrompt(threadId: threadId, text: prompt, asCommand: asCommand, whileWorking: mode)
                }
                switch response.ok ? response.delivery : nil {
                case .submitted:
                    sent += 1
                    clear(said, prompt)
                case .queued:
                    feed.queue(prompt, earlier: earlier)
                    sent += 1
                    clear(said, prompt)
                case .pending:
                    notice = "Your message is waiting in the terminal."
                case .launched:
                    sent += 1
                    // Claude starts with it as its first message: keeping the draft would invite a second send.
                    clear(said, prompt)
                    notice = "\(agent(in: model)) started with your message."
                case nil:
                    notice = "Delivery unconfirmed. Check the terminal before resending."
                }
            } catch let error as DaemonClientError where error.status == 400 && error.localizedDescription.contains("whileWorking") {
                notice = "\(agent(in: model)) is working. \(Self.update(model)) to send meanwhile."
            } catch let error as DaemonClientError where error.status == 400 && error.localizedDescription.contains("starts with '!'") {
                notice = "A line that starts with ! runs a shell command. Type it in the terminal."
            } catch where HumanError.mayHaveArrived(error) {
                // The answer was lost, not the message: its turning up in the chat says so.
                let unsure = "This may have been sent. Check the chat before sending again."
                guard known else { return notice = unsure }
                guard feed.said(prompt).isSubset(of: earlier) else {
                    sent += 1
                    return clear(said, prompt)
                }
                notice = unsure
                feed.awaitUnsure(prompt, earlier: earlier) { [weak self] in
                    self?.clear(said, prompt)
                    if self?.notice == unsure { self?.notice = nil }
                }
            } catch {
                notice = Self.sentence(error)
            }
        }
    }

    /// Sent: what was typed or added meanwhile stays.
    private func clear(_ said: String, _ prompt: String) {
        let sent = SentAttachments(prompt).files.map(\.path)
        pictures.removeAll { sent.contains($0.path) }
        // Typed on after Return: only what is new.
        if text.hasPrefix(said) { text = String(text.dropFirst(said.count).drop(while: \.isWhitespace)) }
    }

    /// Stops the turn, like Esc in the terminal. Claude then reads the queued messages, if any.
    @discardableResult
    func stop(in model: AppModel) -> Task<Void, Never>? {
        guard !stopping, canStop(in: model) else { return nil }
        stopping = true
        notice = nil
        return Task {
            defer { stopping = false }
            do {
                try await model.api.interruptThread(id: threadId)
                // The daemon reads the new status off the screen, within about a second.
                for _ in 0..<20 where isWorking(in: model) { try? await Task.sleep(for: .milliseconds(100)) }
            } catch let error as DaemonClientError where error.status == 404 && error.localizedDescription.contains("no route") {
                notice = "\(Self.update(model)) to stop \(agent(in: model)) from here."
            } catch {
                notice = "Couldn't stop \(agent(in: model)). \(Self.sentence(error))"
            }
        }
    }

    /// Esc in the chat. False when it is not for the chat: something above it is open, or there is nothing to stop.
    func escape(in model: AppModel) -> Bool {
        guard !InputCapture.shared.isCaptured(in: model.window), canStop(in: model) else { return false }
        stop(in: model)
        return true
    }

    private static func update(_ model: AppModel) -> String {
        model.remote.map { "Update \(Brand.name) on \($0.name)" } ?? "Restart \(Brand.name)'s service in Settings"
    }

    private static func sentence(_ error: any Error) -> String {
        ErrorText.humanize(error).sentence.split(whereSeparator: \.isNewline).joined(separator: " ")
    }
}

/// The unsent messages of one Mac's threads. They are in the defaults a moment after they change, so quitting or updating
/// the app does not lose them.
@MainActor
final class ChatDrafts {
    private let defaults: UserDefaults
    private let key: String
    private let isRemote: Bool
    private var drafts: [String: ChatDraft] = [:]
    private var saved: [String: String]
    /// The threads whose saved draft is a slash command.
    private var commands: Set<String>
    private var commandsKey: String { "\(key).commands" }
    private var unsaved: Set<String> = []
    private var saving: Task<Void, Never>?

    init(defaults: UserDefaults, key: String, isRemote: Bool) {
        self.defaults = defaults
        self.key = key
        self.isRemote = isRemote
        saved = defaults.dictionary(forKey: key) as? [String: String] ?? [:]
        commands = Set(defaults.stringArray(forKey: "\(key).commands") ?? [])
        NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.save() }
        }
    }

    func draft(for threadId: String) -> ChatDraft {
        if let draft = drafts[threadId] { return draft }
        let draft = ChatDraft(threadId: threadId, saved: saved[threadId] ?? "", isCommand: commands.contains(threadId), isRemote: isRemote)
        draft.changed = { [weak self] in self?.noteChange(threadId) }
        drafts[threadId] = draft
        return draft
    }

    /// The other threads are gone.
    func retain(only threads: Set<String>) {
        drafts = drafts.filter { threads.contains($0.key) }
        guard saved.contains(where: { !threads.contains($0.key) }) else { return }
        saved = saved.filter { threads.contains($0.key) }
        commands.formIntersection(threads)
        write()
    }

    private func noteChange(_ threadId: String) {
        unsaved.insert(threadId)
        guard saving == nil else { return }
        saving = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(500))
            self?.save()
        }
    }

    func save() {
        saving = nil
        guard !unsaved.isEmpty else { return }
        for id in unsaved {
            let kept = drafts[id]?.kept ?? ""
            saved[id] = kept.isEmpty ? nil : kept
            if drafts[id]?.isCommand == true { commands.insert(id) } else { commands.remove(id) }
        }
        unsaved = []
        write()
    }

    private func write() {
        defaults.set(saved, forKey: key)
        defaults.set(commands.sorted(), forKey: commandsKey)
    }
}
