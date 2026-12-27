import AppKit
import SwiftUI

/// One card: the pictures and the text on top; Attach, the model and Stop or Send below.
struct ChatComposer: View {
    @Environment(AppModel.self) private var model
    let draft: ChatDraft
    @Environment(\.chatScale) private var k
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var editor = ChatEditor()

    var body: some View {
        let working = draft.canStop(in: model), agent = model.store.thread(draft.threadId)?.agentName ?? CodingAgent.name(nil)
        VStack(alignment: .leading, spacing: 6) {
            VStack(alignment: .leading, spacing: 10 * k) {
                if !draft.pictures.isEmpty || draft.attaching > 0 { DraftPictures(draft: draft) }
                PromptField(editor: editor, label: "Message \(agent)", text: draft.text, fontSize: 14 * k, edit: { [draft] in draft.text = $0 },
                            send: { [model, draft] now in draft.send(in: model, interrupting: now) },
                            escape: { [model, draft] in draft.escape(in: model) })
                    .overlay(alignment: .topLeading) {
                        if draft.text.isEmpty {
                            Text(working ? "Queue a message · ⌘↩ sends it now" : "Message \(agent)").lineLimit(1)
                                .foregroundStyle(Chrome.textTertiary).allowsHitTesting(false)
                        }
                    }
                    .padding(.horizontal, 4)
                bar(working: working, agent: agent)
            }
            .padding(.horizontal, 10).padding(.top, 12).padding(.bottom, 8)
            // Behind the text and the buttons, so only the space around them gets here.
            .background {
                RoundedRectangle(cornerRadius: 18).fill(Color.ccxChatComposer)
                    .onTapGesture { editor.window?.makeFirstResponder(editor) }
                    .accessibilityHidden(true)
            }
            .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(Chrome.hairline))
            .dropDestination(for: URL.self) { urls, _ in
                guard urls.contains(where: \.isFileURL) else { return false }
                editor.insertFiles(urls)
                return true
            }
            if let notice = draft.notice {
                Text(notice).font(.system(size: 12 * k)).foregroundStyle(Color.ccxStatusNeedsInputFg)
                    .lineLimit(2).help(notice).padding(.horizontal, 14)
            }
        }
        .chatColumn()
        .padding(.top, 8).padding(.bottom, 12)
        .onAppear {
            editor.uploader = model.terminals.uploader(for: .thread(draft.threadId))
            editor.uploading = { [draft] in draft.uploading($0) }
            editor.attach = { [draft, attach = model.terminals.attacher(for: .thread(draft.threadId))] in draft.attach($0, through: attach) }
            draft.type = { [weak editor] in editor?.type($0) ?? false }
            focusEditor()
        }
        .onChange(of: draft.focusRequests) { focusEditor() }
        .onChange(of: draft.blockReason(in: model), initial: true) { _, reason in draft.blockChanged(to: reason) }
    }

    private func bar(working: Bool, agent: String) -> some View {
        HStack(spacing: 8) {
            Button(action: pickFiles) {
                Image(systemName: "plus").font(.system(size: 14 * k, weight: .medium)).foregroundStyle(Chrome.textSecondary)
                    .frame(width: 28 * k, height: 28 * k).contentShape(Circle())
            }
            .buttonStyle(.plain)
            .modifier(HoverCircle())
            .help("Attach pictures or files")
            .accessibilityLabel("Attach")
            .accessibilityIdentifier("chat.attach")
            Spacer(minLength: 8)
            ModelPill(threadId: draft.threadId)
            // Beside Send, never in its place while there is something to send: a click cannot do the other thing.
            if working {
                RoundButton(symbol: "stop.fill", size: 11, prominent: draft.isEmpty, enabled: !draft.stopping, stops: true) { draft.stop(in: model) }
                    .accessibilityLabel("Stop")
                    .accessibilityIdentifier("chat.stop")
                    .help("Stop \(agent) (Esc)")
            }
            if !working || !draft.isEmpty {
                RoundButton(symbol: draft.sending ? "ellipsis" : "arrow.up", size: 14, prominent: true, enabled: draft.canSend(in: model)) { editor.submit() }
                    .accessibilityLabel("Send")
                    .help(draft.blockReason(in: model) ?? (working ? "Queue (Return) · Send now (Command-Return) · New line (Shift-Return)" : "Send (Return) · New line (Shift-Return)"))
            }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: working)
    }

    private func pickFiles() {
        guard let window = editor.window else { return }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.prompt = "Attach"
        panel.beginSheetModal(for: window) { [editor] answer in
            if answer == .OK { editor.insertFiles(panel.urls) }
        }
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

private struct RoundButton: View {
    @Environment(\.chatScale) private var k
    let symbol: String
    let size: CGFloat
    let prominent: Bool
    let enabled: Bool
    /// Red, so it is never taken for Send.
    var stops = false
    let action: () -> Void

    var body: some View {
        let filled = prominent && enabled
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: size * k, weight: .semibold))
                .foregroundStyle(stops && enabled ? Color.ccxStatusFailedFg : filled ? Color.ccxActionPrimaryFg : enabled ? Chrome.textPrimary : Chrome.textTertiary)
                .frame(width: 28 * k, height: 28 * k)
                .background(stops && enabled ? Color.ccxStatusFailedDot.opacity(0.22) : filled ? Color.ccxActionPrimaryBg : Color.ccxChatControl, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .transition(.opacity)
    }
}

