import Foundation

/// A refused or failed delete, as a sentence (ids and raw text under Details).
struct DeleteFailure: Error, Equatable, Sendable {
    var sentence: String
    var details: String?
}

/// Daemon and network failures as sentences a person can act on. Identifiers (`thr_…`, `prj_…`, session UUIDs, pids)
/// and status codes are moved out of the sentence into `details`, shown only behind a Details disclosure.
enum ErrorText {
    struct Human: Equatable, Sendable {
        var sentence: String
        var details: String?
    }

    static func humanize(_ error: any Error) -> Human {
        switch error {
        case let DaemonClientError.http(status, code, message):
            let raw = [message, code.map { "code \($0)" }, "HTTP \(status)"].compactMap { $0 }.joined(separator: " · ")
            if let message, !message.isEmpty {
                var h = humanize(message)
                h.details = raw
                return h
            }
            return Human(sentence: sentence(forStatus: status), details: raw)
        case let e as URLError:
            switch e.code {
            case .cannotConnectToHost, .networkConnectionLost, .notConnectedToInternet, .timedOut, .cannotFindHost:
                return Human(sentence: "\(Brand.name)'s background service isn't answering. It restarts by itself; try again in a moment.",
                             details: e.localizedDescription)
            default:
                return Human(sentence: e.localizedDescription, details: "URLError \(e.code.rawValue)")
            }
        case let f as DeleteFailure:
            return Human(sentence: f.sentence, details: f.details)
        default:
            return humanize(error.localizedDescription)
        }
    }

    /// No answer came to a request that may have reached the daemon: it may be done, or on its way. nil: it failed.
    static func unanswered(_ error: any Error, _ look: String) -> String? {
        HumanError.mayHaveArrived(error) ? "No answer yet, so it may still be under way. \(look)" : nil
    }

    /// A daemon message without its ids: "thread thr_01J… not found" → "This thread no longer exists."
    static func humanize(_ message: String) -> Human {
        let stripped = strippingIdentifiers(message)
        let lower = stripped.lowercased()
        if lower.contains("not found") && (lower.contains("thread") || lower.contains("project")) {
            return Human(sentence: lower.contains("project") ? "This project no longer exists." : "This thread no longer exists.",
                         details: message)
        }
        var s = stripped.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return Human(sentence: "Something went wrong.", details: message) }
        s = s.prefix(1).uppercased() + s.dropFirst()
        if let last = s.last, !".!?".contains(last) { s += "." }
        return Human(sentence: s, details: stripped == message ? nil : message)
    }

    static func sentence(forStatus status: Int) -> String {
        switch status {
        case 401: "\(Brand.name)'s background service didn't accept this app's key. Restart the service in Settings."
        case 403: "That isn't allowed from here."
        case 404: "It no longer exists."
        case 409: "Something changed in the meantime. Look again and retry."
        case 503: "\(Brand.name) is waiting for something on this Mac (for example folder access) before it can do this."
        case 500...: "\(Brand.name)'s background service hit an internal error. Try again; Show Logs in Settings has the details."
        default: "The request failed."
        }
    }

    private static let idPattern = try! NSRegularExpression(
        pattern: #"\s*\(?\b(?:(?:thr|prj|dev|pai|ses|lan|agt|prm|clm)_[A-Za-z0-9]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b\)?"#)

    /// Removes ids; "thread  not found" style double spaces collapse.
    static func strippingIdentifiers(_ s: String) -> String {
        let range = NSRange(s.startIndex..., in: s)
        let out = idPattern.stringByReplacingMatches(in: s, range: range, withTemplate: "")
        return out.replacingOccurrences(of: "  ", with: " ").replacingOccurrences(of: " :", with: ":")
            .replacingOccurrences(of: " .", with: ".").replacingOccurrences(of: " ,", with: ",")
    }
}
