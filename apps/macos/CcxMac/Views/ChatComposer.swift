import AppKit
import SwiftUI

@MainActor
@Observable
final class ChatDraft {
    var text = "" {
        didSet {
            if oldValue != text { notice = nil }
        }
    }
    private(set) var sending = false
    /// The turn is being stopped: until the status says so, or a moment later.
    private(set) var stopping = false
    private(set) var notice: String?
    /// How many messages were delivered: the chat goes to its end after each.
    private(set) var sent = 0
    /// Requests to put the cursor in the composer.
    private(set) var focusRequests = 0

    let threadId: String

    init(threadId: String) { self.threadId = threadId }

    func focus() { focusRequests += 1 }

    func isWorking(in model: AppModel) -> Bool {
        model.store.thread(threadId)?.status == .working || model.store.state.activity(threadId)?.state == .working
    }

    /// Main's chat is on show and no dialog is open: what is typed would answer it.
    private func reachesClaude(in model: AppModel) -> Bool {
        let store = model.store
        guard let thread = store.thread(threadId), model.showsChat(thread), model.chatAgent(for: thread) == nil else { return false }
        return thread.status != .needsInput && thread.awaitingTrust != true && store.state.pendingPermission(forThread: threadId) == nil
    }

    func canSend(in model: AppModel) -> Bool {
        !sending && reachesClaude(in: model) && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    func canStop(in model: AppModel) -> Bool { isWorking(in: model) && reachesClaude(in: model) }

    /// Take the snapshot before yielding. Another Return cannot submit it twice, and the
    /// response must not erase a new draft typed while the daemon was checking the terminal.
    /// While Claude works the message waits in Claude Code's queue; `interrupting` stops the turn, so it is read now.
    @discardableResult
    func send(in model: AppModel, interrupting: Bool = false) -> Task<Void, Never>? {
        guard canSend(in: model) else { return nil }
        let prompt = text
        let mode: PromptWhileWorking = interrupting ? .interrupt : .queue
        let working = isWorking(in: model)
        let feed = model.store.feed(TranscriptKey(threadId: threadId, agentId: nil))
        let earlier = feed.said(prompt)
        sending = true
        notice = nil
        return Task {
            defer { sending = false }
            do {
                let response: PromptResponse
                do {
                    response = try await model.api.sendPrompt(threadId: threadId, text: prompt, whileWorking: working ? mode : nil)
                } catch let error as DaemonClientError where !working && error.status == 409
                    && error.localizedDescription.contains("is working") {
                    // It began to work a moment ago.
                    response = try await model.api.sendPrompt(threadId: threadId, text: prompt, whileWorking: mode)
                }
                switch response.ok ? response.delivery : nil {
                case .submitted:
                    sent += 1
                    if text == prompt { text = "" }
                case .queued:
                    feed.queue(prompt, earlier: earlier)
                    sent += 1
                    if text == prompt { text = "" }
                case .pending:
                    notice = "Your message is waiting in the terminal."
                case .launched:
                    sent += 1
                    // Claude starts with it as its first message: keeping the draft would invite a second send.
                    if text == prompt { text = "" }
                    notice = "Claude started with your message."
                case nil:
                    notice = "Delivery unconfirmed. Check the terminal before resending."
                }
            } catch let error as DaemonClientError where error.status == 400 && error.localizedDescription.contains("whileWorking") {
                notice = "Claude is working. \(Self.update(model)) to send meanwhile."
            } catch {
                notice = Self.sentence(error)
            }
        }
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
                notice = "\(Self.update(model)) to stop Claude from here."
            } catch {
                notice = "Couldn't stop Claude. \(Self.sentence(error))"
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

struct ChatComposer: View {
    @Environment(AppModel.self) private var model
    let draft: ChatDraft
    @Environment(\.chatScale) private var k
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var editor = ChatEditor()

    var body: some View {
        let enabled = draft.canSend(in: model)
        let working = draft.canStop(in: model)
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .bottom, spacing: 8) {
                PromptField(editor: editor, text: draft.text, fontSize: 14 * k, edit: { [draft] in draft.text = $0 },
                            send: { [model, draft] now in draft.send(in: model, interrupting: now) },
                            escape: { [model, draft] in draft.escape(in: model) })
                    .overlay(alignment: .topLeading) {
                        if draft.text.isEmpty {
                            Text(working ? "Queue a message · ⌘↩ sends it now" : "Message Claude").lineLimit(1)
                                .foregroundStyle(Chrome.textTertiary).allowsHitTesting(false)
                        }
                    }
                    .padding(.vertical, 5)
                if working {
                    // Beside Send, never in its place: a click cannot do the other thing.
                    Button { draft.stop(in: model) } label: {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 11 * k, weight: .semibold))
                            .foregroundStyle(draft.stopping ? Chrome.textTertiary : Chrome.textPrimary)
                            .frame(width: 28 * k, height: 28 * k)
                            .background(Chrome.tabHover, in: Circle())
                            .overlay(Circle().strokeBorder(Chrome.hairline))
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(draft.stopping)
                    .transition(.opacity)
                    .accessibilityLabel("Stop")
                    .accessibilityIdentifier("chat.stop")
                    .help("Stop Claude (Esc)")
                }
                Button { editor.submit() } label: {
                    Image(systemName: draft.sending ? "ellipsis" : "arrow.up")
                        .font(.system(size: 14 * k, weight: .semibold))
                        .foregroundStyle(enabled ? Color.ccxActionPrimaryFg : Chrome.textTertiary)
                        .frame(width: 28 * k, height: 28 * k)
                        .background(enabled ? Color.ccxActionPrimaryBg : Chrome.tabHover, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(!enabled)
                .accessibilityLabel("Send")
                .help(working ? "Queue (Return) · Send now (Command-Return) · New line (Shift-Return)" : "Send (Return) · New line (Shift-Return)")
            }
            .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: working)
            .padding(.leading, 14).padding(.trailing, 8).padding(.vertical, 8)
            // Behind the text and Send, so only the space around them gets here.
            .background {
                RoundedRectangle(cornerRadius: 14).fill(Color.ccxChatWell)
                    .onTapGesture { editor.window?.makeFirstResponder(editor) }
                    .accessibilityHidden(true)
            }
            .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Chrome.hairline))
            .dropDestination(for: URL.self) { urls, _ in
                guard urls.contains(where: \.isFileURL) else { return false }
                editor.insertFiles(urls)
                return true
            }
            if let notice = draft.notice {
                Text(notice).font(.system(size: 12 * k)).foregroundStyle(Color.ccxStatusNeedsInputDot)
                    .lineLimit(1).help(notice)
            }
        }
        .frame(maxWidth: ChatLayout.maxWidth * k)
        .padding(.horizontal, 24).padding(.vertical, 12)
        .onAppear {
            editor.uploader = model.terminals.uploader(for: .thread(draft.threadId))
            focusEditor()
        }
        .onChange(of: draft.focusRequests) { focusEditor() }
    }

    /// Once the editor is in its window, unless the other pane or an overlay has the keyboard by then.
    private func focusEditor() {
        DispatchQueue.main.async {
            guard model.activeThread?.id == draft.threadId, let window = editor.window,
                  !InputCapture.shared.isCaptured(in: window) else { return }
            window.makeFirstResponder(editor)
        }
    }
}

