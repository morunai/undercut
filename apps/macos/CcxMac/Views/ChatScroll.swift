import AppKit
import SwiftUI

/// The scroll view of a chat. AppKit's own, with the rows in a hosting view: scrolling then only moves that view. In a
/// SwiftUI `ScrollView` each step ran several updates of the whole window, with the position of every text of every row.
/// What moves by itself at the end (the reply being written, the spinner) is in a second one, so the rows stay as they are.
struct ChatScroll<Rows: View, Tail: View>: NSViewRepresentable {
    let model: AppModel
    let settings: TerminalSettings
    let key: TranscriptKey
    let end: ChatEnd
    /// Its size when it opens: the rows are laid out for it at once, and not for no width before.
    let opening: CGSize
    /// Made once: what changes later is observed by the content itself.
    let rows: (ChatScrollState) -> Rows
    let tail: () -> Tail

    func makeNSView(context: Context) -> ChatScrollView {
        let state = ChatScrollState(end: end) { [model, key] in ChatColumn.isWorking(key, in: model.store) }
        let document = ChatDocumentView(state: state)
        document.frame.size.width = opening.width
        let surroundings = ChatSurroundings(model: model, settings: settings, end: end, threadId: key.threadId)
        document.show(ChatHost(rootView: ChatPart(content: rows(state)) { [weak document] in document?.measured($0, part: 0) }.modifier(surroundings)),
                      ChatHost(rootView: ChatPart(content: tail()) { [weak document] in document?.measured($0, part: 1) }.modifier(surroundings)))
        return ChatScrollView(frame: NSRect(origin: .zero, size: opening), state: state, document: document, model: model, key: key)
    }

    func updateNSView(_ view: ChatScrollView, context: Context) {}

    /// All the room there is. Left to SwiftUI, it would ask everything in the chat for its smallest size.
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: ChatScrollView, context: Context) -> CGSize? {
        proposal.replacingUnspecifiedDimensions()
    }
}

/// What reaches the chat's own hosting views from outside.
private struct ChatSurroundings: ViewModifier {
    let model: AppModel
    let settings: TerminalSettings
    let end: ChatEnd
    let threadId: String

    func body(content: Content) -> some View {
        let k = settings.chatScale
        content
            .textSelection(.enabled)
            .font(.system(size: 14 * k))
            .foregroundStyle(Chrome.textPrimary)
            .environment(\.chatScale, k)
            .environment(\.openURL, OpenURLAction { [model] in model.openChatLink($0, threadId: threadId) })
            .environment(model).environment(settings).environment(end)
    }
}

/// As high as it is at the width it has, whatever height its hosting view has now.
private struct ChatPart<Content: View>: View {
    @Environment(\.chatScale) private var k
    let content: Content
    let measured: (ChatScrollState.Content) -> Void

    var body: some View {
        content
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: ChatScrollState.Content.self) { [k] in .init(size: $0.size, scale: k) } action: { measured($0) }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    }
}

/// The parts of a chat, one below the other.
final class ChatDocumentView: NSView {
    private let state: ChatScrollState
    private var parts: [StillWhileScrolled] = []
    private var sizes: [ChatScrollState.Content?] = [nil, nil]

    fileprivate init(state: ChatScrollState) {
        self.state = state
        super.init(frame: .zero)
        autoresizingMask = .width
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    fileprivate func show(_ parts: StillWhileScrolled...) {
        self.parts = parts
        // `layout` places them; resized with this view, all of them would lay out again whenever one grows.
        autoresizesSubviews = false
        for part in parts {
            part.frame.size.width = frame.width
            addSubview(part)
        }
    }

    override func setFrameSize(_ size: NSSize) {
        if size.width != frame.width { needsLayout = true }
        super.setFrameSize(size)
    }

    override var isFlipped: Bool { true }
    /// The scroll view hands the keyboard on to its document; the keys come back up to it.
    override var acceptsFirstResponder: Bool { true }
    override var focusRingType: NSFocusRingType { get { .none } set {} }

    fileprivate func measured(_ size: ChatScrollState.Content, part: Int) {
        sizes[part] = size
        needsLayout = true
    }

    /// Both together: a finished reply goes from one to the other, and in between the chat would be too high.
    override func layout() {
        for part in parts where part.frame.width != bounds.width { part.setFrameSize(NSSize(width: bounds.width, height: part.frame.height)) }
        let sizes = sizes.compactMap(\.self)
        if sizes.count == parts.count {
            var y: CGFloat = 0
            for (i, (part, size)) in zip(parts, sizes).enumerated() {
                if i > 0 { y -= ChatPage.overhang * sizes[0].scale }
                let frame = NSRect(x: 0, y: y, width: bounds.width, height: size.size.height)
                if part.frame != frame { part.frame = frame }
                y += frame.height
            }
            // It grows at its end: nothing in it moves.
            if frame.height != y { still { setFrameSize(NSSize(width: frame.width, height: y)) } }
            state.show(.init(size: CGSize(width: sizes[0].size.width, height: y), scale: sizes[0].scale))
        }
        super.layout()
    }

    /// Where they overlap the rows go first: the Copy of the last one lies there.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let inside = convert(point, from: superview)
        if parts.contains(where: \.isBehind) {
            if let event = NSApp.currentEvent?.type, [.leftMouseDown, .rightMouseDown, .otherMouseDown].contains(event) {
                // A click right after scrolling: what is under it matters now, not in a moment.
                for part in parts {
                    part.settle()
                    part.layoutSubtreeIfNeeded()
                }
            } else if wasScrolled, bounds.contains(inside) {
                // The wheel, asked for with each step: SwiftUI would first give every row its new place. And what comes under
                // the pointer meanwhile (a long output) does not take the scrolling over.
                return self
            }
        }
        for part in parts { if let hit = part.hitTest(inside) { return hit } }
        return super.hitTest(point)
    }

