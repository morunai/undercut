import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Bottom overlay of the chat: the card that takes the composer slot (permission, trust dialog, resume)
/// above a floating glass composer. Both are system Liquid Glass and morph into each other via `glassEffectID`.
struct ComposerArea: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    let selection: AgentSelection
    var showTerminal: () -> Void = {}
    /// A prompt was delivered.
    var sent: () -> Void = {}
    @Namespace private var glass

    var body: some View {
        let permission = store.state.pendingPermission(forThread: thread.id)
        GlassEffectContainer(spacing: CCXSpace.s12) {
            VStack(spacing: CCXSpace.s8) {
                if thread.awaitingTrust == true {
                    TrustCard(thread: thread)
                        .glassEffectID("card", in: glass)
                        .transition(.blurReplace)
                } else if let permission, !thread.isUnmanaged {
                    PermissionCard(request: permission)
                        .glassEffectID("card", in: glass)
                        .transition(.blurReplace)
                } else if let question = thread.terminalQuestion(hasPermission: false) {
                    TerminalQuestionCard(question: question, showTerminal: showTerminal)
                        .glassEffectID("card", in: glass)
                        .transition(.blurReplace)
                } else if let elsewhere = thread.openElsewhere, selection == .main {
                    TakeoverCard(thread: thread, elsewhere: elsewhere)
                        .glassEffectID("card", in: glass)
                        .transition(.blurReplace)
                } else if thread.isUnmanaged && selection == .main {
                    AdoptCard(thread: thread)
                        .glassEffectID("card", in: glass)
                        .transition(.blurReplace)
                } else if let exit = ExitState.of(thread), selection == .main {
                    ExitCard(thread: thread, exit: exit, showTerminal: showTerminal)
                        .glassEffectID("card", in: glass)
                        .transition(.blurReplace)
                } else if isShellOnly {
                    StartClaudeCard(thread: thread, showTerminal: showTerminal)
                        .glassEffectID("card", in: glass)
                        .transition(.blurReplace)
                }
                // A plain shell has nothing to chat with: the card above offers Start Claude instead of a dead field.
                if !(isShellOnly && selection == .main) {
                    Composer(thread: thread, readOnlyReason: readOnlyReason, blocked: blocked(permission: permission),
                             showTerminal: showTerminal, sent: sent)
                }
            }
        }
        .padding(.horizontal, CCXSpace.s12)
        .padding(.bottom, CCXSpace.s8)
        // The transcript fades out under the composer instead of showing through around it.
        .background(alignment: .bottom) {
            LinearGradient(stops: [.init(color: Color.ccxSurfaceBase.opacity(0), location: 0),
                                   .init(color: Color.ccxSurfaceBase, location: 0.35)],
                           startPoint: .top, endPoint: .bottom)
                .padding(.top, -CCXSpace.s24)
                .ignoresSafeArea(edges: .bottom)
                .allowsHitTesting(false)
        }
        .animation(.smooth, value: permission?.id)
        .animation(.smooth, value: thread.awaitingTrust)
        .animation(.smooth, value: thread.claudeRunning)
    }

    /// A terminal tab with no claude in it.
    private var isShellOnly: Bool { thread.kind == .terminal && thread.claudeRunning != true }

    /// Why nothing can be written here (patterns §23), or nil.
    private var readOnlyReason: String? {
        if selection != .main { return "Viewing subagent: read-only" }
        if thread.isUnmanaged { return thread.openElsewhere != nil ? "Take it over to send" : "Move it into \(Brand.name) to send" }
        return nil
    }

    private func blocked(permission: PermissionRequest?) -> String? {
        SendBlock.reason(thread, offline: store.isOffline, permission: permission != nil)
    }
}

/// Why a prompt can't go out right now (the daemon would refuse it), or nil. It can still be written.
enum SendBlock {
    static func reason(_ thread: CcxThread, offline: Bool, permission: Bool) -> String? {
        if offline { return "Offline. You can send this once your Mac is back." }
        if permission || thread.awaitingTrust == true { return "Answer the card above first." }
        if thread.terminalQuestion(hasPermission: false) != nil { return "Claude is waiting for an answer in the terminal." }
        if thread.status == .working { return "Claude is working. You can send this when it's done." }
        return nil
    }
}

// MARK: - Composer

