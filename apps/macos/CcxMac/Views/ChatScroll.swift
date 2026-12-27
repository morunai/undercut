import AppKit
import SwiftUI

/// The scroll view of a chat. AppKit's own, with all rows in one hosting view: scrolling then only moves that view. In a
/// SwiftUI `ScrollView` each step ran several updates of the whole window, with the position of every text of every row.
struct ChatScroll<Content: View>: NSViewRepresentable {
    let model: AppModel
    let key: TranscriptKey
    let end: ChatEnd
    /// Made once: what changes later is observed by the content itself.
    let content: (ChatScrollState) -> Content

    func makeNSView(context: Context) -> ChatScrollView {
        let state = ChatScrollState(end: end) { [model, key] in ChatColumn.isWorking(key, in: model.store) }
        let view = ChatScrollView(state: state, model: model, key: key)
        let host = ChatHost(rootView: content(state))
        // `ChatScrollState.show` gives it its height; asked for its ideal size it would lay all rows out once more.
        host.sizingOptions = []
        host.safeAreaRegions = []
        host.autoresizingMask = .width
        view.documentView = host
        view.clip.host = host
        return view
    }

    func updateNSView(_ view: ChatScrollView, context: Context) {}
}

/// What the clip view needs to know of the hosting view, whatever its content is.
@MainActor
private protocol StillWhileScrolled: NSView {
    var isScrolled: Bool { get set }
    /// Takes the place where the scrolling left it.
    func settle()
}

/// The rows. SwiftUI lays out a hosting view each time it moves in its window, and all of the window with it, though nothing
/// in it changes. This one stays as it is while it is scrolled, and learns its new place when that is over.
private final class ChatHost<Content: View>: NSHostingView<Content>, StillWhileScrolled {
    var isScrolled = false
    private var isBehind = false

    override var needsLayout: Bool {
        get { super.needsLayout }
        set {
            if isScrolled, newValue { isBehind = true } else { super.needsLayout = newValue }
        }
    }

    override var needsUpdateConstraints: Bool {
        get { super.needsUpdateConstraints }
        set { if !isScrolled || !newValue { super.needsUpdateConstraints = newValue } }
    }

    func settle() {
        guard isBehind else { return }
        isBehind = false
        super.needsLayout = true
    }

    /// A click right after scrolling: what is under it matters now, not in a moment.
    override func hitTest(_ point: NSPoint) -> NSView? {
        if isBehind, let event = NSApp.currentEvent?.type, [.leftMouseDown, .rightMouseDown, .otherMouseDown].contains(event) {
            settle()
            layoutSubtreeIfNeeded()
        }
        return super.hitTest(point)
    }
}

final class ChatClipView: NSClipView {
    fileprivate weak var host: StillWhileScrolled?
    private var settling: DispatchWorkItem?

    override func scroll(to point: NSPoint) { scrolled { super.scroll(to: point) } }
    override func setBoundsOrigin(_ origin: NSPoint) { scrolled { super.setBoundsOrigin(origin) } }

    private func scrolled(_ move: () -> Void) {
        host?.isScrolled = true
        move()
        host?.isScrolled = false
        settling?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.host?.settle() }
        settling = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1, execute: work)
    }

    /// What follows from a scroll is no part of it.
    func apart(_ work: () -> Void) {
        let was = host?.isScrolled ?? false
        host?.isScrolled = false
        work()
        host?.isScrolled = was
    }
}

final class ChatScrollView: NSScrollView {
    let clip = ChatClipView()
    let state: ChatScrollState
    private let model: AppModel
    private let key: TranscriptKey

