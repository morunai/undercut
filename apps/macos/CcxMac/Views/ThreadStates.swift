import SwiftUI

/// What ended in a tab and what can be recovered (Q6), from `lastExit` / `resumable` (older daemons: `status`).
enum TabExitState: Equatable {
    /// A terminal tab's shell ended: Restart Shell.
    case shellExited(code: Int?)
    /// Claude ended and its conversation has messages: Resume Conversation.
    case claudeEnded(sessionId: String?, reason: String?)
    /// Claude stopped before a conversation started (or failed to start): Retry.
    case claudeFailed(reason: String?)

    static func of(_ t: CcxThread) -> TabExitState? {
        if let e = t.lastExit {
            switch e.what {
            case .shell:
                return .shellExited(code: e.code)
            case .claude:
                // In a terminal tab claude quitting normally leaves the shell: only worth a banner when resumable.
                if t.resumable == true {
                    return .claudeEnded(sessionId: t.activeSessionID, reason: e.reason)
                }
                return .claudeFailed(reason: reason(e))
            }
        }
        // Older daemons: only the thread status.
        guard t.status == .exited else { return nil }
        if t.kind == .terminal { return .shellExited(code: t.exitCode) }
        if t.resumable == false || t.activeSessionID == nil { return .claudeFailed(reason: t.exitCode.map { "exit code \($0)" }) }
        return .claudeEnded(sessionId: t.activeSessionID, reason: nil)
    }

    static func reason(_ e: LastExit) -> String? {
        if let r = e.reason, !r.isEmpty {
            switch r {
            case "prompt_input_exit", "logout", "clear": return nil
            default: return r.replacingOccurrences(of: "_", with: " ")
            }
        }
        return e.code.flatMap { $0 == 0 ? nil : "exit code \($0)" }
    }
}

/// The banner for an ended tab, with the one action that actually recovers it.
struct ExitBanner: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    /// Dismissed for this exit (`lastExit.at`): a terminal tab whose claude ended normally is still a working shell.
    @State private var dismissedAt: Int?

    var body: some View {
        if let state = TabExitState.of(thread), dismissedAt == nil || dismissedAt != thread.lastExit?.at {
            switch state {
            case .shellExited(let code):
                Banner(symbol: "terminal", tint: .ccxStatusIdleDot,
                       title: "Shell exited\(code.map { $0 == 0 ? "" : " (code \($0))" } ?? "")",
                       detail: "Whatever ran in it stopped. Restart opens a fresh shell in \(thread.workingDirectory.map { ($0 as NSString).lastPathComponent } ?? "the same folder").") {
                    Button("Restart Shell") { model.restartShell(thread.id) }.buttonStyle(PrimaryButtonStyle())
                        .accessibilityIdentifier("exit.restartShell")
                }
                .accessibilityIdentifier("banner.exit")
            case .claudeEnded(let sid, _):
                Banner(symbol: "sparkle", tint: .ccxStatusIdleDot,
                       title: "Claude ended",
                       detail: "The conversation is saved. Resume picks it up where it stopped.") {
                    if thread.kind == .terminal {
                        Button("Not Now") { dismissedAt = thread.lastExit?.at }.buttonStyle(SecondaryButtonStyle())
                    }
                    Button("Resume Conversation") { model.startClaude(thread.id, resume: sid) }.buttonStyle(PrimaryButtonStyle())
                        .accessibilityIdentifier("exit.resume")
                }
                .accessibilityIdentifier("banner.exit")
            case .claudeFailed(let reason):
                Banner(symbol: "exclamationmark.triangle", tint: .ccxStatusFailedDot,
                       title: thread.lastExit?.what == .claude && thread.resumable == false && reason == nil
                           ? "Claude stopped before the conversation started"
                           : "Claude failed to start",
                       detail: reason.map { "Reason: \($0). Retry starts a new conversation." } ?? "Retry starts a new conversation in this tab.") {
                    if thread.kind == .terminal {
                        Button("Not Now") { dismissedAt = thread.lastExit?.at }.buttonStyle(SecondaryButtonStyle())
                    }
                    Button("Retry") { model.startClaude(thread.id) }.buttonStyle(PrimaryButtonStyle())
                        .accessibilityIdentifier("exit.retry")
                }
                .accessibilityIdentifier("banner.exit")
            }
        }
    }
}

