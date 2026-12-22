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

/// Why a prompt can't go out right now (the daemon would refuse it), or nil. It can still be written. While Claude works it can go
/// out: it waits in the queue.
enum SendBlock {
    static func reason(_ thread: CcxThread, offline: Bool, permission: Bool) -> String? {
        if offline { return "Offline. You can send this once your Mac is back." }
        if permission || thread.awaitingTrust == true { return "Answer the card above first." }
        if thread.terminalQuestion(hasPermission: false) != nil { return "Claude is waiting for an answer in the terminal." }
        return nil
    }
}

// MARK: - Composer

/// The Claude app's composer: a dark capsule with "+" on the left, the field, and a round button that sends, or stops
/// Claude while it works and nothing is written. A longer text or an attachment gives the field the whole width, with
/// the buttons in a row below.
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
    @FocusState private var focused: Bool
    @State private var showPhotos = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showCamera = false
    @State private var showFiles = false
    @ScaledMetric(relativeTo: .body) private var lineHeight: CGFloat = 22

    private var draft: ComposerDraft { store.drafts[thread.id] }

    var body: some View {
        let draft = draft
        let readOnly = readOnlyReason != nil
        let hasChips = !draft.attachments.isEmpty || !draft.picking.isEmpty
        let working = store.isWorking(thread.id) && !readOnly && blocked == nil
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
            VStack(alignment: .leading, spacing: CCXSpace.s8) {
                if hasChips {
                    AttachmentStrip(draft: draft)
                        .transition(.opacity.combined(with: .move(edge: .bottom)))
                }
                ComposerLayout(tall: hasChips, oneLine: lineHeight + 2 * Self.fieldPadding) {
                    plusMenu
                    TextField(readOnlyReason ?? (working ? "Queue another message" : "Type / for commands"),
                              text: Binding(get: { draft.text }, set: { draft.edit($0) }), axis: .vertical)
                        .lineLimit(1...6)
                        .font(ChatStyle.body)
                        .foregroundStyle(Color.ccxTextPrimary)
                        .tint(Color.ccxTextPrimary)
                        .focused($focused)
                        .disabled(readOnly)
                        .padding(.vertical, Self.fieldPadding)
                        .accessibilityIdentifier("composer.field")
                    HStack(spacing: CCXSpace.s8) {
                        if working { stopButton(alone: draft.isEmpty) }
                        if !working || !draft.isEmpty {
                            sendButton(enabled: draft.isReady && !readOnly && blocked == nil, queues: working)
                        }
                    }
                }
            }
            .padding(CCXSpace.s8)
            .background {
                // The room around the field and between the buttons writes too.
                shape.fill(Color.ccxChatComposer).onTapGesture { focused = !readOnly }
            }
            .overlay(shape.stroke(Color.ccxBorderDefault, lineWidth: Metrics.hairline).allowsHitTesting(false))
        }
        .animation(.snappy, value: draft.problem)
        .animation(.snappy, value: blocked)
        .animation(.snappy, value: draft.attachments)
        .animation(.snappy, value: draft.picking.count)
        .animation(.snappy(duration: 0.18), value: draft.isReady)
        .animation(.snappy(duration: 0.18), value: draft.isEmpty)
        .animation(.snappy(duration: 0.18), value: working)
        .sensoryFeedback(.impact(weight: .light), trigger: taps)
        .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: Attachments.maxCount,
                      matching: .images)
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
        .onDisappear { store.drafts.flush() }
    }

    private static let fieldPadding: CGFloat = 9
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
                draft.startCommand()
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
        Group {
            if queues {
                Menu {
                    Button { send(interrupting: true) } label: {
                        Label("Send now", systemImage: "arrow.up")
                        Text("Stops the current reply")
                    }
                    .accessibilityIdentifier("composer.sendNow")
                    Button { send() } label: {
                        Label("Queue", systemImage: "clock")
                        Text("Claude reads it next")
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

    /// `alone`: in the place of Send; else beside it, and quieter.
    private func stopButton(alone: Bool) -> some View {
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
                        .fill(alone ? Color.ccxActionPrimaryFg : Color.ccxTextPrimary)
                        .frame(width: 13, height: 13)
                }
            }
            .frame(width: ChatStyle.composerButton, height: ChatStyle.composerButton)
            .background(alone && !stopping ? Color.ccxActionPrimaryBg : Color.ccxChatControl, in: .circle)
            .contentShape(.circle)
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
        Task {
            guard case .sent(let delivery)? = await draft.send(through: store, interrupting: interrupting) else { return }
            sent()
            // A prompt starts a turn: get the keyboard out of the way of the reply. After one for the queue, more may follow.
            if delivery != .queued { focused = false }
        }
    }
}

/// "+", the field and the buttons: in one row while the text fits a line there, else the field across the top. Decided
/// from the field's size, not from state, so it can't go back and forth; and the field stays the same view (its focus,
/// its marked text).
private struct ComposerLayout: Layout {
    /// The field goes on top whatever its length.
    let tall: Bool
    /// The field's height with one line.
    let oneLine: CGFloat
    private let gap = CCXSpace.s10
    /// Brings the text in from the capsule's round corners.
    private let inset = CCXSpace.s8

    private struct Frames {
        var plus: CGRect, field: CGRect, buttons: CGRect
        var height: CGFloat
    }

    private func frames(_ width: CGFloat, _ subviews: Subviews) -> Frames {
        let plus = subviews[0].sizeThatFits(.unspecified), buttons = subviews[2].sizeThatFits(.unspecified)
        let row = max(plus.height, buttons.height)
        let beside = max(width - plus.width - buttons.width - 2 * gap, 0)
        let short = subviews[1].sizeThatFits(.init(width: beside, height: nil)).height
        if !tall, short < oneLine * 1.3 {
            let height = max(row, short)
            return Frames(plus: CGRect(x: 0, y: height - plus.height, width: plus.width, height: plus.height),
                          field: CGRect(x: plus.width + gap, y: (height - short) / 2, width: beside, height: short),
                          buttons: CGRect(x: width - buttons.width, y: height - buttons.height, width: buttons.width, height: buttons.height),
                          height: height)
        }
        let across = max(width - 2 * inset, 0)
        let long = subviews[1].sizeThatFits(.init(width: across, height: nil)).height
        let height = long + CCXSpace.s4 + row
        return Frames(plus: CGRect(x: 0, y: height - plus.height, width: plus.width, height: plus.height),
                      field: CGRect(x: inset, y: 0, width: across, height: long),
                      buttons: CGRect(x: width - buttons.width, y: height - buttons.height, width: buttons.width, height: buttons.height),
                      height: height)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.replacingUnspecifiedDimensions(by: CGSize(width: 320, height: 0)).width
        return CGSize(width: width, height: frames(width, subviews).height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let f = frames(bounds.width, subviews)
        for (view, frame) in zip(subviews, [f.plus, f.field, f.buttons]) {
            view.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY),
                       proposal: ProposedViewSize(frame.size))
        }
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
