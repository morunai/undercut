import Foundation
import Observation

/// Find in a thread's terminal history (Q5) and where its view is scrolled to: the ⌘F bar, the position indicator
/// and "Jump to Live". tmux owns the history (copy mode belongs to the pane), so every move is a daemon call and
/// every view of the thread scrolls together.
@MainActor
@Observable
final class ThreadHistory {
    let threadId: String

    var findOpen = false
    var query = ""
    var regex = false
    var caseSensitive = false
    private(set) var matches: [HistoryMatch] = []
    /// Index into `matches` of the match shown (nil: none chosen yet).
    private(set) var current: Int?
    private(set) var truncated = false
    private(set) var searching = false
    /// A sentence (bad pattern, terminal not open); nil when fine.
    private(set) var problem: String?
    private(set) var position: ScrollPosition?
    /// Rows tmux holds for the pane (history + screen), from the last search.
    private(set) var totalLines = 0

    @ObservationIgnored private let api: any DaemonAPI
    @ObservationIgnored private var searchTask: Task<Void, Never>?
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var scrollTask: Task<Void, Never>?
    @ObservationIgnored private var scrolledSinceRead = false
    @ObservationIgnored private var generation = 0
    /// Debounce while typing.
    @ObservationIgnored var debounce: Duration = .milliseconds(220)

    init(threadId: String, api: any DaemonAPI) {
        self.threadId = threadId
        self.api = api
    }

    var isScrolledBack: Bool { position.map { !$0.live } ?? false }

    /// What the terminal marks in its grid while the find bar is open with a query (nil: no highlights).
    var gridQuery: GridQuery? {
        guard findOpen, !query.trimmingCharacters(in: .whitespaces).isEmpty, problem == nil else { return nil }
        return GridQuery(text: query, regex: regex, caseSensitive: caseSensitive)
    }

    /// Screen row (0 = top) where the current match starts, when it is on screen.
    var currentScreenRow: Int? {
        guard findOpen, let current, matches.indices.contains(current), let position else { return nil }
        let row = matches[current].line - position.topLine
        return (0..<max(position.paneHeight, 1)).contains(row) ? row : nil
    }

    /// "3 of 17", "No matches", "" (nothing typed).
    var countText: String {
        if query.isEmpty { return "" }
        if searching && matches.isEmpty { return "Searching…" }
        if matches.isEmpty { return problem == nil ? "No matches" : "" }
        let n = matches.count
        let total = truncated ? "\(n)+" : "\(n)"
        if let current { return "\(current + 1) of \(total)" }
        return "\(total) match\(n == 1 ? "" : "es")"
    }

    // MARK: Find

    /// Bumped by every ⌘F: the bar's field takes the keyboard again.
    private(set) var focusRequest = 0

    func open() {
        findOpen = true
        focusRequest += 1
        if !query.isEmpty { search(immediately: true) }
        startPolling()
    }

    func close() {
        findOpen = false
        searchTask?.cancel()
        if !isScrolledBack { stopPolling() }
    }

    /// Run the search for `query` (debounced unless `immediately`).
    func search(immediately: Bool = false) {
        searchTask?.cancel()
        generation += 1
        let gen = generation
        let text = query
        guard !text.trimmingCharacters(in: .whitespaces).isEmpty else {
            matches = []
            current = nil
            problem = nil
            searching = false
            return
        }
        let q = HistoryQuery(text: text, regex: regex, caseSensitive: caseSensitive)
        searching = true
        let delay = immediately ? Duration.zero : debounce
        searchTask = Task { [weak self] in
            if delay > .zero { try? await Task.sleep(for: delay) }
            guard let self, !Task.isCancelled else { return }
            do {
                let r = try await self.api.searchHistory(threadId: self.threadId, query: q)
                guard gen == self.generation else { return }
                self.apply(r)
            } catch {
                guard gen == self.generation else { return }
                self.matches = []
                self.current = nil
                self.searching = false
                self.problem = Self.problemText(error)
            }
        }
    }

    func apply(_ r: HistorySearchResponse) {
        matches = r.matches
        truncated = r.truncated
        totalLines = r.lines
        position = r.position
        problem = nil
        searching = false
        // Show the newest match (closest to what is on screen) right away, like a browser's find.
        current = nil
        if findOpen, !matches.isEmpty { jump(to: matches.count - 1) }
    }