/// The Claude app's composer: a dark capsule with "+" on the left, the field, and a round send button that
/// lights up when there is something to send.
private struct Composer: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openChatSheet) private var openSheet
    let thread: CcxThread
    let readOnlyReason: String?
    let blocked: String?
    let showTerminal: () -> Void
    let sent: () -> Void

    @State private var text = ""
    /// The user asked for a slash command (menu, or typed "/" into an empty field): sent with `asCommand`.
    @State private var commandMode = false
    @State private var sending = false
    /// Prompts sent, for the tap under the finger.
    @State private var sends = 0
    /// Why the daemon refused the last send (gate: busy, dialog, permission) or an upload failed; cleared on the
    /// next edit.
    @State private var refusal: String?
    @FocusState private var focused: Bool
    /// Photos and files for the next prompt, each sent to the Mac as soon as it is picked.
    @State private var attachments: [ComposerAttachment] = []
    @State private var showPhotos = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showCamera = false
    @State private var showFiles = false
    /// Picks still being read or converted (a photo loading from iCloud), items left per batch: Send waits for
    /// them too, and a batch can be cancelled from its chip.
    @State private var picking: [UUID: Int] = [:]
    @State private var pickTasks: [UUID: Task<Void, Never>] = [:]
    /// Each chip's upload, cancelled when the chip is removed.
    @State private var uploads: [UUID: Task<Void, Never>] = [:]

    var body: some View {
        let readOnly = readOnlyReason != nil
        let uploading = !picking.isEmpty || attachments.contains { $0.path == nil }
        let hasText = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasDraft = hasText || !attachments.isEmpty || !picking.isEmpty
        let canSend = !readOnly && blocked == nil && !sending && !uploading && (hasText || !attachments.isEmpty)
        VStack(alignment: .leading, spacing: CCXSpace.s6) {
            if let refusal {
                Label(refusal, systemImage: "hand.raised")
                    .font(CCXFont.meta)
                    .foregroundStyle(CCXStatus.needsInput.fg)
                    .padding(.horizontal, CCXSpace.s16)
                    .transition(.opacity)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("composer.refusal")
            } else if let blocked, !readOnly, hasDraft || focused {
                // Only with something to send: the banner, the card or the working line already say it.
                Text(blocked)
                    .font(CCXFont.meta)
                    .foregroundStyle(Color.ccxTextSecondary)
                    .padding(.horizontal, CCXSpace.s16)
                    .transition(.opacity)
                    .accessibilityIdentifier("composer.blocked")
            }
            VStack(alignment: .leading, spacing: CCXSpace.s8) {
            if !attachments.isEmpty || !picking.isEmpty {
                AttachmentStrip(attachments: attachments, pending: picking.keys.sorted { $0.uuidString < $1.uuidString },
                                cancelPending: cancelBatch) { id in
                    uploads[id]?.cancel()
                    withAnimation(.snappy) { attachments.removeAll { $0.id == id } }
                }
                .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
            HStack(alignment: .bottom, spacing: CCXSpace.s10) {
                plusMenu
                TextField(readOnlyReason ?? "Type / for commands", text: $text, axis: .vertical)
                    .lineLimit(1...6)
                    .font(ChatStyle.body)
                    .foregroundStyle(Color.ccxTextPrimary)
                    .tint(Color.ccxTextPrimary)
                    .focused($focused)
                    .disabled(readOnly)
                    .padding(.vertical, 9)
                    .accessibilityIdentifier("composer.field")
                sendButton(canSend: canSend)
            }
            }
            .padding(CCXSpace.s8)
            .background(Color.ccxChatComposer, in: .rect(cornerRadius: ChatStyle.composerHeight / 2, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: ChatStyle.composerHeight / 2, style: .continuous)
                .stroke(Color.ccxBorderDefault, lineWidth: Metrics.hairline))
        }
        .animation(.snappy, value: refusal)
        .animation(.snappy, value: blocked)
        .sensoryFeedback(.impact(weight: .light), trigger: sends)
        .animation(.snappy, value: attachments)
        .animation(.snappy(duration: 0.18), value: canSend)
        .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: Attachments.maxCount,
                      matching: .images)
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            startBatch(items.count) { await addPhotos(items, batch: $0) }
        }
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { image in startBatch(1) { await addImage(image, name: "Photo.jpg", batch: $0) } }
                .ignoresSafeArea()
        }
        .fileImporter(isPresented: $showFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { startBatch(urls.count) { await addFiles(urls, batch: $0) } }
        }
        .task {
            // Screenshots: a sample photo and file in the draft (`-ccxDraftAttachments`, mock daemon only).
            guard store.client is MockDaemonClient, UserDefaults.standard.bool(forKey: "ccxDraftAttachments"),
                  attachments.isEmpty else { return }
            if let photo = Attachments.sampleImage(), let staged = await Self.stageImage(photo, name: "Photo.jpg") as Staged? {
                _ = attach(staged)
            }
            if let file = try? StagedFile.write(Data("sample".utf8), name: "crash-log.txt") {
                _ = attach(Staged(file: file, name: "crash-log.txt", thumbnail: nil))
            }
        }
        .onChange(of: text) { old, new in
            refusal = nil
            commandMode = SlashCommandIntent.after(edit: old, to: new, wasCommand: commandMode)
        }
    }

    private var plusMenu: some View {
        Menu {
            Section {
                Button("Photos", systemImage: "photo.on.rectangle") { showPhotos = true }
                    .accessibilityIdentifier("composer.photos")
                if UIImagePickerController.isSourceTypeAvailable(.camera) {
                    Button("Camera", systemImage: "camera") { showCamera = true }
                }
                Button("Files", systemImage: "folder") { showFiles = true }
                    .accessibilityIdentifier("composer.files")
                Button("Paste Image", systemImage: "doc.on.clipboard") { pasteImage() }
            }
            .disabled(readOnlyReason != nil || store.isOffline) // they go to the Mac as soon as they are picked
            Button("Slash command", systemImage: "slash.circle") {
                if !text.hasPrefix("/") { text = "/" + text }
                commandMode = true
                focused = true
            }
            .disabled(readOnlyReason != nil)
            Button("Terminal", systemImage: "apple.terminal") { showTerminal() }
                .accessibilityIdentifier("composer.terminal")
            Button("Background tasks", systemImage: "square.stack.3d.up") {
                openSheet(.background(threadId: thread.id))
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 19, weight: .regular))
                .foregroundStyle(Color.ccxTextPrimary)
                .frame(width: ChatStyle.composerButton, height: ChatStyle.composerButton)
                .background(Color.ccxChatControl, in: .circle)
        }
        .accessibilityLabel("More")
        .accessibilityIdentifier("composer.plus")
    }

    private func sendButton(canSend: Bool) -> some View {
        Button {
            send()
        } label: {
            Image(systemName: sending ? "ellipsis" : "arrow.up")
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(canSend ? Color.ccxActionPrimaryFg : Color.ccxTextTertiary)
                .frame(width: ChatStyle.composerButton, height: ChatStyle.composerButton)
                .background(canSend ? Color.ccxActionPrimaryBg : Color.ccxChatControl, in: .circle)
                .symbolEffect(.variableColor.iterative, isActive: sending)
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .accessibilityLabel("Send")
        .accessibilityHint(blocked ?? "")
        .accessibilityIdentifier("composer.send")
    }

    private func send() {
        let paths = attachments.compactMap(\.path)
        guard paths.count == attachments.count, picking.isEmpty else { return }
        let sentIds = Set(attachments.map(\.id))
        let sentText = text
        let prompt = Attachments.prompt(text: text, paths: paths)
        guard !prompt.isEmpty, readOnlyReason == nil, blocked == nil else { return }
        sending = true
        sends += 1
        refusal = nil
        let asCommand = commandMode && paths.isEmpty && prompt.hasPrefix("/")
        Task {
            // Keep the draft unless it was delivered.
            switch await store.sendPrompt(prompt, to: thread.id, asCommand: asCommand) {
            case .sent:
                if text == sentText { text = "" } // what was typed during the send stays
                // Only what went out: a photo that arrived during the send stays for the next prompt.
                attachments.removeAll { sentIds.contains($0.id) }
                commandMode = false
                sent()
                focused = false // a prompt starts a turn: get the keyboard out of the way of the reply
            case .refused(let why):
                refusal = "Not sent: \(why)"
            case .failed(let why):
                refusal = why
            }
            sending = false
        }
    }
}