/// After tmux was lost or the Mac restarted (Q7): what stopped, said plainly, and Resume for conversations that
/// wait for their tab to open.
struct RecoveryBanner: View {
    @Environment(AppModel.self) private var model
    var recovery: RecoveryInfo

    var body: some View {
        // Verified against the thread as it is now (QA P1): a resume that ended at once is "Ready to resume".
        let split = recovery.resumeSplit { model.store.thread($0) }
        let waiting = split.ready
        let resumed = split.running
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "arrow.clockwise.circle").font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Color.ccxStatusNeedsInputDot)
                VStack(alignment: .leading, spacing: 3) {
                    Text(recovery.reason == .tmuxLost
                         ? "\(Brand.name)'s terminal server stopped and was restarted"
                         : "\(Brand.name) restored your tabs after a restart")
                        .font(.system(size: 12.5, weight: .semibold))
                    Text(Self.summary(recovery))
                        .font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary)
                        .lineLimit(3)
                    if !resumed.isEmpty {
                        Text("Already running again: \(resumed.map(\.title).joined(separator: ", ")).")
                            .font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary)
                    }
                }
                Spacer(minLength: 8)
                Button("Dismiss") { model.dismissRecovery() }.buttonStyle(SecondaryButtonStyle())
            }
            if !waiting.isEmpty {
                HStack(spacing: 6) {
                    Text("Ready to resume:").font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary).fixedSize()
                    // Scrolls instead of widening the window when many conversations wait.
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(waiting, id: \.threadID) { r in
                                Button(r.title) { resume(r) }
                                    .buttonStyle(SecondaryButtonStyle())
                                    .lineLimit(1)
                                    .help("Open the tab and resume the conversation there")
                                    .accessibilityIdentifier("recovery.resume.\(r.threadID)")
                            }
                        }
                    }
                }
                .padding(.leading, 24)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 9)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.ccxStatusNeedsInputDot.opacity(0.10)))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color.ccxStatusNeedsInputDot.opacity(0.28)))
        .accessibilityIdentifier("banner.recovery")
    }

    /// Open the tab; a claude thread resumes when its window opens, a terminal tab gets `claude --resume` typed at
    /// its prompt (only when its shell is idle: the same path as Resume Conversation on the exit banner).
    private func resume(_ r: RecoveryResumable) {
        guard let t = model.store.thread(r.threadID) else { return }
        if t.kind == .terminal, t.claudeRunning != true {
            model.startClaude(t.id, resume: r.sessionID)
        } else if t.lastExit != nil || t.status == .exited {
            model.reopenClaude(t.id)
            model.open(.thread(t.id))
        } else {
            model.open(.thread(t.id))
        }
    }

    /// "These stopped: fix cart (Claude, mid-reply), npm run dev (shell and what ran in it)."
    static func summary(_ r: RecoveryInfo) -> String {
        guard !r.stopped.isEmpty else { return "Your conversations and tabs are all here." }
        let items = r.stopped.prefix(4).map { s -> String in
            let what: String
            if s.processes.contains(.claude) {
                what = s.wasWorking == true ? "Claude, mid-reply" : "Claude"
            } else {
                what = "the shell and what ran in it"
            }
            return "\(s.title) (\(what))"
        }
        let more = r.stopped.count > 4 ? " and \(r.stopped.count - 4) more" : ""
        return "These stopped: \(items.joined(separator: ", "))\(more). Conversations are kept; programs that were running in shells need to be started again."
    }
}

/// A project just added with nothing in it: how to start.
struct ProjectLanding: View {
    @Environment(AppModel.self) private var model
    var project: Project

    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: project.isWorkspace ? "square.stack.3d.up" : "folder")
                .font(.system(size: 24, weight: .light)).foregroundStyle(Chrome.textTertiary)
                .frame(width: 56, height: 56)
                .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Color.white.opacity(0.05)))
            Text("\(project.name) is ready").font(.system(size: 17, weight: .semibold))
            Text(Format.shortPath(project.repoPath)).font(.system(size: 12, design: .monospaced)).foregroundStyle(Chrome.textTertiary)
            HStack(spacing: 10) {
                LandingChoice(symbol: "sparkle", title: "Start Claude", subtitle: "Claude Code in this folder", primary: true) {
                    model.newThread(.claude, projectId: project.id)
                }
                .accessibilityIdentifier("landing.claude")
                LandingChoice(symbol: "terminal", title: "Open Terminal", subtitle: "A shell; type claude any time") {
                    model.newThread(.terminal, projectId: project.id)
                }
                if !project.isWorkspace {
                    LandingChoice(symbol: "arrow.triangle.branch", title: "New Worktree", subtitle: "Claude on its own branch") {
                        model.newThread(.worktree, projectId: project.id)
                    }
                }
            }
            .padding(.top, 6)
            if project.isWorkspace {
                Text("A workspace holds several repositories. Claude's skills create a worktree (a lane) per repository as it needs one; they appear under the thread.")
                    .font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary).multilineTextAlignment(.center).frame(maxWidth: 440)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// A worktree no thread works in (Claude's own, a tool's, made by hand): where it is, its branch and changes, and
