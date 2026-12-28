import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Bottom overlay of the chat: the card that takes the composer slot (permission, trust dialog, resume)
/// above a floating glass composer.
struct ComposerArea: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    let selection: AgentSelection
    var showTerminal: () -> Void = {}
    /// A prompt was delivered.
    var sent: () -> Void = {}
    /// Felt once the Mac has the answer, not on the tap. Here, because the card can be gone by then.
    @State private var answer: GivenAnswer?
    /// Words of one's own are typed for a question: the keyboard leaves no room for a second field.
    @State private var writesAnswer = false

    var body: some View {
        let permission = store.state.pendingPermission(forThread: thread.id)
        let next = selection == .main ? store.nextWaiting(after: thread.id) : nil
        GlassEffectContainer(spacing: CCXSpace.s12) {
            VStack(spacing: CCXSpace.s8) {
                if thread.awaitingTrust == true, store.supports(.trustButton, thread) {
                    TrustCard(thread: thread, showTerminal: showTerminal) { answer = $0 }
                        .transition(.blurReplace)
                } else if let permission, !thread.isUnmanaged {
                    PermissionCard(request: permission, writes: $writesAnswer, showTerminal: showTerminal) { answer = $0 }
                        .id(permission.id)
                        .transition(.blurReplace)
                } else if let question = thread.terminalQuestion(hasPermission: false) {
                    TerminalQuestionCard(thread: thread, question: question, showTerminal: showTerminal)
                        .transition(.blurReplace)
                } else if let elsewhere = thread.openElsewhere, selection == .main, store.supports(.takeover, thread) {
                    TakeoverCard(thread: thread, elsewhere: elsewhere)
                        .transition(.blurReplace)
                } else if thread.isUnmanaged && selection == .main {
                    AdoptCard(thread: thread)
                        .transition(.blurReplace)
                } else if let handoff = store.failedHandoffToShow(thread), selection == .main {
                    // It says why nothing runs, and what to do about it.
                    HandoffFailedCard(thread: thread, handoff: handoff)
                        .transition(.blurReplace)
                } else if let exit = ExitState.of(thread), selection == .main {
                    ExitCard(thread: thread, exit: exit, showTerminal: showTerminal)
                        .transition(.blurReplace)
                } else if isShellOnly {
                    StartClaudeCard(thread: thread, showTerminal: showTerminal)
                        .transition(.blurReplace)
                }
                if let next {
                    NextWaitingButton(next: next)
                        .transition(.opacity)
                }
                // A plain shell has nothing to chat with: the card above offers Start Claude instead of a dead field.
                if !(isShellOnly && selection == .main), !(writesAnswer && permission != nil) {
                    Composer(thread: thread, readOnlyReason: readOnlyReason, blocked: blocked(permission: permission),
                             showTerminal: showTerminal, sent: sent)
                        .id(thread.id)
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
            if let ember {
                EmberGlow(state: ember, edge: .bottom)
                    .padding(.top, -120)
                    .ignoresSafeArea(edges: .bottom)
                    .allowsHitTesting(false)
                    .transition(.opacity)
            }
        }
        .sensoryFeedback(trigger: answer) { _, new in new?.feedback }
        .animation(.smooth, value: permission?.id)
        .animation(.smooth, value: next?.id)
        .animation(.smooth(duration: 0.8), value: ember)
        .animation(.smooth, value: thread.awaitingTrust)
        .animation(.smooth, value: thread.claudeRunning)
    }

    /// The light behind the composer: Claude works, or waits for your answer.
    private var ember: EmberState? {
        guard selection == .main, !store.isOffline else { return nil }
        return store.isWaiting(thread) ? .waiting : store.isWorking(thread.id) ? .working : nil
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

/// Why a prompt can't go out right now (the daemon would refuse it), or nil. It can still be written. While Claude works it can go
/// out: it waits in the queue.
enum SendBlock {
    static func reason(_ thread: CcxThread, offline: Bool, permission: Bool) -> String? {
        if offline { return "Offline. You can send this once your Mac is back." }
        if permission || thread.awaitingTrust == true { return "Answer the card above first." }
        if thread.terminalQuestion(hasPermission: false) != nil { return "\(thread.agentName) is waiting for an answer in the terminal." }
        return thread.handoffBlock
    }
}

/// After an answer: one tap to the thread that waits next. It goes once you write here instead.
private struct NextWaitingButton: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    let next: CcxThread

    var body: some View {
        Button { router.openThread(next.id, projectId: next.projectID) } label: {
            HStack(spacing: CCXSpace.s6) {
                Text("Next: \(next.title)")
                    .foregroundStyle(Color.ccxTextSecondary)
                    .lineLimit(1)
                Image(systemName: "chevron.right")
                    .imageScale(.small)
                    .foregroundStyle(Color.ccxTextTertiary)
            }
            .font(ChatStyle.meta.weight(.medium))
            .padding(.horizontal, CCXSpace.s16)
            .frame(minHeight: ChatStyle.composerButton)
            .background(Color.ccxSurfaceRaised, in: .capsule)
            .overlay(Capsule().strokeBorder(Color.ccxBorderSubtle, lineWidth: Metrics.hairline))
            .frame(minHeight: Metrics.minTap)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Next: \(next.title)")
        .accessibilityHint("Opens the next thread that waits for you")
        .accessibilityIdentifier("composer.next")
        .onAppear { store.showsNextWaiting = true }
        .onDisappear { store.showsNextWaiting = false }
    }
}

// MARK: - Composer

/// The Claude app's composer: the text on top; below it "+", the model, how full the context is, and a round button that
/// sends. Stop comes and goes in the free room before them.
private struct Composer: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openChatSheet) private var openSheet
    let thread: CcxThread
    let readOnlyReason: String?
    let blocked: String?
    let showTerminal: () -> Void
    let sent: () -> Void

    /// Taps on Send and Stop, felt under the finger.
    @State private var taps = 0
    /// Prompts that came back.
    @State private var unsent = 0
    @FocusState private var focused: Bool
    @State private var showPhotos = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showCamera = false
    @State private var showFiles = false
    @State private var choosesModel = false

    private var draft: ComposerDraft { store.drafts[thread.id] }

    var body: some View {
        let draft = draft
        let readOnly = readOnlyReason != nil
        let hasChips = !draft.attachments.isEmpty || !draft.picking.isEmpty
        let working = store.isWorking(thread.id) && !readOnly && blocked == nil
        let line = store.statusline(thread.id)
        VStack(alignment: .leading, spacing: CCXSpace.s6) {
            if let problem = draft.problem ?? unsentFiles(draft) {
                Label(problem, systemImage: "hand.raised")
                    .font(CCXFont.meta)
                    .foregroundStyle(CCXStatus.needsInput.fg)
                    .padding(.horizontal, CCXSpace.s16)
                    .transition(.opacity)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("composer.refusal")
            } else if let blocked, !readOnly, !draft.isEmpty || focused {
                // Only with something to send: the banner, the card or the working line already say it.
                Text(blocked)
                    .font(CCXFont.meta)
                    .foregroundStyle(Color.ccxTextSecondary)
                    .padding(.horizontal, CCXSpace.s16)
                    .transition(.opacity)
                    .accessibilityIdentifier("composer.blocked")
            }
            VStack(alignment: .leading, spacing: CCXSpace.s4) {
                if hasChips {
                    AttachmentStrip(draft: draft)
                        .transition(.opacity.combined(with: .move(edge: .bottom)))
                }
                TextField(readOnlyReason ?? (working ? "Queue another message" : "Message \(thread.agentName)"),
                          text: Binding(get: { draft.text }, set: { draft.edit($0) }), axis: .vertical)
                    .lineLimit(1...6)
                    .font(ChatStyle.body)
                    .foregroundStyle(Color.ccxTextPrimary)
                    .tint(Color.ccxTextPrimary)
                    .focused($focused)
                    .disabled(readOnly)
                    .padding(.top, CCXSpace.s6)
                    .padding(.bottom, CCXSpace.s2)
                    .padding(.horizontal, CCXSpace.s8)
                    .accessibilityIdentifier("composer.field")
                HStack(spacing: 0) {
                    plusMenu
                    if let line, !readOnly, store.supports(.model, thread) {
                        ModelPill(line: line) { choosesModel = true }
                            .disabled(store.isOffline)
                    }
                    Spacer(minLength: 0)
                    // Nothing makes room for it: a tap on Send as Claude starts, or on Stop as it ends, never meets the other.
                    if working { stopButton }
                    if let percent = line?.contextPct {
                        Button { openSheet(.usage(threadId: thread.id)) } label: {
                            ContextRing(percent: percent)
                                .frame(width: ChatStyle.composerButton, height: ChatStyle.composerButton)
                                .composerTarget()
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Context, \(Int(percent.rounded())) percent used")
                        .accessibilityShowsLargeContentViewer { Label("Context \(Format.pct(percent)) used", systemImage: "gauge.with.dots.needle.33percent") }
                        .accessibilityIdentifier("thread.context")
                    } else if working {
                        // The ring comes during a first turn: its place is kept, or it would come up where Stop was.
                        Color.clear.frame(width: Metrics.minTap, height: Metrics.minTap).allowsHitTesting(false).accessibilityHidden(true)
                    }
                    sendButton(enabled: draft.isReady && !readOnly && blocked == nil, queues: working)
                }
                // The outer buttons keep their distance to the edge.
                .padding(.horizontal, (ChatStyle.composerButton - Metrics.minTap) / 2)
            }
            .padding(CCXSpace.s8)
            .background {
                // The room around the field and between the buttons writes too.
                shape.fill(Color.ccxChatComposer).onTapGesture { focused = !readOnly }
            }
            .overlay(shape.stroke(Color.ccxBorderDefault, lineWidth: Metrics.hairline).allowsHitTesting(false))
            .overlay { if working { EmberEdge(radius: ChatStyle.composerHeight / 2).allowsHitTesting(false).transition(.opacity) } }
        }
        .animation(.snappy, value: draft.problem)
        .animation(.snappy, value: blocked)
        .animation(.snappy, value: draft.attachments)
        .animation(.snappy, value: draft.picking.count)
        .animation(.snappy(duration: 0.18), value: draft.isReady)
        .animation(.snappy(duration: 0.18), value: draft.isEmpty)
        .animation(.snappy(duration: 0.18), value: working)
        .sensoryFeedback(.impact(weight: .light), trigger: taps)
        .sensoryFeedback(.error, trigger: unsent)
        .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: Attachments.maxCount,
                      matching: .any(of: [.images, .videos]))
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            draft.startBatch(items.count) { await draft.addPhotos(items, batch: $0) }
        }
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { image in draft.startBatch(1) { await draft.addImage(image, name: "Photo.jpg", batch: $0) } }
                .ignoresSafeArea()
        }
        .fileImporter(isPresented: $showFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { draft.startBatch(urls.count) { await draft.addFiles(urls, batch: $0) } }
        }
        .task {
            // Screenshots: a sample photo and file in the draft (`-ccxDraftAttachments`, mock daemon only).
            guard store.client is MockDaemonClient, UserDefaults.standard.bool(forKey: "ccxDraftAttachments"),
                  !store.drafts.sampled else { return }
            store.drafts.sampled = true
            if let photo = Attachments.sampleImage(), let staged = await ComposerDraft.stageImage(photo, name: "Photo.jpg") {
                draft.attach(staged)
            }
            if let file = try? StagedFile.write(Data("sample".utf8), name: "crash-log.txt") {
                draft.attach(Staged(file: file, name: "crash-log.txt", thumbnail: nil))
            }
        }
        .onChange(of: focused) { _, now in if now { store.warmUp() } }
        // A card that comes while the keyboard is up has no room above it. The draft stays. Only this field: a terminal
        // or a sheet over the chat keeps its keyboard.
        .onChange(of: store.state.pendingPermission(forThread: thread.id)?.id) { _, id in if id != nil { focused = false } }
        .onChange(of: thread.awaitingTrust) { _, trust in if trust == true { focused = false } }
        .onChange(of: draft.text) {
            store.warmUp()
            store.forgetAnswer(in: thread.id)
        }
        .onDisappear { store.drafts.flush() }
        .sheet(isPresented: $choosesModel) { ModelSheet(threadId: thread.id) }
    }

    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: ChatStyle.composerHeight / 2, style: .continuous) }

    private func unsentFiles(_ draft: ComposerDraft) -> String? {
        let names = draft.attachments.filter { $0.state == .failed }.map(\.name)
        guard !names.isEmpty else { return nil }
        return names.count == 1 ? "\(names[0]) hasn't reached your Mac. Tap it to try again."
            : "\(names.count) files haven't reached your Mac. Tap them to try again."
    }

    private var plusMenu: some View {
        Menu {
            Section {
                Button("Photos and Videos", systemImage: "photo.on.rectangle") { showPhotos = true }
                    .accessibilityIdentifier("composer.photos")
                if UIImagePickerController.isSourceTypeAvailable(.camera) {
                    Button("Camera", systemImage: "camera") { showCamera = true }
                }
                Button("Files", systemImage: "folder") { showFiles = true }
                    .accessibilityIdentifier("composer.files")
                Button("Paste Image", systemImage: "doc.on.clipboard") { pasteImage() }
            }
            .disabled(readOnlyReason != nil || store.isOffline) // they go to the Mac as soon as they are picked
            Button("Slash Command", systemImage: "slash.circle") {
                draft.startCommand()
                focused = true
            }
            .disabled(readOnlyReason != nil)
            Button("Terminal", systemImage: "apple.terminal") { showTerminal() }
                .accessibilityIdentifier("composer.terminal")
            Button("Background Tasks", systemImage: "square.stack.3d.up") {
                openSheet(.background(threadId: thread.id))
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 19, weight: .regular))
                .foregroundStyle(Color.ccxTextPrimary)
                .frame(width: ChatStyle.composerButton, height: ChatStyle.composerButton)
                .composerTarget()
        }
        .accessibilityLabel("More")
        .accessibilityIdentifier("composer.plus")
    }

    /// While Claude works a tap queues the prompt, and a long press offers to send it now.
    @ViewBuilder
    private func sendButton(enabled: Bool, queues: Bool) -> some View {
        let sending = draft.sending
        let label = Image(systemName: sending ? "ellipsis" : "arrow.up")
            .font(.system(size: 17, weight: .semibold))
            .foregroundStyle(enabled ? Color.ccxActionPrimaryFg : Color.ccxTextTertiary)
            .frame(width: ChatStyle.composerButton, height: ChatStyle.composerButton)
            .background(enabled ? Color.ccxActionPrimaryBg : Color.ccxChatControl, in: .circle)
            .symbolEffect(.variableColor.iterative, isActive: sending)
            .composerTarget()
        Group {
            if queues {
                Menu {
                    Button { send(interrupting: true) } label: {
                        Label("Send Now", systemImage: "arrow.up")
                        Text("Stops the current reply")
                    }
                    .accessibilityIdentifier("composer.sendNow")
                    Button { send() } label: {
                        Label("Queue", systemImage: "clock")
                        Text("\(thread.agentName) reads it next")
                    }
                } label: {
                    label
                } primaryAction: {
                    send()
                }
            } else {
                Button { send() } label: { label }
            }
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel(queues ? "Queue message" : "Send")
        .accessibilityHint(blocked ?? "")
        .accessibilityIdentifier("composer.send")
    }

    /// A square on a quiet ground, never taken for the ivory Send beside it.
    private var stopButton: some View {
        let stopping = store.stopping.contains(thread.id)
        return Button {
            taps += 1
            Task { await store.interrupt(thread.id) }
        } label: {
            Group {
                if stopping {
                    ProgressView().controlSize(.small).tint(Color.ccxTextSecondary)
                } else {
                    RoundedRectangle(cornerRadius: 3, style: .continuous)
                        .fill(Color.ccxTextPrimary)
                        .frame(width: 12, height: 12)
                }
            }
            .frame(width: ChatStyle.composerButton, height: ChatStyle.composerButton)
            .background(Color.ccxChatControl, in: .circle)
            .composerTarget()
        }
        .buttonStyle(.plain)
        .disabled(stopping)
        .accessibilityLabel(stopping ? "Stopping" : "Stop")
        .accessibilityIdentifier("composer.stop")
    }

    private func pasteImage() {
        guard let image = UIPasteboard.general.image else { return draft.report(["There's no image on the clipboard."]) }
        draft.startBatch(1) { await draft.addImage(image, name: "Pasted Image.jpg", batch: $0) }
    }

    private func send(interrupting: Bool = false) {
        let draft = draft
        guard readOnlyReason == nil, blocked == nil else { return }
        taps += 1
        // A prompt starts a turn: get the keyboard out of the way of the reply. After one for the queue, more may follow.
        if interrupting || !store.isWorking(thread.id) { focused = false }
        Task {
            switch await draft.send(through: store, interrupting: interrupting) {
            case .sent?, nil: break
            case .refused?, .failed?, .unsure?: unsent += 1
            }
        }
        // The chat shows it at once.
        Task { sent() }
    }
}