// MARK: - Attachments

/// A copy of a pick, ready to upload (`StagedFile`), with the chip's thumbnail.
private struct Staged: Sendable {
    let file: URL
    let name: String
    let thumbnail: Data?
}

private enum Staging: Sendable {
    case ready(Staged)
    case problem(String)
}

extension Composer {
    /// Adds the chip and streams the copy to the Mac; the copy is deleted when that ends. Returns why it could not be
    /// added. A failed upload removes its chip and says why above the field (unless the chip was removed first).
    fileprivate func attach(_ staged: Staged) -> String? {
        guard attachments.count < Attachments.maxCount else {
            StagedFile.discard(staged.file)
            return "Up to \(Attachments.maxCount) photos or files per message."
        }
        let item = ComposerAttachment(name: Attachments.uniqueName(staged.name, taken: attachments.map(\.name)),
                                      thumbnail: staged.thumbnail)
        attachments.append(item)
        uploads[item.id] = Task {
            defer {
                StagedFile.discard(staged.file)
                uploads[item.id] = nil
            }
            do {
                let path = try await store.upload(fileAt: staged.file, name: item.name, threadId: thread.id)
                if let i = attachments.firstIndex(where: { $0.id == item.id }) { attachments[i].state = .ready(path: path) }
            } catch {
                guard !Task.isCancelled, attachments.contains(where: { $0.id == item.id }) else { return }
                attachments.removeAll { $0.id == item.id }
                refusal = Attachments.failure(item.name, error)
            }
        }
        return nil
    }

