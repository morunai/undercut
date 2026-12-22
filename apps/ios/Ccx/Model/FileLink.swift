import Foundation

/// A link in Claude's text that names a file on the Mac, not a page: "[Cart.swift](Sources/Cart.swift#L12)".
struct FileLink: Identifiable, Equatable, Sendable {
    let path: String
    var id: String { path }
    var name: String { (path as NSString).lastPathComponent }

    /// Nil for a link the system opens.
    init?(_ url: URL) {
        if ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") { return nil }
        var text = url.absoluteString
        if text.hasPrefix("file://") { text.removeFirst("file://".count) }
        if let mark = text.firstIndex(of: "#") { text = String(text[..<mark]) }
        text = text.removingPercentEncoding ?? text
        // A line, or a line and a column.
        path = text.replacing(/:\d+(:\d+)?$/, with: "")
        if path.isEmpty { return nil }
    }
}
