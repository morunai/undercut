import Foundation

/// One section of the home list with every project shown.
struct HomeSection: Identifiable, Sendable {
    enum Kind: String, Sendable {
        case waiting, finished, working, recent, done
    }

    var kind: Kind
    /// Newest activity first.
    var threads: [CcxThread]

    var id: String { kind.rawValue }

    var title: String {
        switch kind {
        case .waiting: "Waiting for you"
        case .finished: "Finished"
        case .working: "Working"
        case .recent: "Recent"
        case .done: "Done"
        }
    }
}

/// The threads of all projects as one list, by what they need from you. With one project picked the list is that
/// project's groups instead (`ThreadSections`).
enum HomeFeed {
    static func kind(_ t: CcxThread) -> HomeSection.Kind {
        if ThreadSections.needsYou(t) { return .waiting }
        if t.status == .working { return .working }
        // Its turn ended and nobody read it yet; opening it moves it on to where it belongs. One that an error or a
        // usage limit ended is not finished: it waits to be sent on.
        if let unread = t.unread { return unread.failed == true ? .waiting : .finished }
        switch t.status {
        case .done: return .done
        default: return .recent
        }
    }

    /// Sections that have threads, in display order.
    static func sections(_ threads: [CcxThread], filter: ThreadFilter = .all) -> [HomeSection] {
        let byKind = Dictionary(grouping: threads.filter(filter.matches), by: kind)
        return [HomeSection.Kind.waiting, .finished, .working, .recent, .done].compactMap { kind in
            byKind[kind].map { HomeSection(kind: kind, threads: $0.sorted { ($0.updatedAt, $1.id) > ($1.updatedAt, $0.id) }) }
        }
    }

    /// Threads whose title, branch or project has every word of `query`, ignoring case and accents. `projects`: names by
    /// id; empty where the project is already picked.
    static func search(_ threads: [CcxThread], query: String, projects: [String: String] = [:]) -> [CcxThread] {
        let words = WorkKind.folded(query).split(whereSeparator: \.isWhitespace)
        guard !words.isEmpty else { return threads }
        return threads.filter { t in
            let text = WorkKind.folded([t.title, t.branch, projects[t.projectID]].compactMap { $0 }.joined(separator: "\n"))
            return words.allSatisfy { text.contains($0) }
        }
    }

    /// What waits and what works, per project.
    static func counts(_ threads: [CcxThread]) -> [String: ThreadSections.Counts] {
        threads.reduce(into: [:]) { out, t in
            out[t.projectID, default: .init()].all += 1
            switch kind(t) {
            case .waiting: out[t.projectID, default: .init()].input += 1
            case .working: out[t.projectID, default: .init()].working += 1
            case .finished, .recent, .done: break
            }
        }
    }
}
