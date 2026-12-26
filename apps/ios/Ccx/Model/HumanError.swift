import Foundation

/// An error as the app shows it: one plain sentence (what failed and what to do), with the daemon's raw answer, HTTP
/// status and ids kept for a "Details" disclosure (QA P1 #8: actions in front, ids in diagnostics).
struct AppError: Equatable, Identifiable, Sendable {
    var message: String
    var details: String?
    let id = UUID()

    init(message: String, details: String? = nil) {
        self.message = message
        self.details = details
    }

    static func == (a: AppError, b: AppError) -> Bool { a.message == b.message && a.details == b.details }

    /// "Couldn't rename the thread." + the human reason, details = the technical answer.
    init(_ action: String, _ error: any Error) {
        let human = HumanError.describe(error)
        message = "\(action). \(human.sentence)"
        details = human.details
    }

    func contains(_ text: String) -> Bool { message.contains(text) || (details?.contains(text) ?? false) }
}

enum HumanError {
    struct Description: Equatable {
        var sentence: String
        var details: String?
    }

    /// Plain sentence for any error the clients throw; never an id, a status code or a URL in the sentence.
    static func describe(_ error: any Error) -> Description {
        if let e = error as? DaemonClientError {
            let raw = e.localizedDescription
            let details = detailLine(e)
            switch e.status {
            case 401:
                return .init(sentence: "Your Mac no longer accepts this iPhone's key. Pair again.", details: details)
            case 404:
                return .init(sentence: "It no longer exists on your Mac.",
                             details: details)
            case 409, 400, 410:
                // The daemon's messages for these are sentences meant for people; only the ids go.
                return .init(sentence: sentence(stripIds(fromDaemonMessage(e) ?? raw)), details: details)
            case 429:
                return .init(sentence: "Too many attempts. Wait a few minutes, then try again.", details: details)
            case 501:
                return .init(sentence: "The \(Brand.name) on your Mac is too old for this. Update \(Brand.name) on the Mac.", details: details)
            case 503:
                // The daemon's 503 sentences say what to do (e.g. no free terminal left: close unused shells).
                if let m = fromDaemonMessage(e), !m.isEmpty { return .init(sentence: sentence(stripIds(m)), details: details) }
                return .init(sentence: "\(Brand.name) on your Mac can't do that right now. Try again in a moment.", details: details)
            case 500...599:
                return .init(sentence: "\(Brand.name) on your Mac hit an error. Try again; if it keeps failing, restart \(Brand.name) on the Mac.",
                             details: details)
            case 0:
                return .init(sentence: sentence(stripIds(raw)), details: details)
            default:
                return .init(sentence: "Your Mac refused this.", details: details)
            }
        }
        if let u = error as? URLError {
            let sentence: String = switch u.code {
            case .timedOut: "Your Mac didn't answer in time. Check that it's awake and Tailscale is connected."
            case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed:
                "This iPhone is offline. Reconnect to Wi-Fi or cellular and Tailscale, then try again."
            case .cannotFindHost, .dnsLookupFailed:
                "Can't find your Mac's address. Check that Tailscale is connected on this iPhone."
            case .cannotConnectToHost:
                "Your Mac didn't accept the connection. Check that \(Brand.name) is running on it."
            case .secureConnectionFailed, .serverCertificateUntrusted: "The secure connection to your Mac failed."
            default: "Can't reach your Mac. Check that it's awake and Tailscale is connected."
            }
            return .init(sentence: sentence, details: "\(u.localizedDescription) (URLError \(u.code.rawValue))")
        }
        if error is DecodingError {
            return .init(sentence: "Your Mac answered in a way this app doesn't understand. Update \(Brand.name) on both.",
                         details: String(describing: error))
        }
        return .init(sentence: sentence(stripIds(error.localizedDescription)), details: String(describing: error))
    }

    /// The answer was lost, not the request: what was asked for may have happened.
    static func mayHaveArrived(_ error: any Error) -> Bool {
        [.timedOut, .networkConnectionLost].contains((error as? URLError)?.code)
    }