    // MARK: Moving

    private var isStill = false { didSet { for part in parts { part.isScrolled = isStill } } }
    private var settling: DispatchWorkItem?

    /// `move` changes only where the parts are, or not even that: they are told once it is over.
    fileprivate func still(_ move: () -> Void) {
        let was = isStill
        isStill = true
        move()
        isStill = was
        settling?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            parts.forEach { $0.settle() }
            if wasScrolled { point() }
        }
        settling = work
        // Longer than it is between two notches of a wheel: all rows are laid out then.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3, execute: work)
    }

    private var wasScrolled = false

    /// By the reader: once it is over the pointer is on something else, though it did not move.
    fileprivate func scrolled(isOver: Bool) {
        wasScrolled = true
        if isOver { still {} }
    }

    private func point() {
        wasScrolled = false
        guard let window, let clip = superview else { return }
        let point = window.mouseLocationOutsideOfEventStream
        guard clip.bounds.contains(clip.convert(point, from: nil)),
              let event = NSEvent.mouseEvent(with: .mouseMoved, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                             windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 0, pressure: 0) else { return }
        for part in parts { part.mouseMoved(with: event) }
    }

    /// What follows from a move is no part of it.
    fileprivate func apart(_ work: () -> Void) {
        let was = isStill
        isStill = false
        work()
        isStill = was
    }
}

@MainActor
private protocol StillWhileScrolled: NSView {
    var isScrolled: Bool { get set }
    /// Has not learned its new place yet.
    var isBehind: Bool { get }
    /// Takes the place where the scrolling left it.
    func settle()
}

/// SwiftUI lays out a hosting view each time it moves in its window, though nothing in it changes. This one stays as it is
/// while it is scrolled, and learns its new place when that is over.
private final class ChatHost<Content: View>: NSHostingView<Content>, StillWhileScrolled {
    var isScrolled = false
    private(set) var isBehind = false

    required init(rootView: Content) {
        super.init(rootView: rootView)
        // `ChatDocumentView` gives it its height; asked for its ideal size it would lay everything out once more.
        sizingOptions = []
        safeAreaRegions = []
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override var needsLayout: Bool {
        get { super.needsLayout }
        set {
            if isScrolled, newValue { isBehind = true } else { super.needsLayout = newValue }
        }
    }

    /// Asked for with each layout; it lays out all of the window. At other times it has to go through: SwiftUI asks again and
    /// again for one that is not answered.
    override var needsUpdateConstraints: Bool {
        get { super.needsUpdateConstraints }
        set { if !isScrolled || !newValue { super.needsUpdateConstraints = newValue } }
    }

    func settle() {
        guard isBehind else { return }
        isBehind = false
        super.needsLayout = true
    }

    override func mouseMoved(with event: NSEvent) {
        settle()
        super.mouseMoved(with: event)
    }
}

final class ChatClipView: NSClipView {
    fileprivate weak var document: ChatDocumentView?

    override func scroll(to point: NSPoint) { scrolled { super.scroll(to: point) } }
    override func setBoundsOrigin(_ origin: NSPoint) { scrolled { super.setBoundsOrigin(origin) } }

    private func scrolled(_ move: () -> Void) {
        guard let document else { return move() }
        document.still(move)
    }
}

final class ChatScrollView: NSScrollView {
    let clip = ChatClipView()
    let state: ChatScrollState
    private let model: AppModel
    private let key: TranscriptKey