    /// ⌘G: the next (newer) match; from nothing chosen, the newest.
    func next() {
        guard !matches.isEmpty else { return }
        let i = current.map { ($0 + 1) % matches.count } ?? matches.count - 1
        jump(to: i)
    }

    /// ⇧⌘G: the previous (older) match; from nothing chosen, the newest.
    func previous() {
        guard !matches.isEmpty else { return }
        let i = current.map { ($0 - 1 + matches.count) % matches.count } ?? matches.count - 1
        jump(to: i)
    }

    func jump(to index: Int) {
        guard matches.indices.contains(index) else { return }
        current = index
        let line = matches[index].line
        Task { [weak self] in
            guard let self else { return }
            do {
                self.position = try await self.api.scroll(threadId: self.threadId, to: .line(line))
                self.startPolling()
            } catch {
                self.problem = Self.problemText(error)
            }
        }
    }

    // MARK: Position

    func jumpToLive() async {
        do { position = try await api.scroll(threadId: threadId, to: .live) } catch {}
        current = nil
    }

    func refreshPosition() async {
        guard let p = try? await api.scrollPosition(threadId: threadId) else { return }
        if position.map({ !Self.same($0, p) }) ?? true { position = p }
    }

    /// Poll the scroll position while the find bar is open or the view is scrolled back (the wheel scrolls tmux too).
    func startPolling(interval: Duration = .milliseconds(700)) {
        guard pollTask == nil, isShown else { return }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.refreshPosition()
                if !self.findOpen && !self.isScrolledBack { break }
                try? await Task.sleep(for: interval)
            }
            // Cancelled: a later poll may already be in its place.
            if !Task.isCancelled { self?.pollTask = nil }
        }
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    /// Whether the thread's terminal can be seen: a position nobody sees is not polled (each read starts tmux twice).
    /// Seen again, it is read once: the iPhone may have scrolled it back meanwhile.
    @ObservationIgnored var isShown = true {
        didSet {
            guard isShown != oldValue else { return }
            if !isShown { stopPolling() } else { startPolling() }
        }
    }

    /// The tab is closed: nothing asks the daemon any more.
    func dispose() {
        isShown = false
        findOpen = false
        searchTask?.cancel()
        scrollTask?.cancel()
        scrolledSinceRead = false
    }

    /// The wheel moved the terminal: read the position soon (tmux enters copy mode on the first wheel-up). One read at a
    /// time, however many wheel events a swipe has: each asks tmux, which is busy scrolling.
    func noteScrolled() {
        scrolledSinceRead = true
        guard scrollTask == nil else { return }
        scrollTask = Task { [weak self] in
            while self?.scrolledSinceRead == true {
                try? await Task.sleep(for: .milliseconds(150))
                self?.scrolledSinceRead = false
                await self?.refreshPosition()
            }
            self?.scrollTask = nil
            if self?.isScrolledBack == true { self?.startPolling() }
        }
    }

    // MARK: Helpers

    static func same(_ a: ScrollPosition, _ b: ScrollPosition) -> Bool {
        a.live == b.live && a.offset == b.offset && a.historySize == b.historySize && a.paneHeight == b.paneHeight
            && a.topLine == b.topLine
    }

    static func problemText(_ error: any Error) -> String {
        if case DaemonClientError.http(let status, _, let message) = error {
            switch status {
            case 400: return message.map { ErrorText.humanize($0).sentence } ?? "That search pattern isn't valid."
            case 409: return "The terminal isn't open yet. Open the tab, then search."
            case 404: return "This \(Brand.name) background service can't search history yet. Update it in Settings."
            default: break
            }
        }
        return ErrorText.humanize(error).sentence
    }

    /// "1,234 lines back"
    static func linesBack(_ p: ScrollPosition) -> String {
        let f = NumberFormatter()
        f.numberStyle = .decimal
        let n = f.string(from: NSNumber(value: p.offset)) ?? String(p.offset)
        return p.offset == 1 ? "1 line back" : "\(n) lines back"
    }
}