    /// Problems are added to what the line already says, each once (a later add never hides an earlier one).
    fileprivate func report(_ problems: [String]) {
        var all = refusal.map { [$0] } ?? []
        for p in problems where !all.contains(where: { $0.contains(p) }) { all.append(p) }
        if !all.isEmpty { refusal = all.joined(separator: " ") }
    }

    /// Runs one pick (photos, files, camera, paste) as a batch of `count` items that its chip can cancel.
    fileprivate func startBatch(_ count: Int, _ work: @escaping @MainActor (UUID) async -> Void) {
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
    fileprivate func cancelBatch(_ id: UUID) {
        pickTasks[id]?.cancel()
        pickTasks[id] = nil
        withAnimation(.snappy) { picking[id] = nil }
    }

    /// One item of a batch is done. False when the batch was cancelled: drop the item.
    private func itemDone(_ batch: UUID) -> Bool {
        guard let left = picking[batch], !Task.isCancelled else { return false }
        picking[batch] = left - 1
        return true
    }

    private var full: Bool { attachments.count >= Attachments.maxCount }
    private var fullProblem: String { "Up to \(Attachments.maxCount) photos or files per message." }

    fileprivate func addPhotos(_ items: [PhotosPickerItem], batch: UUID) async {
        var problems: [String] = []
        for item in items {
            if full { problems.append(fullProblem); break }
            var staged: Staged?
            if let data = try? await item.loadTransferable(type: Data.self) {
                staged = await Self.stageImage(data, name: "Photo.jpg")
            }
            guard itemDone(batch) else { staged.map { StagedFile.discard($0.file) }; return }
            guard let staged else { problems.append("Couldn't read a photo."); continue }
            if let problem = attach(staged) { problems.append(problem) }
        }
        report(problems)
    }

    fileprivate func pasteImage() {
        guard let image = UIPasteboard.general.image else {
            report(["There's no image on the clipboard."])
            return
        }
        startBatch(1) { await addImage(image, name: "Pasted Image.jpg", batch: $0) }
    }

    /// A photo from the camera or the clipboard, encoded off the main thread (JPEG keeps its orientation, which
    /// the conversion applies).
    fileprivate func addImage(_ image: UIImage, name: String, batch: UUID) async {
        if full { return report([fullProblem]) }
        let staged = await Self.stageImage(image, name: name)
        guard itemDone(batch) else { staged.map { StagedFile.discard($0.file) }; return }
        guard let staged else { return report(["Couldn't read that image."]) }
        report([attach(staged)].compactMap { $0 })
    }

    /// Files from the Files app (iCloud Drive, On My iPhone, other apps' providers): sent as they are, except
    /// images Claude can't read (HEIC…), which go as JPEG.
    fileprivate func addFiles(_ urls: [URL], batch: UUID) async {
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
    fileprivate nonisolated static func stageImage(_ data: Data, name: String) async -> Staged? {
        await Task.detached(priority: .userInitiated) { () -> Staged? in
            guard let jpeg = Attachments.jpeg(from: data), let file = try? StagedFile.write(jpeg, name: name) else { return nil }
            return Staged(file: file, name: name, thumbnail: Attachments.jpeg(from: jpeg, maxPixel: 168, quality: 0.7))
        }.value
    }

    fileprivate nonisolated static func stageImage(_ image: UIImage, name: String) async -> Staged? {
        await Task.detached(priority: .userInitiated) { () -> Staged? in
            guard let data = image.jpegData(compressionQuality: 0.95) else { return nil }
            guard let jpeg = Attachments.jpeg(from: data), let file = try? StagedFile.write(jpeg, name: name) else { return nil }
            return Staged(file: file, name: name, thumbnail: Attachments.jpeg(from: jpeg, maxPixel: 168, quality: 0.7))
        }.value
    }

    /// Off the main thread: a copy of the file (streamed by the upload, never read whole), or a JPEG of an image
    /// Claude can't read.
    private nonisolated static func stageFile(_ url: URL) async -> Staging {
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

/// The chips above the field: a thumbnail for a photo, an icon and the name for a file, a spinner while it is
/// on its way to the Mac, and a remove button.
private struct AttachmentStrip: View {
    let attachments: [ComposerAttachment]
    /// Batches of picks still being read or converted, drawn as a spinner chip each, cancelled with its x.
    var pending: [UUID] = []
    var cancelPending: (UUID) -> Void = { _ in }
    let remove: (UUID) -> Void

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: CCXSpace.s8) {
                ForEach(attachments) { chip($0) }
                ForEach(pending, id: \.self) { id in
                    ProgressView()
                        .controlSize(.small)
                        .frame(width: 56, height: 56)
                        .background(Color.ccxChatControl, in: .rect(cornerRadius: 12, style: .continuous))
                        .overlay(alignment: .topTrailing) { removeButton("Stop preparing") { cancelPending(id) } }
                        .padding(.trailing, CCXSpace.s4)
                        .accessibilityLabel("Preparing")
                }
            }
            .padding(.top, CCXSpace.s4)
            .padding(.horizontal, CCXSpace.s4)
        }
        .scrollIndicators(.hidden)
        .accessibilityIdentifier("composer.attachments")
    }

    /// A small x on a chip's corner, with a 44 pt target.
    private func removeButton(_ label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: "xmark")
                .font(.system(size: 9, weight: .bold))
                .foregroundStyle(Color.ccxTextPrimary)
                .frame(width: 20, height: 20)
                .background(Color.ccxChatComposer, in: .circle)
                .overlay(Circle().stroke(Color.ccxBorderDefault, lineWidth: Metrics.hairline))
                .frame(width: 44, height: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .offset(x: 16, y: -16)
        .accessibilityLabel(label)
    }

    private func chip(_ a: ComposerAttachment) -> some View {
        Group {
            if let thumb = a.thumbnail.flatMap(UIImage.init(data:)) {
                Image(uiImage: thumb)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 56, height: 56)
                    .clipShape(.rect(cornerRadius: 12, style: .continuous))
            } else {
                HStack(spacing: CCXSpace.s6) {
                    Image(systemName: "doc")
                        .font(.system(size: 15))
                        .foregroundStyle(Color.ccxTextSecondary)
                    Text(a.name)
                        .font(ChatStyle.meta)
                        .foregroundStyle(Color.ccxTextPrimary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .frame(maxWidth: 140, alignment: .leading)
                }
                .padding(.horizontal, CCXSpace.s12)
                .frame(height: 56)
                .background(Color.ccxChatControl, in: .rect(cornerRadius: 12, style: .continuous))
            }
        }
        .overlay {
            if a.path == nil {
                ProgressView()
                    .controlSize(.small)
                    .tint(.white)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(.black.opacity(0.35), in: .rect(cornerRadius: 12, style: .continuous))
            }
        }
        .overlay(alignment: .topTrailing) { removeButton("Remove \(a.name)") { remove(a.id) } }
        .padding(.trailing, CCXSpace.s4)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(a.path == nil ? "\(a.name), sending" : a.name)
    }
}

/// The system camera, for a photo to send (only offered where there is a camera).
private struct CameraPicker: UIViewControllerRepresentable {
    let taken: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController,
                                   didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage { parent.taken(image) }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
    }
}