    init(frame: NSRect, state: ChatScrollState, document: ChatDocumentView, model: AppModel, key: TranscriptKey) {
        self.state = state
        self.model = model
        self.key = key
        super.init(frame: frame)
        contentView = clip
        documentView = document
        clip.document = document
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
        center.addObserver(self, selector: #selector(scrolled), name: NSScrollView.didLiveScrollNotification, object: self)
        center.addObserver(self, selector: #selector(stopped), name: NSScrollView.didEndLiveScrollNotification, object: self)
        // The system's setting for scroll bars changed: AppKit has just applied it.
        center.addObserver(self, selector: #selector(keepScroller), name: NSScroller.preferredScrollerStyleDidChangeNotification, object: nil)
        state.glide.view = self
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    @objc private func moved() { clip.document?.apart(state.moved) }

    @objc private func keepScroller() {
        DispatchQueue.main.async { [weak self] in self?.scrollerStyle = .overlay }
    }

    @objc private func scrolled() { clip.document?.scrolled(isOver: false) }
    @objc private func stopped() { clip.document?.scrolled(isOver: true) }

    /// What scrolls inside a row (a wide table, a long output) hands on what it has no use for.
    override func wantsForwardedScrollEvents(for axis: NSEvent.GestureAxis) -> Bool { axis == .vertical }

    // MARK: Keys

    func takeKeyboard() { window?.makeFirstResponder(documentView) }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        // Main's composer takes the keyboard; a chat that is only to read has none.
        guard window != nil, !key.isMain, model.activeThread?.id == key.threadId, !InputCapture.shared.isCaptured(in: model.window) else { return }
        takeKeyboard()
    }

    override func mouseDown(with event: NSEvent) {
        takeKeyboard()
        super.mouseDown(with: event)
    }

    private func scroll(pages: CGFloat) { state.glide.scroll(by: pages * max(40, clip.bounds.height - 40)) }

    /// Also what a selected text in the chat leaves over.
    override func keyDown(with event: NSEvent) {
        let modifiers = event.modifierFlags.intersection([.command, .control, .option, .shift])
        let isPlain = modifiers.isEmpty
        switch event.specialKey {
        case .home? where isPlain: state.glide.jump(toEnd: false)
        case .end? where isPlain: state.goToEnd(gliding: false)
        case .pageUp? where isPlain: scroll(pages: -1)
        case .pageDown? where isPlain: scroll(pages: 1)
        case .upArrow? where isPlain: state.glide.scroll(by: -40)
        case .downArrow? where isPlain: state.glide.scroll(by: 40)
        default:
            if event.keyCode == 49, modifiers.isSubset(of: .shift) {
                isPlain ? scroll(pages: 1) : scroll(pages: -1)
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
    /// The chat as it was laid out last.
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

    /// The chat has this size now.
    func show(_ content: Content) {
        self.content = content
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
        paging?.cancel()
        paging = nil
    }

    // MARK: Keys

    private var paging: Task<Void, Never>?
    /// Where the last key scrolls to, while it does: the next one goes on from there.
    private var target: CGFloat = 0

    /// What a key does. Whatever else moves the chat meanwhile (the reader's hand, a jump) ends it.
    func scroll(by distance: CGFloat) {
        guard let view, let document = view.documentView else { return }
        let clip = view.contentView
        func reachable(_ y: CGFloat) -> CGFloat { max(0, min(y, document.frame.height - clip.bounds.height)) }
        let to = reachable((paging == nil ? clip.bounds.minY : target) + distance)
        stop()
        target = to
        func move(_ y: CGFloat) {
            clip.scroll(to: NSPoint(x: 0, y: reachable(y)))
            view.reflectScrolledClipView(clip)
        }
        if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion { return move(to) }
        let begin = Date.now
        var from = clip.bounds.minY, last = from, height = document.frame.height
        paging = Task { [weak self] in
            var t = 0.0
            while t < 1 {
                try? await Task.sleep(for: .milliseconds(8))
                guard let self, !Task.isCancelled else { return }
                let moved = clip.bounds.minY - last
                if document.frame.height != height {
                    // Rows came in above: the same place is further down.
                    height = document.frame.height
                    from += moved
                    target += moved
                } else if abs(moved) > 0.5 {
                    break
                }
                t = min(1, Date.now.timeIntervalSince(begin) / 0.12)
                move(target - (target - from) * pow(1 - t, 3))
                last = clip.bounds.minY
            }
            self?.paging = nil
        }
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
        stop()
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