private extension View {
    /// 44 pt to hit around a button's 36: neighbours touch, and the row keeps its height.
    func composerTarget() -> some View {
        frame(width: Metrics.minTap, height: Metrics.minTap)
            .contentShape(.rect)
            .padding(.vertical, (ChatStyle.composerButton - Metrics.minTap) / 2)
    }
}

// MARK: - Attachments

/// The chips above the field: a thumbnail for a photo, an icon and the name for a file, a spinner while it is
/// on its way to the Mac, and a remove button.
private struct AttachmentStrip: View {
    let draft: ComposerDraft

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: CCXSpace.s8) {
                ForEach(draft.attachments) { chip($0) }
                // Batches of picks still being read or converted, a spinner chip each, cancelled with its x.
                ForEach(draft.picking.keys.sorted { $0.uuidString < $1.uuidString }, id: \.self) { id in
                    ProgressView()
                        .controlSize(.small)
                        .frame(width: 56, height: 56)
                        .background(Color.ccxChatControl, in: .rect(cornerRadius: 12, style: .continuous))
                        .overlay(alignment: .topTrailing) { removeButton("Stop preparing") { draft.cancelBatch(id) } }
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
                    .overlay {
                        if MacFile.isVideo(a.name), a.state != .failed {
                            Image(systemName: "play.fill")
                                .font(.system(size: 15))
                                .foregroundStyle(.white)
                                .shadow(color: .black.opacity(0.6), radius: 3)
                                .accessibilityHidden(true)
                        }
                    }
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
            if a.state == .failed {
                Button { draft.upload(a.id) } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(.black.opacity(0.5), in: .rect(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Send \(a.name) again")
            } else if a.path == nil {
                ProgressView()
                    .controlSize(.small)
                    .tint(.white)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(.black.opacity(0.35), in: .rect(cornerRadius: 12, style: .continuous))
            }
        }
        .overlay(alignment: .topTrailing) { removeButton("Remove \(a.name)") { draft.remove(a.id) } }
        .padding(.trailing, CCXSpace.s4)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(a.state == .failed ? "\(a.name), not sent" : a.path == nil ? "\(a.name), sending" : a.name)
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

// MARK: - Cards

/// Glass card that takes the composer slot. Buttons inside use bordered styles, never glass on glass (§17).
struct SlotCard<Content: View>: View {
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
        .tint(Color.ccxTextPrimary)
        .padding(CCXSpace.s16)
        .background {
            let shape = RoundedRectangle(cornerRadius: ChatStyle.composerHeight / 2, style: .continuous)
            if status == .needsInput {
                WaitingCard(radius: ChatStyle.composerHeight / 2, fill: .ccxSurfaceRaised)
            } else {
                shape.fill(Color.ccxSurfaceRaised).overlay(shape.strokeBorder(Color.ccxBorderSubtle, lineWidth: Metrics.hairline))
            }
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
                Label(refusal?.writersUnknown == true ? "Retry" : "Take Over",
                      systemImage: refusal?.writersUnknown == true ? "arrow.clockwise" : "arrow.down.to.line")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.primaryAction)
            .controlSize(.large)
            .disabled(sending || store.isOffline || elsewhere.takeoverBlocker != nil)
            .accessibilityIdentifier("takeover.start")
        }
        .confirmationDialog("Close claude in \(elsewhere.app ?? "the other terminal")?", isPresented: $confirming,
                            titleVisibility: .visible) {
            Button("Close It and Take Over", role: .destructive) { takeOver() }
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
                    .buttonStyle(.primaryAction)
                    .accessibilityIdentifier("move.checkAgain")
                } else {
                    Button {
                        move(force: false)
                    } label: {
                        Label("Move into \(Brand.name)", systemImage: "arrow.down.to.line").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.primaryAction)
                    if let refusal, refusal.message.contains("still running") {
                        Button("Move Anyway") { move(force: true) }
                            .buttonStyle(.quietAction)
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
                .buttonStyle(.primaryAction)
                .accessibilityIdentifier("exit.action")
                if thread.kind == .terminal {
                    Button("Terminal", systemImage: "apple.terminal", action: showTerminal)
                        .buttonStyle(.quietAction)
                }
            }
            .controlSize(.large)
            .disabled(sending || store.isOffline)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("exit.card")
    }
}

/// A handoff that did not get through. The new agent has the thread but not the text, or the thread is back with the first one.
struct HandoffFailedCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openHandoff) private var openHandoff
    let thread: CcxThread
    let handoff: ThreadHandoff
    @State private var asking = false

    var body: some View {
        let from = CodingAgent.name(handoff.from), taken = thread.agentId == handoff.to
        SlotCard(status: .failed, symbol: "exclamationmark.triangle", title: "\(CodingAgent.name(handoff.to)) didn't take over") {
            Text(handoff.error ?? "The conversation with \(from) is unchanged.")
                .font(CCXFont.row)
                .foregroundStyle(Color.ccxTextSecondary)
                .fixedSize(horizontal: false, vertical: true)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: CCXSpace.s8) { actions(taken, from: from) }
                VStack(spacing: CCXSpace.s8) { actions(taken, from: from) }
            }
            .controlSize(.large)
            .disabled(asking || store.isOffline)
        }
        .overlay(alignment: .topTrailing) {
            CloseButton(identifier: "handoff.dismiss") { withAnimation(.smooth) { store.dismissHandoff(thread) } }.padding(CCXSpace.s12)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("handoff.failed")
    }

    @ViewBuilder private func actions(_ taken: Bool, from: String) -> some View {
        if taken {
            Button(action: retry) { Text("Try Again").frame(maxWidth: .infinity) }.buttonStyle(.quietAction)
                .accessibilityIdentifier("handoff.retry")
            Button { run { await store.undoHandoff(thread) } } label: { Text("Back to \(from)").frame(maxWidth: .infinity) }
                .buttonStyle(.primaryAction)
                .accessibilityIdentifier("handoff.undo")
        } else {
            Button(action: retry) { Text("Try Again").frame(maxWidth: .infinity) }.buttonStyle(.primaryAction)
                .accessibilityIdentifier("handoff.retry")
        }
    }

    private func retry() {
        run { if await store.canRetryHandoff(thread) { openHandoff(HandoffTarget(threadId: thread.id, to: handoff.to)) } }
    }

    private func run(_ action: @escaping () async -> Void) {
        asking = true
        Task {
            await action()
            asking = false
        }
    }
}