    /// Removes ccx ids (`thr_01…`, `prj_…`, `ses_…`, `pcl_…`, `dev_…`, `pty-…`) and tidies what is left:
    /// "thread thr_01abc is working" → "this thread is working".
    static func stripIds(_ text: String) -> String {
        var out = text
        let patterns: [(String, String)] = [
            (#"\b(thread|project|session|device|pairing request)\s+(thr|prj|ses|dev|pcl|lane)_[A-Za-z0-9]+"#, "this $1"),
            (#"\b(thr|prj|ses|dev|pcl|lane|toolu|agt)_[A-Za-z0-9_]+"#, "it"),
            (#"\bpty-[0-9a-f]+"#, "the terminal"),
        ]
        for (pattern, template) in patterns {
            out = out.replacingOccurrences(of: pattern, with: template, options: .regularExpression)
        }
        return out.replacingOccurrences(of: "  ", with: " ").trimmingCharacters(in: .whitespaces)
    }

    /// Capitalised, ends with a full stop.
    static func sentence(_ text: String) -> String {
        var t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = t.first else { return "Something went wrong." }
        t = first.uppercased() + t.dropFirst()
        if !(t.hasSuffix(".") || t.hasSuffix("!") || t.hasSuffix("?")) { t += "." }
        return t
    }

    private static func fromDaemonMessage(_ e: DaemonClientError) -> String? {
        if case .http(_, _, let message?) = e, !message.isEmpty { return message }
        return nil
    }

    private static func detailLine(_ e: DaemonClientError) -> String {
        guard case .http(let status, let code, let message) = e else { return "" }
        var parts = [status == 0 ? "no HTTP answer" : "HTTP \(status)"]
        if let code { parts.append(code) }
        if let message, !message.isEmpty { parts.append(message) }
        return parts.joined(separator: " · ")
    }
}

/// What ended in a thread and how to get it back (QA Q6, `Thread.lastExit` / `resumable`).
struct ExitState: Equatable {
    enum Action: Equatable {
        /// `POST /v1/threads/:id/open`: restart the shell, resume the conversation, or start claude again.
        case reopen
        /// Type into the terminal tab's shell (`claude --resume <id>` / `claude`).
        case type(String)
    }

    var title: String
    var message: String
    var buttonTitle: String
    var symbol: String
    var action: Action

    /// Which exit it is: its time (older daemons don't report one: the thread's last change).
    static func time(_ t: CcxThread) -> Int { t.lastExit?.at ?? t.updatedAt }

    /// nil while nothing has ended (running, idle at a prompt, dormant).
    static func of(_ t: CcxThread) -> ExitState? {
        if let last = t.lastExit {
            switch last.what {
            // The tab went on to another program: a resume command typed now would go to that.
            case .claude where ShellState.program(t) != nil:
                return nil
            case .shell:
                return ExitState(title: "Shell exited\(last.code.map { " (code \($0))" } ?? "")",
                                 message: "Whatever ran in this tab stopped with it. Restarting opens a new shell in the same folder.",
                                 buttonTitle: "Restart Shell", symbol: "arrow.clockwise", action: .reopen)
            case .claude where t.resumable == true:
                let terminal = t.kind == .terminal
                let resume = t.activeSessionID.flatMap { CodingAgent.resumeCommand(t.agent, session: $0) } ?? "claude --continue"
                return ExitState(title: "\(t.agentName) ended",
                                 message: terminal
                                    ? "You're back at the shell. The conversation is saved; resuming picks it up where it stopped."
                                    : "The conversation is saved. Resuming picks it up where it stopped.",
                                 buttonTitle: "Resume Conversation", symbol: "play.fill",
                                 action: terminal ? .type(resume) : .reopen)
            case .claude:
                var why = "\(t.agentName) stopped before the conversation started"
                if let reason = last.reason, !reason.isEmpty, !reason.contains("_") { why += ": \(reason)" }
                else if let code = last.code, code != 0 { why += " (code \(code))" }
                return ExitState(title: "\(t.agentName) didn't start",
                                 message: HumanError.sentence(why) + " Nothing was lost; try again.",
                                 buttonTitle: "Retry \(t.agentName)", symbol: "arrow.clockwise",
                                 action: t.kind == .terminal ? .type("claude") : .reopen)
            }
        }
        guard t.status == .exited else { return nil }
        // Older daemons: no lastExit.
        if t.kind == .terminal {
            return ExitState(title: "Shell exited\(t.exitCode.map { " (code \($0))" } ?? "")",
                             message: "Restarting opens a new shell in the same folder.",
                             buttonTitle: "Restart Shell", symbol: "arrow.clockwise", action: .reopen)
        }
        return ExitState(title: "\(t.agentName) exited\(t.exitCode.map { " (code \($0))" } ?? "")",
                         message: "Sending a message starts it again, or resume now.",
                         buttonTitle: "Resume", symbol: "play.fill", action: .reopen)
    }
}

/// Whether a terminal tab sits at its shell prompt: the daemon titles it "zsh — folder" there, and after the
/// foreground job otherwise ("npm run dev"). A user's own title can't tell, so it counts as at the prompt.
enum ShellState {
    static func atPrompt(_ t: CcxThread) -> Bool {
        guard t.kind == .terminal, t.status != .exited else { return false }
        return t.titleSource != .job || t.title.contains(" — ")
    }

    /// The program a terminal tab runs instead of claude ("npm run dev"), or nil: at the prompt, or not known.
    static func program(_ t: CcxThread) -> String? {
        guard t.kind == .terminal, t.status != .exited, t.claudeRunning != true, !atPrompt(t) else { return nil }
        return t.title
    }
}