/// what to open there. Opening one makes a thread that works in it; the folder is never removed with that thread.
struct WorktreeLanding: View {
    @Environment(AppModel.self) private var model
    var worktree: ProjectWorktree

    var body: some View {
        let name = (worktree.path as NSString).lastPathComponent
        VStack(spacing: 14) {
            Image(systemName: "arrow.triangle.branch")
                .font(.system(size: 22, weight: .light)).foregroundStyle(Chrome.textTertiary)
                .frame(width: 56, height: 56)
                .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Color.white.opacity(0.05)))
            Text(name).font(.system(size: 17, weight: .semibold))
            VStack(spacing: 4) {
                if let branch = worktree.branch {
                    Text(branch).font(.system(size: 12.5, design: .monospaced)).foregroundStyle(Chrome.textSecondary)
                }
                Text(Format.shortPath(worktree.path)).font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(Chrome.textTertiary).textSelection(.enabled)
            }
            if worktree.dirty == true {
                Label("Uncommitted changes", systemImage: "circle.fill")
                    .font(.system(size: 11.5)).foregroundStyle(Color.ccxStatusNeedsInputDot)
                    .labelStyle(DotLabelStyle())
            }
            HStack(spacing: 10) {
                LandingChoice(symbol: "sparkle", title: "Start Claude", subtitle: "Claude Code in this worktree", primary: true) {
                    model.openInWorktree(worktree.path, projectId: worktree.projectID, kind: .claude)
                }
                .accessibilityIdentifier("worktree.claude")
                LandingChoice(symbol: "terminal", title: "Open Terminal", subtitle: "A shell in this folder") {
                    model.openInWorktree(worktree.path, projectId: worktree.projectID, kind: .terminal)
                }
                if model.canRevealInFinder {
                    LandingChoice(symbol: "folder", title: "Reveal in Finder", subtitle: "Open the folder") {
                        model.revealInFinder(worktree.path)
                    }
                }
            }
            .padding(.top, 6)
            Text(worktree.ownedByCcx
                 ? "Made by \(Brand.name)."
                 : "Made outside \(Brand.name) (by Claude, a tool or by hand). A thread opened here never removes it.")
                .font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary).multilineTextAlignment(.center)
                .frame(maxWidth: 440)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// "● Uncommitted changes" with a small dot.
private struct DotLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 5) {
            configuration.icon.font(.system(size: 6))
            configuration.title
        }
    }
}

private struct LandingChoice: View {
    var symbol: String
    var title: String
    var subtitle: String
    var primary = false
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 8) {
                Image(systemName: symbol).font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(primary ? Chrome.working : Chrome.textSecondary)
                Text(title).font(.system(size: 13, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
                Text(subtitle).font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary)
            }
            .frame(width: 160, alignment: .leading)
            .padding(14)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(Color.white.opacity(hover ? 0.08 : 0.04)))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(primary ? Chrome.working.opacity(0.5) : Color.white.opacity(0.08)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
    }
}

/// Claude can't start on this Mac (tmux missing, claude signed out…): said once above the tabs, with the fix.
/// A sign-in the daemon could not verify ("unknown") is only a small, dismissible note, gone once a Claude turn ran.
struct ReadinessBanner: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let daemon = model.daemon
        if model.showsSignInUnverified {
            SignInUnverifiedNote()
                .padding(.horizontal, 10).padding(.bottom, 4)
        } else if !daemon.readyForClaude, let first = daemon.blockingTools.first {
            // One slim row, and the detail only when it says more than the title (QA 2026-12-15 P2: two lines saying
            // "isn't signed in" twice took a terminal row and a half).
            Banner(symbol: "exclamationmark.circle", tint: .ccxStatusNeedsInputDot,
                   title: first.name == .claude && first.ok ? "Claude Code isn't signed in" : "\(first.displayName) is needed to start Claude",
                   detail: first.problem.map { ErrorText.humanize($0).sentence }, compact: true) {
                PrerequisiteActions(tool: first, compact: true)
            }
            .padding(.horizontal, 8).padding(.bottom, 4)
            .accessibilityIdentifier("banner.readiness")
        }
    }
}