/// Claude waits on a dialog no card can answer (Esc, an expired request; §12): what it asks, and the terminal.
private struct TerminalQuestionCard: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    let question: PendingInput
    let showTerminal: () -> Void
    @State private var goingBack = false

    var body: some View {
        SlotCard(status: .needsInput, symbol: "apple.terminal", title: "Answer in the terminal") {
            Text(thread.isHandingOver ? question.beforeHandoff(to: thread.agentName) : question.sentence(agent: thread.agentName))
                .font(CCXFont.row)
                .foregroundStyle(Color.ccxTextSecondary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("pendingInput.text")
            Button(action: showTerminal) {
                Label("Show Terminal", systemImage: "apple.terminal").frame(maxWidth: .infinity)
            }
            .buttonStyle(.primaryAction)
            .controlSize(.large)
            .accessibilityIdentifier("pendingInput.showTerminal")
            if let handoff = thread.unfinishedHandoff {
                Button {
                    goingBack = true
                    Task {
                        await store.undoHandoff(thread)
                        goingBack = false
                    }
                } label: { Text("Back to \(CodingAgent.name(handoff.from))").frame(maxWidth: .infinity) }
                    .buttonStyle(.quietAction)
                    .controlSize(.large)
                    .disabled(goingBack || store.isOffline)
                    .accessibilityIdentifier("handoff.undo")
            }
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
                Label("Show Terminal", systemImage: "apple.terminal").frame(maxWidth: .infinity)
            }
            .buttonStyle(.quietAction)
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
                .buttonStyle(.primaryAction)
                .accessibilityIdentifier("composer.startClaude")
                Button("Terminal", systemImage: "apple.terminal", action: showTerminal)
                    .buttonStyle(.quietAction)
                    .accessibilityIdentifier("composer.openTerminal")
            }
            .controlSize(.large)
            .disabled(sending || store.isOffline)
        }
    }
}