/// When composer text is a slash command. Typing "/" into an empty field (one keystroke) or picking "Slash command"
/// is the user asking for one; pasted text that happens to start with "/" (a path) is not, and the daemon then
/// sends it as an ordinary prompt. Removing the leading "/" ends command mode.
enum SlashCommandIntent {
    static func after(edit old: String, to new: String, wasCommand: Bool) -> Bool {
        guard new.hasPrefix("/") else { return false }
        if wasCommand { return true }
        return old.isEmpty && new == "/"
    }
}

// MARK: - Cards

/// Glass card that takes the composer slot. Buttons inside use bordered styles, never glass on glass (§17).
private struct SlotCard<Content: View>: View {
    let status: CCXStatus
    let symbol: String
    let title: String
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: CCXSpace.s12) {
            HStack(spacing: CCXSpace.s8) {
                Image(systemName: symbol)
                    .foregroundStyle(status.dot)
                Text(title)
                    .foregroundStyle(Color.ccxTextPrimary)
                    .lineLimit(2)
                Spacer(minLength: 0)
            }
            .font(.headline)
            content
        }
        .tint(Color.ccxAccentSolid) // white on the solid accent passes AA; on the default blue it doesn't
        .padding(CCXSpace.s16)
        .glassEffect(.regular, in: .rect(cornerRadius: CCXRadius.xl, style: .continuous))
    }
}