    init(state: ChatScrollState, model: AppModel, key: TranscriptKey) {
        self.state = state
        self.model = model
        self.key = key
        super.init(frame: .zero)
        contentView = clip
        drawsBackground = false
        hasVerticalScroller = true
        // A scroll bar with a track of its own (a mouse is connected) would push the messages out of line with the composer.
        scrollerStyle = .overlay
        automaticallyAdjustsContentInsets = false
        contentView.postsBoundsChangedNotifications = true
        contentView.postsFrameChangedNotifications = true
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(moved), name: NSView.boundsDidChangeNotification, object: contentView)
        center.addObserver(self, selector: #selector(moved), name: NSView.frameDidChangeNotification, object: contentView)
        center.addObserver(self, selector: #selector(stopped), name: NSScrollView.didEndLiveScrollNotification, object: self)
        // The system's setting for scroll bars changed: AppKit has just applied it.
        center.addObserver(self, selector: #selector(keepScroller), name: NSScroller.preferredScrollerStyleDidChangeNotification, object: nil)
        state.glide.view = self
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    @objc private func moved() { clip.apart(state.moved) }

    @objc private func keepScroller() {
        DispatchQueue.main.async { [weak self] in self?.scrollerStyle = .overlay }
    }

    /// What is under the pointer now is something else, though the pointer did not move.
    @objc private func stopped() {
        guard let window, let document = documentView else { return }
        let point = window.mouseLocationOutsideOfEventStream
        guard bounds.contains(convert(point, from: nil)),
              let event = NSEvent.mouseEvent(with: .mouseMoved, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                             windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 0, pressure: 0) else { return }
        document.mouseMoved(with: event)
    }

    // MARK: Keys

    override var acceptsFirstResponder: Bool { true }
    override var focusRingType: NSFocusRingType { get { .none } set {} }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        // Main's composer takes the keyboard; a chat that is only to read has none.
        guard let window, !key.isMain, model.activeThread?.id == key.threadId, !InputCapture.shared.isCaptured(in: model.window) else { return }
        window.makeFirstResponder(self)
    }

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        super.mouseDown(with: event)
    }

    /// Also what a selected text in the chat leaves over.
    override func keyDown(with event: NSEvent) {
        let modifiers = event.modifierFlags.intersection([.command, .control, .option, .shift])
        let isPlain = modifiers.isEmpty
        switch event.specialKey {
        case .home? where isPlain: state.glide.jump(toEnd: false)
        case .end? where isPlain: state.goToEnd(gliding: false)
        case .pageUp? where isPlain: scrollPageUp(nil)
        case .pageDown? where isPlain: scrollPageDown(nil)
        case .upArrow? where isPlain: scrollLineUp(nil)
        case .downArrow? where isPlain: scrollLineDown(nil)
        default:
            if event.keyCode == 49, modifiers.isSubset(of: .shift) {
                isPlain ? scrollPageDown(nil) : scrollPageUp(nil)
            } else if event.keyCode == 53, isPlain {
                if !(key.isMain && model.chatDraft(for: key.threadId).escape(in: model)) { super.keyDown(with: event) }
            } else if !(key.isMain && modifiers.isSubset(of: .shift) && ChatTyping.redirects(characters: event.characters ?? "", modifiers: [])
                        && !InputCapture.shared.isCaptured(in: model.window) && model.chatDraft(for: key.threadId).type(event)) {
                super.keyDown(with: event)
            }
        }
    }
}

/// Where the reader is in the chat. Not observed: it changes with every step of a scroll, and nothing is drawn from it.
@MainActor
final class ChatScrollState {
    /// All rows as they were laid out last.
    struct Content: Equatable {
        var size = CGSize.zero
        /// The text size: it changes the height too.
        var scale: CGFloat = 1
    }

    private(set) var position: ChatPosition?
    let glide = ChatGlide()
    /// The newest row drawn so far: rows behind it have just arrived.
    var newest: String?
    private let end: ChatEnd
    private let isWorking: () -> Bool
    private var content: Content?

    init(end: ChatEnd, isWorking: @escaping () -> Bool) {
        self.end = end
        self.isWorking = isWorking
    }

    /// The rows have this size now.
    func show(_ content: Content) {
        self.content = content
        guard let document = glide.view?.documentView else { return }
        if document.frame.height != content.size.height { document.setFrameSize(NSSize(width: document.frame.width, height: content.size.height)) }
        moved()
    }