/// Keep the marked word visible to the Send button without replacing the editor's composition.
final class ChatEditor: NSTextView, ObservableObject {
    var edit: (String) -> Void = { _ in }
    /// True: also stop the turn Claude is in.
    var send: (Bool) -> Void = { _ in }
    /// Esc; false when there was nothing to stop.
    var escape: () -> Bool = { false }

    override func didChangeText() {
        super.didChangeText()
        edit(string)
    }

    override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
        edit(self.string)
    }

    func submit(now: Bool = false) {
        edit(TextComposition.commit(in: self))
        send(now)
    }

    override func keyDown(with event: NSEvent) {
        // A word being composed takes Esc first. Held down, it stops one turn, not the next one too.
        if event.keyCode == 53, event.modifierFlags.isDisjoint(with: [.control, .option, .command, .shift]), !hasMarkedText(),
           event.isARepeat || escape() { return }
        guard event.keyCode == 36 || event.keyCode == 76,
              event.modifierFlags.isDisjoint(with: [.control, .option]) else {
            return super.keyDown(with: event)
        }
        if event.modifierFlags.contains(.command) {
            if !event.isARepeat { submit(now: true) }
        } else if event.modifierFlags.contains(.shift) {
            TextComposition.commit(in: self)
            insertNewline(nil)
        } else if !event.isARepeat {
            submit()
        }
    }

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        if sender.draggingPasteboard.availableType(from: [.fileURL]) != nil { return .copy }
        return super.draggingEntered(sender)
    }

    override func draggingUpdated(_ sender: any NSDraggingInfo) -> NSDragOperation {
        if sender.draggingPasteboard.availableType(from: [.fileURL]) != nil { return .copy }
        return super.draggingUpdated(sender)
    }

    override func prepareForDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        sender.draggingPasteboard.availableType(from: [.fileURL]) != nil || super.prepareForDragOperation(sender)
    }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        let files = TerminalDrop.files(from: sender.draggingPasteboard)
        guard !files.isEmpty else { return super.performDragOperation(sender) }
        insertFiles(files)
        return true
    }

    /// Another Mac's thread: dropped files are sent there first and their paths there inserted (TerminalPool).
    var uploader: (@MainActor ([URL]) async -> [String]?)?

    func insertFiles(_ files: [URL]) {
        if let uploader {
            Task { @MainActor [weak self] in
                guard let self, let paths = await uploader(files), !paths.isEmpty else { return }
                TextComposition.commit(in: self)
                self.insertText(paths.map(TerminalDrop.shellQuoted).joined(separator: " "), replacementRange: self.selectedRange())
            }
            return
        }
        guard let paths = TerminalDrop.text(forFiles: files) else { return }
        TextComposition.commit(in: self)
        insertText(paths, replacementRange: selectedRange())
    }
}