/// In-app permission prompt (SPEC §6, patterns §24). The decision is bound to id + threadId + inputDigest
/// (ADR 0002 D15); the TUI can answer too, first answer wins. The same decision can come from the push actions.
struct PermissionCard: View {
    @Environment(AppStore.self) private var store
    let request: PermissionRequest

    @State private var resolving: PermissionDecision?

    var body: some View {
        let input = request.input
        let summary = ToolSummary.approvalDetail(toolName: request.toolName, input: input)
            ?? request.summary ?? ToolSummary.summary(toolName: request.toolName, input: input)
        let description = input["description"]?.stringValue

        SlotCard(status: .needsInput, symbol: "shield.lefthalf.filled", title: "Allow \(request.toolName)?") {
            if let description {
                Text(description)
                    .font(CCXFont.row)
                    .foregroundStyle(Color.ccxTextSecondary)
                    .lineLimit(2)
            }

            ScrollView {
                Text(summary)
                    .font(CCXFont.monoCode)
                    .foregroundStyle(Color.ccxTextPrimary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: 6 * 18)
            .fixedSize(horizontal: false, vertical: true)
            .padding(CCXSpace.s12)
            .background(Color.ccxSurfaceSunken, in: .rect(cornerRadius: CCXRadius.md, style: .continuous))

            HStack(spacing: CCXSpace.s8) {
                Button { resolve(.deny) } label: {
                    Text("Deny").frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .tint(Color.ccxTextPrimary)
                .accessibilityIdentifier("permission.deny")

                Button { resolve(.allow) } label: {
                    Text("Allow once").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("permission.allow")
            }
            .controlSize(.large)
            .disabled(resolving != nil || store.isOffline)

            TimelineView(.aligned(every: 1)) { ctx in
                let left = max(0, request.expiresDate.timeIntervalSince(ctx.date))
                Text("\(Format.countdown(left)) left to answer here. The terminal can answer too.")
                    .font(CCXFont.meta)
                    .foregroundStyle(Color.ccxTextTertiary)
                    .monospacedDigit()
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Permission request for \(request.toolName)")
        .sensoryFeedback(.impact(weight: .light), trigger: resolving) { _, new in new != nil }
    }

    private func resolve(_ decision: PermissionDecision) {
        resolving = decision
        Task {
            await store.resolve(request.id, decision)
            resolving = nil
        }
    }
}

/// Folder-trust dialog on screen (ADR 0001 D30). Never auto-accepted: one tap is the human answer (Q12).
private struct TrustCard: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    @State private var sending = false

    var body: some View {
        SlotCard(status: .needsInput, symbol: "folder.badge.questionmark", title: "Trust this folder?") {
            Text("Claude Code asks whether it may work in")
                .font(CCXFont.row)
                .foregroundStyle(Color.ccxTextSecondary)
            Text(Format.shortPath(thread.workingDirectory ?? ""))
                .font(CCXFont.monoCode)
                .foregroundStyle(Color.ccxTextPrimary)
                .lineLimit(2)
                .truncationMode(.middle)
            Button {
                sending = true
                Task {
                    await store.trust(thread.id)
                    sending = false
                }
            } label: {
                Label("Trust folder", systemImage: "checkmark.shield").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(sending || store.isOffline)
        }
    }
}

/// The session is also open in another terminal (`Thread.openElsewhere`). Taking over ends that claude process
/// (only the pids the daemon found, after a warning) and resumes the conversation in ccx's window.
private struct TakeoverCard: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    let elsewhere: OpenElsewhere
    @State private var confirming = false
    /// What the confirmation dialog showed: exactly these processes are taken over.
    @State private var confirmed: OpenElsewhere?
    @State private var sending = false
    @State private var refusal: ProcessCheckRefusal?

    var body: some View {
        SlotCard(status: elsewhere.duplicate ? .needsInput : .idle, symbol: "rectangle.on.rectangle",
                 title: "Open in \(where_)") {
            Text(refusal?.message ?? elsewhere.takeoverBlocker ?? message)
                .font(CCXFont.row)
                .foregroundStyle(refusal == nil ? Color.ccxTextSecondary : Color.ccxStatusNeedsInputFg)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("takeover.message")
            Button {
                if refusal?.writersUnknown == true, let confirmed {
                    // The process check failed: retry what was already confirmed (nothing was ended).
                    takeOver(confirmed)
                } else {
                    confirmed = elsewhere
                    confirming = true
                }
            } label: {
                Label(refusal?.writersUnknown == true ? "Retry" : "Take over",
                      systemImage: refusal?.writersUnknown == true ? "arrow.clockwise" : "arrow.down.to.line")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(sending || store.isOffline || elsewhere.takeoverBlocker != nil)
            .accessibilityIdentifier("takeover.start")
        }
        .confirmationDialog("Close claude in \(elsewhere.app ?? "the other terminal")?", isPresented: $confirming,
                            titleVisibility: .visible) {
            Button("Close it and take over", role: .destructive) { takeOver() }
                .accessibilityIdentifier("takeover.confirm")
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("\(Brand.name) ends the claude process there (\(pids)) and resumes this conversation here. Whatever it is doing right now stops. Nothing else is closed.")
        }
    }

    private var where_: String {
        [elsewhere.app, elsewhere.tty].compactMap { $0 }.joined(separator: " · ").ifEmpty("another terminal")
    }

    private var pids: String {
        elsewhere.pids.count > 1 ? "pids \(elsewhere.pids.map(String.init).joined(separator: ", "))" : "pid \(elsewhere.pid)"
    }

    private var message: String {
        elsewhere.duplicate
            ? "This conversation is open in two places at once; both write to the same transcript. Take it over to keep one."
            : "This conversation is still open in another terminal. Take it over to continue here."
    }

    private func takeOver(_ shown: OpenElsewhere? = nil) {
        sending = true
        Task {
            refusal = await store.takeover(thread.id, confirmed: shown ?? confirmed ?? elsewhere)
            sending = false
        }
    }
}

private extension String {
    func ifEmpty(_ fallback: String) -> String { isEmpty ? fallback : self }
}

/// claude exited; Resume restarts it in its window (patterns §3 "claude exited").
/// Outside session: quit it in the other terminal, then move it into ccx (same conversation, same folder).
private struct AdoptCard: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    @State private var sending = false
    @State private var refusal: ProcessCheckRefusal?

    var body: some View {
        SlotCard(status: .idle, symbol: "eye", title: "Started outside \(Brand.name)") {
            Text(refusal?.message ?? "Quit it in the other terminal (/exit), then move it here to keep chatting.")
                .font(CCXFont.row)
                .foregroundStyle(refusal == nil ? Color.ccxTextSecondary : Color.ccxStatusNeedsInputFg)
                .accessibilityIdentifier("move.message")
            HStack(spacing: CCXSpace.s8) {
                if refusal?.writersUnknown == true {
                    // ccx could not check the processes: nothing to confirm, only check again.
                    Button {
                        recheck()
                    } label: {
                        Label("Check Again", systemImage: "arrow.clockwise").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("move.checkAgain")
                } else {
                    Button {
                        move(force: false)
                    } label: {
                        Label("Move into \(Brand.name)", systemImage: "arrow.down.to.line").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    if let refusal, refusal.message.contains("still running") {
                        Button("Move anyway") { move(force: true) }
                            .buttonStyle(.bordered)
                    }
                }
            }
            .controlSize(.large)
            .disabled(sending || store.isOffline)
        }
    }

    private func move(force: Bool) {
        sending = true
        Task {
            refusal = await store.adopt(thread.id, force: force)
            sending = false
        }
    }

    private func recheck() {
        sending = true
        Task {
            refusal = await store.adoptRecheck(thread.id)
            sending = false
        }
    }
}

/// What ended and the honest way back (QA Q6): Restart Shell / Resume Conversation / Retry Claude.
private struct ExitCard: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    let exit: ExitState
    let showTerminal: () -> Void
    @State private var sending = false

    var body: some View {
        SlotCard(status: .interrupted, symbol: exit.symbol == "play.fill" ? "stop.circle" : "exclamationmark.circle",
                 title: exit.title) {
            Text(exit.message)
                .font(CCXFont.row)
                .foregroundStyle(Color.ccxTextSecondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: CCXSpace.s8) {
                Button {
                    sending = true
                    Task {
                        await store.perform(exit, on: thread.id)
                        sending = false
                    }
                } label: {
                    Label(exit.buttonTitle, systemImage: exit.symbol).frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("exit.action")
                if thread.kind == .terminal {
                    Button("Terminal", systemImage: "apple.terminal", action: showTerminal)
                        .buttonStyle(.bordered)
                }
            }
            .controlSize(.large)
            .disabled(sending || store.isOffline)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("exit.card")
    }
}

/// Claude waits on a dialog no card can answer (Esc, an expired request; §12): what it asks, and the terminal.
private struct TerminalQuestionCard: View {
    let question: PendingInput
    let showTerminal: () -> Void

    var body: some View {
        SlotCard(status: .needsInput, symbol: "apple.terminal", title: "Answer in the terminal") {
            Text(question.sentence)
                .font(CCXFont.row)
                .foregroundStyle(Color.ccxTextSecondary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("pendingInput.text")
            Button(action: showTerminal) {
                Label("Show terminal", systemImage: "apple.terminal").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .accessibilityIdentifier("pendingInput.showTerminal")
        }
    }
}

/// A terminal tab without claude: start it here instead of showing a disabled composer (QA P1 #3).
private struct StartClaudeCard: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    let showTerminal: () -> Void
    @State private var sending = false

    var body: some View {
        if let program = ShellState.program(thread) {
            running(program)
        } else {
            start
        }
    }

    /// The tab is in use for something else: just the way to it.
    private func running(_ program: String) -> some View {
        SlotCard(status: .idle, symbol: "apple.terminal", title: "Terminal") {
            Text("\(program) is running in this terminal.")
                .font(CCXFont.row)
                .foregroundStyle(Color.ccxTextSecondary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("composer.program")
            Button(action: showTerminal) {
                Label("Show terminal", systemImage: "apple.terminal").frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered)
            .controlSize(.large)
            .accessibilityIdentifier("composer.openTerminal")
        }
    }

    private var start: some View {
        SlotCard(status: .idle, symbol: "apple.terminal", title: "Claude isn't running") {
            Text("Start Claude in this terminal to chat here. The shell stays: when Claude exits you're back at its prompt.")
                .font(CCXFont.row)
                .foregroundStyle(Color.ccxTextSecondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: CCXSpace.s8) {
                Button {
                    sending = true
                    Task {
                        await store.typeIntoTerminal(thread.id, command: "claude")
                        sending = false
                    }
                } label: {
                    Label("Start Claude", systemImage: "sparkle").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("composer.startClaude")
                Button("Terminal", systemImage: "apple.terminal", action: showTerminal)
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("composer.openTerminal")
            }
            .controlSize(.large)
            .disabled(sending || store.isOffline)
        }
    }
}