    /// The reader scrolled, or the rows or the window changed.
    func moved() {
        guard let content, let clip = glide.view?.contentView, clip.bounds.height > 0 else { return }
        let new = ChatPosition(content: CGRect(origin: CGPoint(x: 0, y: -clip.bounds.minY), size: content.size), viewport: clip.bounds.height,
                               scale: content.scale)
        guard new != position else { return }
        let old = position
        position = new
        if new.atBottom {
            if end.isAway { end.isAway = false }
            if end.lastTurnOpen, !isWorking() { end.lastTurnOpen = false }
        }
        let heading = glide.isRunning || glide.isHeading
        if !glide.isRunning { glide.isHeading = false }
        guard !end.isOpening, !glide.isAdding, new.shouldFollow(from: old, gliding: heading) else {
            if new.isFarFromEnd, !glide.isRunning, !end.isAway {
                end.hasNews = false
                end.isAway = true
            }
            return
        }
        // A chat just opened is at its end at once.
        goToEnd(gliding: newest != nil && old.map(new.hasNewContent) == true)
    }

    /// Glides only a short way and never under Reduce Motion; otherwise it is there at once.
    func goToEnd(gliding: Bool) {
        glide.isHeading = true
        if gliding, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion, glide.isRunning || position?.isNearEnd == true, glide.start() { return }
        glide.stop()
        glide.jump()
    }
}

/// A short glide to the end. The end moves while messages arrive and rows above are let go.
@MainActor
final class ChatGlide {
    weak var view: NSScrollView?
    private var task: Task<Void, Never>?
    var isRunning: Bool { task != nil }
    /// Sent to the end, and not seen there yet: what arrives meanwhile is followed too.
    var isHeading = false
    /// Now, also when the reader scrolled since the last layout.
    var isAtEnd: Bool {
        guard let view, let document = view.documentView else { return false }
        return document.frame.height - view.contentView.bounds.maxY <= 24
    }

    func stop() {
        task?.cancel()
        task = nil
    }

    /// Rows are being added above.
    private(set) var isAdding = false

    /// Adds rows above and lays them out; when this returns the reader, or the end, is where it was in the window. Moved here
    /// and not by SwiftUI: a scroll it is asked for can come late, over one of the reader's own.
    func add(_ rows: () -> Void) {
        guard let view, let document = view.documentView else { return rows() }
        let before = document.frame.height, top = top
        isAdding = true
        rows()
        for _ in 0..<6 where document.frame.height == before { document.layoutSubtreeIfNeeded() }
        view.contentView.scroll(to: NSPoint(x: 0, y: top + document.frame.height - before))
        view.reflectScrolledClipView(view.contentView)
        isAdding = false
        isHeading = false
    }

    var top: CGFloat { view?.contentView.bounds.minY ?? 0 }

    /// At once.
    func jump(toEnd: Bool = true) {
        guard let view, let document = view.documentView else { return }
        let clip = view.contentView
        clip.scroll(to: NSPoint(x: 0, y: toEnd ? max(0, document.frame.height - clip.bounds.height) : 0))
        view.reflectScrolledClipView(clip)
    }

    /// False: there is no scroll view to move.
    func start() -> Bool {
        guard let view, let document = view.documentView else { return false }
        stop()
        let clip = view.contentView, begin = Date.now
        func end() -> CGFloat { max(0, document.frame.height - clip.bounds.height) }
        let distance = end() - clip.bounds.minY
        var last = clip.bounds.minY, height = document.frame.height
        task = Task { [weak self] in
            var t = 0.0
            while t < 1 {
                try? await Task.sleep(for: .milliseconds(8))
                if Task.isCancelled { return }
                // Higher than it was put: the reader takes over. Not when the rows changed: letting old ones go moves it too.
                if document.frame.height == height, clip.bounds.minY < min(last, end()) - 0.5 {
                    self?.isHeading = false
                    break
                }
                height = document.frame.height
                t = min(1, Date.now.timeIntervalSince(begin) / 0.25)
                last = max(0, end() - distance * pow(1 - t, 3))
                clip.scroll(to: NSPoint(x: 0, y: last))
                view.reflectScrolledClipView(clip)
            }
            self?.task = nil
        }
        return true
    }
}