private struct PromptField: NSViewRepresentable {
    let editor: ChatEditor
    let text: String
    let fontSize: CGFloat
    let edit: (String) -> Void
    let send: (Bool) -> Void
    let escape: () -> Bool

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        editor.isRichText = false
        editor.drawsBackground = false
        editor.font = .systemFont(ofSize: fontSize)
        editor.textColor = .labelColor
        editor.isAutomaticQuoteSubstitutionEnabled = false
        editor.isAutomaticDashSubstitutionEnabled = false
        editor.allowsUndo = true
        editor.isVerticallyResizable = true
        editor.autoresizingMask = [.width]
        editor.textContainer?.widthTracksTextView = true
        editor.textContainer?.lineFragmentPadding = 0
        editor.registerForDraggedTypes([.fileURL])
        editor.setAccessibilityLabel("Message Claude")
        scroll.documentView = editor
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        editor.edit = edit
        editor.send = send
        editor.escape = escape
        if editor.string != text && !editor.hasMarkedText() {
            editor.string = text
            // A programmatic change leaves typing undo pointing at the old text (⌘Z would raise a range exception).
            editor.undoManager?.removeAllActions()
        }
        if editor.font?.pointSize != fontSize { editor.font = .systemFont(ofSize: fontSize) }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
        guard let width = proposal.width, width > 0, let font = editor.font else { return nil }
        // Include the empty line after Shift-Return.
        let sample = (text + "\u{200B}") as NSString
        let line = editor.layoutManager?.defaultLineHeight(for: font) ?? 17
        let limit = 5 * line
        let bounds = sample.boundingRect(with: NSSize(width: width, height: limit),
                                         options: .usesLineFragmentOrigin, attributes: [.font: font])
        let height = min(limit, max(18, ceil(bounds.height) + 1))
        return CGSize(width: width, height: height)
    }
}