private struct HoverCircle: ViewModifier {
    @State private var hover = false

    func body(content: Content) -> some View {
        content.background(hover ? Chrome.tabSelected : .clear, in: Circle()).onHover { hover = $0 }
    }
}

private struct DraftPictures: View {
    @Environment(\.chatScale) private var k
    let draft: ChatDraft

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(draft.pictures) { picture in
                    let name = (picture.path as NSString).lastPathComponent
                    Group {
                        if let image = picture.thumbnail {
                            Image(nsImage: image).resizable().scaledToFill()
                        } else {
                            Image(systemName: "photo").foregroundStyle(Chrome.textTertiary)
                        }
                    }
                    .frame(width: 56 * k, height: 56 * k)
                    .background(Color.ccxChatWell)
                    .clipShape(.rect(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Chrome.hairline))
                    .overlay(alignment: .topTrailing) {
                        Button { draft.remove(picture) } label: {
                            Image(systemName: "xmark").font(.system(size: 8, weight: .bold)).foregroundStyle(Chrome.textPrimary)
                                .frame(width: 16, height: 16).background(Color.ccxSurfaceBase.opacity(0.85), in: Circle())
                                .padding(3).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Remove \(name)")
                    }
                    .help(name)
                }
                if draft.attaching > 0 { ProgressView().controlSize(.small).frame(width: 56 * k, height: 56 * k) }
            }
        }
        .accessibilityIdentifier("chat.pictures")
    }
}

/// Keep the marked word visible to the Send button without replacing the editor's composition.
final class ChatEditor: NSTextView, ObservableObject {
    var edit: (String) -> Void = { _ in }
    /// True: also stop the turn Claude is in.
    var send: (Bool) -> Void = { _ in }
    /// Esc; false when there was nothing to stop.
    var escape: () -> Bool = { false }

    /// A sent message that is still at the start of the text: taking it out would break the word being composed after it.
    private var sent: String?

    /// The draft's text, as the view hands it down.
    func show(_ text: String) {
        guard string != text else { return }
        if hasMarkedText() {
            let all = string as NSString, kept = (text as NSString).length
            if kept > 0, all.hasSuffix(text) { sent = all.substring(to: all.length - kept) }
            return
        }
        sent = nil
        string = text
        // A programmatic change leaves typing undo pointing at the old text (⌘Z would raise a range exception).
        undoManager?.removeAllActions()
    }

    /// The text without the sent message that waits to be taken out.
    private var unsent: String {
        guard let sent, (string as NSString).hasPrefix(sent) else { return string }
        return (string as NSString).substring(from: (sent as NSString).length)
    }

    /// Once the word is done.
    private func dropSent() {
        guard let sent, !hasMarkedText() else { return }
        self.sent = nil
        let count = (sent as NSString).length, at = selectedRange()
        guard (string as NSString).hasPrefix(sent), let textStorage else { return }
        textStorage.replaceCharacters(in: NSRange(location: 0, length: count), with: "")
        let start = max(0, at.location - count)
        setSelectedRange(NSRange(location: start, length: max(0, NSMaxRange(at) - count) - start))
        undoManager?.removeAllActions()
    }

    override func didChangeText() {
        super.didChangeText()
        dropSent()
        edit(unsent)
    }