/// "Sign-in unverified": one short line on the right, not a banner over every terminal.
struct SignInUnverifiedNote: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 6) {
            Spacer(minLength: 0)
            HStack(spacing: 7) {
                Image(systemName: "questionmark.circle").font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(Chrome.textTertiary)
                Text("Sign-in unverified").font(.system(size: 11, weight: .medium)).foregroundStyle(Chrome.textSecondary)
                    .help("\(Brand.name) couldn't read Claude Code's settings to confirm a sign-in or API key. If Claude answers in a terminal, everything is fine; this note goes away after the first reply.")
                Button(model.daemon.rechecking ? "Checking…" : "Recheck") { Task { await model.daemon.recheckPrerequisites() } }
                    .buttonStyle(.link).font(.system(size: 11)).disabled(model.daemon.rechecking)
                Button { model.dismissSignInUnverified() } label: {
                    Image(systemName: "xmark").font(.system(size: 8.5, weight: .bold)).foregroundStyle(Chrome.textTertiary)
                        .frame(width: 14, height: 14).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Dismiss")
                .accessibilityLabel("Dismiss sign-in note")
            }
            .padding(.leading, 9).padding(.trailing, 5).padding(.vertical, 3)
            .background(Capsule().fill(Color.white.opacity(0.05)))
            .overlay(Capsule().strokeBorder(Color.white.opacity(0.08)))
        }
        .accessibilityIdentifier("note.signInUnverified")
    }
}

/// The action that fixes one prerequisite: install with Homebrew, sign in, open the download page; then Recheck.
struct PrerequisiteActions: View {
    @Environment(AppModel.self) private var model
    var tool: Prerequisite
    var compact = false

    var body: some View {
        let daemon = model.daemon
        HStack(spacing: 8) {
            if let remote = model.remote, !(tool.name == .claude && (tool.ok || tool.path != nil) && canSignInHere) {
                // Installing happens on that Mac; this one can only check again.
                Text("Install it on \(remote.name)").font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
            } else {
                tools(daemon)
            }
            Button(daemon.rechecking ? "Checking…" : "Recheck") { Task { await daemon.recheckPrerequisites() } }
                .buttonStyle(SecondaryButtonStyle())
                .disabled(daemon.rechecking)
        }
    }

    /// Signing in runs claude in a thread of the app (on whichever Mac the window is on).
    private var canSignInHere: Bool {
        model.store.isConnected && model.currentProjectId != nil && model.daemon.blockingTools.allSatisfy { $0.name != .tmux }
    }

    @ViewBuilder private func tools(_ daemon: DaemonManager) -> some View {
            switch tool.name {
            case .tmux:
                if DaemonManager.brewPath() != nil {
                    Button(daemon.installingTool == "tmux" ? "Installing…" : tool.ok ? "Update tmux" : "Install tmux") {
                        Task { await daemon.installWithHomebrew(tool.ok ? "tmux" : "tmux") }
                    }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(daemon.installingTool != nil)
                } else {
                    Button("How to Install") { NSWorkspace.shared.open(URL(string: "https://brew.sh")!) }
                        .buttonStyle(PrimaryButtonStyle())
                }
            case .claude:
                if tool.ok || tool.path != nil {
                    Button("Sign In…") { signIn() }.buttonStyle(PrimaryButtonStyle())
                } else {
                    Button("Get Claude Code") { NSWorkspace.shared.open(URL(string: "https://claude.com/product/claude-code")!) }
                        .buttonStyle(PrimaryButtonStyle())
                }
            case .git:
                Button("Install Developer Tools") { daemon.installCommandLineTools() }.buttonStyle(PrimaryButtonStyle())
            }
    }

    private func signIn() {
        if canSignInHere {
            if model.daemon.showsOnboarding { model.daemon.finishOnboarding() }
            model.openClaudeTerminal()
        } else {
            model.daemon.signInInTerminalApp()
        }
    }
}