    override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
        edit(unsent)
    }

    func submit(now: Bool = false) {
        TextComposition.commit(in: self)
        dropSent()
        edit(string)
        send(now)
    }

    /// A key pressed while the messages had the keyboard. As an event, not as text: an input method composes from it.
    func type(_ event: NSEvent) -> Bool {
        guard let window, window.makeFirstResponder(self) else { return false }
        setSelectedRange(NSRange(location: (string as NSString).length, length: 0))
        keyDown(with: event)
        return true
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

    /// Esc with nothing to stop would open the list of word completions, and the next Return would pick one of them.
    override func complete(_ sender: Any?) {}

    /// What the composer takes in as files. Its own `readablePasteboardTypes` stay text.
    static let fileTypes = [.fileURL, .png, .tiff] + NSFilePromiseReceiver.readableDraggedTypes.map { NSPasteboard.PasteboardType($0) }

    private func offersFiles(_ sender: any NSDraggingInfo) -> Bool {
        sender.draggingPasteboard.availableType(from: Self.fileTypes) != nil
    }

    /// A tab or sidebar row let go over the composer: not text for it.
    private func isInternal(_ sender: any NSDraggingInfo) -> Bool { TerminalDrop.isInternal(sender.draggingPasteboard) }

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        if isInternal(sender) { return [] }
        return offersFiles(sender) ? .copy : super.draggingEntered(sender)
    }

    override func draggingUpdated(_ sender: any NSDraggingInfo) -> NSDragOperation {
        if isInternal(sender) { return [] }
        return offersFiles(sender) ? .copy : super.draggingUpdated(sender)
    }

    override func prepareForDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        !isInternal(sender) && (offersFiles(sender) || super.prepareForDragOperation(sender))
    }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        let pasteboard = sender.draggingPasteboard
        if isInternal(sender) { return false }
        // The floating thumbnail of a screenshot promises its file.
        return insertFiles(from: pasteboard) || PromisedDrop.receive(from: pasteboard) { [weak self] in self?.insertFiles($0) }
            || insertPicture(from: pasteboard) || super.performDragOperation(sender)
    }

    var pasteboard = NSPasteboard.general

    override func paste(_ sender: Any?) {
        if insertFiles(from: pasteboard) { return }
        // Text copied together with a picture of itself (a spreadsheet's cells) is text.
        guard let text = pasteboard.string(forType: .string) else {
            _ = insertPicture(from: pasteboard)
            return
        }
        TextComposition.commit(in: self)
        insertText(text, replacementRange: selectedRange())
    }

    /// A text view without pictures of its own would switch Paste off.
    override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        if item.action == #selector(paste(_:)), pasteboard.availableType(from: [.fileURL, .png, .tiff]) != nil { return true }
        return super.validateUserInterfaceItem(item)
    }

    private func insertFiles(from pasteboard: NSPasteboard) -> Bool {
        let files = TerminalDrop.files(from: pasteboard)
        insertFiles(files)
        return !files.isEmpty
    }

    private func insertPicture(from pasteboard: NSPasteboard) -> Bool {
        guard let png = TerminalDrop.pastedImagePNG(pasteboard), let file = try? TerminalDrop.writePasted(png) else { return false }
        attach([file])
        return true
    }

    /// Pictures become attachments; the paths of other files go in at the cursor.
    var attach: ([URL]) -> Void = { _ in }

    /// Another Mac's thread: dropped files are sent there first and their paths there inserted (TerminalPool).
    var uploader: (@MainActor ([URL]) async -> [String]?)?
    /// Files on their way there: true at the start, false once their paths are in the text.
    var uploading: (Bool) -> Void = { _ in }

    func insertFiles(_ all: [URL]) {
        let pictures = all.filter { SentAttachments.File(path: $0.path).isImage }
        if !pictures.isEmpty { attach(pictures) }
        let files = all.filter { !pictures.contains($0) }
        guard !files.isEmpty else { return }
        if let uploader {
            uploading(true)
            Task { @MainActor [weak self, uploading] in
                defer { uploading(false) }
                guard let self, let paths = await uploader(files), !paths.isEmpty else { return }
                TextComposition.commit(in: self)
                self.insertPaths(paths.map(TerminalDrop.shellQuoted).joined(separator: " "))
            }
            return
        }
        guard let paths = TerminalDrop.text(forFiles: files) else { return }
        TextComposition.commit(in: self)
        insertPaths(paths)
    }

    /// At the cursor, apart from the words around it.
    private func insertPaths(_ paths: String) {
        let text = string as NSString, at = selectedRange()
        func isSpace(_ i: Int) -> Bool { text.substring(with: text.rangeOfComposedCharacterSequence(at: i)).allSatisfy(\.isWhitespace) }
        let before = at.location > 0 && !isSpace(at.location - 1) ? " " : ""
        let after = NSMaxRange(at) < text.length && isSpace(NSMaxRange(at)) ? "" : " "
        insertText(before + paths + after, replacementRange: at)
    }
}

private struct PromptField: NSViewRepresentable {
    let editor: ChatEditor
    let label: String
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
        editor.registerForDraggedTypes(ChatEditor.fileTypes + [.string])
        scroll.documentView = editor
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        editor.edit = edit
        editor.send = send
        editor.escape = escape
        editor.setAccessibilityLabel(label)
        editor.show(text)
        if editor.font?.pointSize != fontSize { editor.font = .systemFont(ofSize: fontSize) }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
        guard let width = proposal.width, width > 0, let font = editor.font else { return nil }
        // Include the empty line after Shift-Return.
        let sample = (text + "\u{200B}") as NSString
        let line = editor.layoutManager?.defaultLineHeight(for: font) ?? 17
        let limit = 8 * line
        let bounds = sample.boundingRect(with: NSSize(width: width, height: limit),
                                         options: .usesLineFragmentOrigin, attributes: [.font: font])
        let height = min(limit, max(18, ceil(bounds.height) + 1))
        return CGSize(width: width, height: height)
    }
}
