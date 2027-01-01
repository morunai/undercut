import SwiftUI

/// The selected tab: a slim header (title, working line, branch, statusline), banners that need a human, and the
/// terminal in a rounded well.
struct TabContent: View {
    @Environment(AppModel.self) private var model
    var tab: TabID

    var body: some View {
        switch tab {
        case .thread(let id):
            if let t = model.store.thread(id) {
                ThreadPane(thread: t)
            } else {
                Gone(text: "This thread no longer exists.")
            }
        case .lane(let id):
            if let lane = model.store.state.lanes.first(where: { $0.id == id }) {
                VStack(spacing: 0) {
                    PaneHeader {
                        Image(systemName: "arrow.triangle.branch").foregroundStyle(Chrome.textTertiary)
                        Text("Lane shell").font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
                        Chip(text: "\(lane.repoName) · \(lane.branch)", symbol: nil)
                        Text(Format.shortPath(lane.worktreePath)).font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary)
                            .lineLimit(1).truncationMode(.middle)
                    } trailing: { EmptyView() }
                    TerminalWell(target: .lane(id))
                }
            } else {
                Gone(text: "This lane no longer exists (its worktree was removed).")
            }
        case .file(let path):
            MarkdownFileView(url: URL(fileURLWithPath: path))
                .id(path)
        }
    }
}

private struct Gone: View {
    var text: String
    var body: some View {
        Text(text).font(.system(size: 13)).foregroundStyle(Chrome.textTertiary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

extension CcxThread {
    /// A thread of Claude's, or a terminal while a claude typed into it runs.
    var canShowChat: Bool {
        guard kind != .terminal || claudeRunning == true, case .terminal = ThreadPaneContent.of(self) else { return false }
        return true
    }

    /// Claude waits for something no banner says yet (`ThreadBanners`): a permission notification can arrive before the
    /// dialog's details.
    func waitsInTerminal(hasPermission: Bool) -> Bool {
        status == .needsInput && !hasPermission && awaitingTrust != true && terminalQuestion(hasPermission: false) == nil
            && TabExitState.of(self) == nil
    }
}

struct ThreadPane: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread

    var body: some View {
        VStack(spacing: 0) {
            ThreadHeader(thread: thread)
            if !model.showsChat(thread) {
                ThreadBanners(thread: thread)
            }

            switch ThreadPaneContent.of(thread) {
            case .unmanaged:
                // Its own state per thread: a refusal must not carry over to another session.
                UnmanagedNotice(thread: thread).id(thread.id)
            case .openElsewhere(let elsewhere):
                OpenElsewhereNotice(thread: thread, elsewhere: elsewhere)
            case .terminal:
                ThreadTerminalArea(thread: thread)
            }
        }
    }
}

/// What needs an answer in this thread: above its terminal, or above its chat's composer.
struct ThreadBanners: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread

    var body: some View {
        let store = model.store
        return VStack(spacing: 6) {
            // Only while the terminal is attached; otherwise OpenElsewhereNotice says it in the pane itself.
            if let elsewhere = store.openElsewhere(thread.id), case .terminal = ThreadPaneContent.of(thread) {
                Banner(symbol: "rectangle.on.rectangle", tint: .ccxStatusNeedsInputDot,
                       title: elsewhere.duplicate
                           ? "This session is open in two places — \(Brand.name) and \(elsewhere.place)"
                           : "This session is open in \(elsewhere.place)",
                       detail: elsewhere.duplicate
                           ? "Both write to the same conversation. Take it over so only this tab keeps going."
                           : "Take it over to keep working here. The claude in the other terminal will be closed.") {
                    if model.supports(.takeover, thread) {
                        Button("Take Over…") { model.sheet = .takeover(thread.id) }
                            .buttonStyle(PrimaryButtonStyle())
                    }
                }
            }
            if asksTrust {
                TrustBanner(thread: thread).id(thread.id)
            } else if let p = store.state.pendingPermission(forThread: thread.id) {
                PermissionBanner(request: p).id(p.id)
            } else if let q = asksBehindTheChat {
                // No card can answer it (Esc, an expired request): say what it asks and go to the terminal.
                Banner(symbol: "terminal", tint: .ccxStatusNeedsInputDot, title: "\(thread.agentName) is asking in the terminal",
                       detail: thread.isHandingOver ? q.beforeHandoff(to: thread.agentName) : q.text) {
                    if let handoff = thread.unfinishedHandoff {
                        Button("Back to \(CodingAgent.name(handoff.from))") { model.undoHandoff(thread) }.buttonStyle(SecondaryButtonStyle())
                            .accessibilityIdentifier("handoff.undo")
                    }
                    Button("Show Terminal") { model.showTerminal(thread.id) }.buttonStyle(PrimaryButtonStyle())
                }
                .accessibilityIdentifier("banner.pendingInput")
            }
            // A failed handoff says why nothing runs, and what to do about it.
            if let failed = model.failedHandoffToShow(thread) {
                HandoffFailedBanner(thread: thread, handoff: failed)
            } else {
                ExitBanner(thread: thread)
            }
        }
        .padding(.horizontal, 10)
        .padding(.top, hasBanner ? 8 : 0)
    }

    private var hasBanner: Bool {
        (model.store.openElsewhere(thread.id) != nil && { if case .terminal = ThreadPaneContent.of(thread) { true } else { false } }())
            || asksTrust || model.failedHandoffToShow(thread) != nil
            || model.store.state.pendingPermission(forThread: thread.id) != nil || model.exitToShow(thread) != nil
            || asksBehindTheChat != nil
    }

    private var asksTrust: Bool { thread.awaitingTrust == true && TabExitState.of(thread) == nil && model.supports(.trustButton, thread) }

    /// A question only the terminal can answer, while the chat covers it. In the terminal itself it is on screen.
    private var asksBehindTheChat: PendingInput? {
        model.showsChat(thread) ? thread.terminalQuestion(hasPermission: false) : nil
    }
}

/// Claude's folder question. It stays until Claude goes on: after a click its buttons wait with it.
private struct TrustBanner: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    @State private var answer: Bool?

    var body: some View {
        Banner(symbol: "lock.shield", tint: .ccxStatusNeedsInputDot, title: "Trust this folder?",
               detail: thread.workingDirectory.map(Format.shortPath)) {
            Button { reply(false) } label: { BusyLabel("Don't Trust", busy: answer == false) }
                .buttonStyle(SecondaryButtonStyle())
                .help("Claude quits; nothing in the folder is read or run")
            Button { reply(true) } label: { BusyLabel("Trust Folder", busy: answer == true) }
                .buttonStyle(PrimaryButtonStyle())
                .help("Claude can read, edit and run files here")
        }
        .disabled(answer != nil)
        .accessibilityIdentifier("banner.trust")
    }

    private func reply(_ trust: Bool) {
        answer = trust
        Task {
            if trust {
                guard await model.store.trust(thread.id) else { return answer = nil }
            } else {
                model.declineTrust(thread.id)
            }
            // Still asking after a while: it did not get through.
            try? await Task.sleep(for: .seconds(10))
            answer = nil
        }
    }
}

/// How the thread's permission mode reads in its header.
struct PermissionModeLabel: Equatable {
    var title: String
    var help: String
    var warns = false

    /// nil: Claude asks as usual, nothing to say.
    static func of(_ mode: String?, agent: String = CodingAgent.name(nil)) -> PermissionModeLabel? {
        switch mode {
        case nil, "", "default": nil
        case "acceptEdits": .init(title: "Accept edits", help: "\(agent) edits files without asking. It still asks before other commands.")
        case "plan": .init(title: "Plan", help: "\(agent) reads and plans, and changes nothing until you approve the plan.")
        case "auto": .init(title: "Auto", help: "\(agent) decides itself which steps are safe to run without asking.")
        case "dontAsk": .init(title: "Don't ask", help: "\(agent) runs only what is already allowed and skips the rest without asking.")
        case "bypassPermissions": .init(title: "Bypass permissions", help: "\(agent) runs everything without asking.", warns: true)
        case let other?: .init(title: other, help: "Permission mode")
        }
    }
}

/// Header row: status + title + working line on the left, branch / meters / actions on the right.
/// The right pane of a split: its header ends with Close, apart from the header's own buttons (QA P2: an overlaid ✕
/// sat on top of More).
struct SplitPaneKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var isSplitPane: Bool {
        get { self[SplitPaneKey.self] }
        set { self[SplitPaneKey.self] = newValue }
    }
}

struct PaneHeader<Leading: View, Trailing: View>: View {
    @ViewBuilder var leading: Leading
    @ViewBuilder var trailing: Trailing
    @Environment(\.isSplitPane) private var isSplitPane
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 8) {
            leading
            Spacer(minLength: 8)
            trailing
            if isSplitPane {
                Rectangle().fill(Chrome.hairline).frame(width: 1, height: 16).padding(.horizontal, 2)
                BarButton(symbol: "xmark", help: "Close Split (⌘D)") { model.toggleSplit() }
                    .accessibilityIdentifier("split.close")
            }
        }
        .padding(.horizontal, 12)
        .frame(height: 30)
    }
}

private struct ThreadHeader: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    /// Too little room for everything (a split pane): the account's limits, Fork and Find leave the row.
    @State private var narrow = false

    var body: some View {
        let store = model.store
        PaneHeader {
            StatusDot(status: thread.status, size: 7, live: store.isConnected)
            if let agent = thread.otherAgent {
                HStack(spacing: 5) {
                    AgentMark(agent: agent, size: 9, color: Chrome.textSecondary)
                    Text(CodingAgent.name(agent)).font(.system(size: 12, weight: .medium)).foregroundStyle(Chrome.textPrimary).fixedSize()
                }
                .accessibilityElement(children: .combine)
            }
            // One line only: the live working line when Claude is busy, else the status.
            HeaderStatus(thread: thread, working: false)
            // The thread it was forked from (kept when the fork is moved in the tree).
            if let parent = (thread.forkedFromThreadID ?? (thread.kind == .fork ? thread.parentThreadID : nil)).flatMap({ store.thread($0) }) {
                Button { model.open(.thread(parent.id)) } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "arrow.turn.down.right").font(.system(size: 9, weight: .semibold))
                        // The end of a fork's title is what tells it apart ("… (fork)", "… 2"): cut the middle.
                        Text("from \(parent.title)").lineLimit(1).truncationMode(.middle)
                        if let n = thread.forkPointMessageIndex { Text("· msg #\(n)") }
                    }
                    .font(.system(size: 11.5))
                    .foregroundStyle(Color.ccxTextLink)
                }
                .buttonStyle(.plain)
            }
            HeaderStatus(thread: thread, working: true)
        } trailing: {
            if let mode = PermissionModeLabel.of(thread.permissionMode, agent: thread.agentName) {
                Chip(text: mode.title, symbol: "shield.lefthalf.filled", tint: mode.warns ? .ccxStatusNeedsInputFg : Chrome.textSecondary)
                    .fixedSize()
                    .help(mode.help)
            }
            if let branch = thread.branch, !branch.isEmpty {
                Menu {
                    Button("Copy Branch Name") { copy(branch) }
                    Button("Reveal Folder in Finder") { model.revealInFinder(thread.workingDirectory) }.disabled(!model.canRevealInFinder)
                    if WorktreeFolder.mismatched(thread) {
                        Divider()
                        Button("Rename Folder to Match Branch…") { model.sheet = .moveWorktree(thread.id) }
                    }
                } label: {
                    Chip(text: branch, symbol: "arrow.triangle.branch",
                         tint: WorktreeFolder.mismatched(thread) ? Color.ccxStatusNeedsInputFg : Chrome.textSecondary,
                         maxWidth: narrow ? 110 : 180)
                }
                // Not borderlessButton: that keeps only the label's icon and text, in its own size and colour.
                .menuStyle(.button)
                .buttonStyle(.plain)
                .menuIndicator(.hidden)
                .fixedSize()
                .help(branch + "\n" + (WorktreeFolder.mismatched(thread)
                      ? "The folder “\(((thread.worktreePath ?? "") as NSString).lastPathComponent)” doesn't match the branch name"
                      : thread.workingDirectory ?? ""))
            } else if let cwd = thread.workingDirectory {
                Chip(text: (cwd as NSString).lastPathComponent, symbol: "folder").help(cwd)
            }
            PullRequestBadge(pullRequests: store.state.pullRequests(thread.id))
            // A Claude thread always has its meters, `ctx –` until it reports, so the header does not jump.
            if !store.isPlainShell(thread) || store.statusline(thread.id) != nil || store.state.accountLimits(now: .now) != (nil, nil) {
                ThreadMeters(thread: thread, showsLimits: !narrow)
            }
            if model.store.isPlainShell(thread), TabExitState.of(thread) == nil, !model.offersClaude(in: thread) {
                Button { model.startClaude(thread.id) } label: {
                    Label(narrow ? "Claude" : "Start Claude", systemImage: "sparkle").font(.system(size: 11.5, weight: .semibold)).fixedSize()
                }
                .buttonStyle(PrimaryButtonStyle())
                .controlSize(.small)
                .help("Run claude in this shell")
                .accessibilityLabel("Start Claude")
            }
            if !thread.isUnmanaged && thread.canFork != false && !narrow && model.supports(.fork, thread) {
                BarButton(symbol: "arrow.turn.down.right", help: "Fork into a new tab") { model.fork(thread.id) }
            }
            if !thread.isUnmanaged {
                let count = store.terminals(forThread: thread.id).count
                BarButton(symbol: "rectangle.bottomthird.inset.filled",
                          help: count == 0 ? "Open a Terminal (⌃`)" : "Terminals: \(count) (⌃`)",
                          active: model.isDrawerOpen(thread.id) && count > 0) {
                    if model.isDrawerOpen(thread.id) && count > 0 { model.hideDrawer(thread.id) } else { model.openDrawer(thread.id) }
                }
                .overlay(alignment: .topTrailing) {
                    if count > 0 && !model.isDrawerOpen(thread.id) {
                        Text("\(count)").font(.system(size: 8.5, weight: .bold)).foregroundStyle(.white)
                            .padding(.horizontal, 3).background(Capsule().fill(SB.working)).offset(x: 2, y: -1)
                    }
                }
                .accessibilityIdentifier("drawer-button")
            }
            if model.canOpenInEditor, thread.workingDirectory != nil {
                BarButton(symbol: "chevron.left.forwardslash.chevron.right", help: "Open in \(CodeEditor.name)") { model.openInEditor(thread) }
                    .accessibilityIdentifier("thread.editor")
            }
            if thread.canShowChat, model.supports(.chat, thread) {
                let chat = model.showsChat(thread)
                BarButton(symbol: chat ? "apple.terminal" : "bubble.left.and.text.bubble.right",
                          help: chat ? "Show Terminal (⌥⌘T)" : "Show Chat (⌥⌘T)") {
                    model.toggleChat(thread)
                }
                .accessibilityIdentifier("thread.toggleChat")
            }
            if canFind && !narrow {
                BarButton(symbol: "magnifyingglass", help: "Find in History (⌘F)") { model.history(thread.id).open() }
            }
            Menu {
                if canFind && narrow {
                    Button("Find in History") { model.history(thread.id).open() }
                    Divider()
                }
                ThreadMenuItems(thread: thread)
            } label: {
                Image(systemName: "ellipsis").font(.system(size: 12.5, weight: .medium)).foregroundStyle(Chrome.textSecondary)
                    .frame(width: 26, height: 24).contentShape(Rectangle())
            }
            .menuStyle(.button)
            .buttonStyle(.plain)
            .menuIndicator(.hidden)
            .fixedSize()
            .modifier(BarHighlight())
            .help("More")
        }
        // The pane's width, not the row's: a row that does not fit is wider.
        .frame(minWidth: 0, maxWidth: .infinity)
        .onGeometryChange(for: Bool.self) { $0.size.width < 520 } action: { narrow = $0 }
    }

    /// The history is the terminal's; the chat has no search.
    private var canFind: Bool { model.canFind(thread) }
}

extension AppModel {
    /// The Start Claude card lies over a fresh, empty shell.
    func offersClaude(in thread: CcxThread) -> Bool {
        guard store.isPlainShell(thread), thread.status != .exited, thread.lastExit == nil else { return false }
        let session = terminalSession(.thread(thread.id))
        return session.screenLooksEmpty && !session.userTyped && session.phase == .ready
    }
}

/// The header's one line about the turn, in its two places: the status before "from …", the working line after it. On its own:
/// a turn's line changes every second, the header does not.
private struct HeaderStatus: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    var working: Bool

    var body: some View {
        if (model.store.indicator(for: thread, now: .now) != nil) == working {
            if working {
                LiveWorkingLine(thread: thread, size: 12)
            } else {
                Text(text)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Chrome.textSecondary)
                    .lineLimit(1)
            }
        }
    }

    private var text: String {
        if model.store.isPlainShell(thread) { return "Terminal" }
        if thread.isUnmanaged { return "Outside \(Brand.name) · read-only" }
        if thread.isHandingOver { return "Taking over from \(CodingAgent.name(thread.handoff?.from))" }
        return thread.status.label
    }
}

/// The header's meters, on their own: a statusline re-renders them, not the header. The clock keeps "updated 2m ago" and a
/// window's reset right while no event comes in.
private struct ThreadMeters: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    var showsLimits = true

    var body: some View {
        let store = model.store
        TimelineView(.aligned(every: 30)) { _ in
            let now = Date.now
            let s = store.statusline(thread.id)
            // A thread that replied without limits of its own (an API key, Bedrock) shows its cost, not limits other
            // threads report. Before its first reply it can't tell: the account's limits show.
            let ownsLimits = s.map { $0.limit5HPct != nil || $0.limit7DPct != nil || $0.contextPct == nil } ?? true
            let limits: (fiveHour: LimitWindow?, sevenDay: LimitWindow?) = ownsLimits ? store.state.accountLimits(now: now) : (nil, nil)
            if let agent = thread.otherAgent {
                // Its own account's: Claude's say nothing about it.
                Meters(statusline: s, windows: store.state.agentLimits(now: now).first { $0.agent == agent }?.windows ?? [], now: now,
                       agent: thread.agentName, showsLimits: showsLimits)
            } else {
                Meters(statusline: s, windows: AgentLimits.Window.claude(limits), now: now, claude: !store.isPlainShell(thread),
                       showsLimits: showsLimits)
            }
        }
    }
}

/// model · ctx ▬▬── 42% · 5h ▬── 12% · 7d ▬▬▬ 92%: this session's context and the account's rate limits (from
/// the statuslines of all threads). Cost only where there are no limits (API backends). Narrow headers drop
/// the model, then the bars, then the limits. A Claude thread whose context is unknown shows `ctx –`.
private struct Meters: View {
    var statusline: Statusline?
    var windows: [AgentLimits.Window]
    var now: Date
    var claude = true
    var agent = CodingAgent.name(nil)
    var showsLimits = true

    var body: some View {
        ViewThatFits(in: .horizontal) {
            row(model: showsLimits, bars: true, limits: showsLimits)
            row(model: false, bars: true, limits: showsLimits)
            row(model: false, bars: false, limits: showsLimits)
            row(model: false, bars: false, limits: false)
        }
    }

    private func row(model showModel: Bool, bars: Bool, limits: Bool) -> some View {
        HStack(spacing: 10) {
            if showModel, let model = statusline?.model {
                Text(model).font(.system(size: 11, weight: .medium)).foregroundStyle(Chrome.textSecondary).lineLimit(1)
            }
            if let ctx = statusline?.contextPct, ctx.isFinite {
                MeterBar(label: "ctx", pct: ctx, bar: bars, help: "Context: \(Int(min(max(ctx, 0), 100).rounded()))% of the window used")
            } else if claude {
                UnknownMeter(label: "ctx", help: statusline == nil
                    ? "Context: not reported yet. \(agent) reports it after each reply; a session started before this "
                        + "version of \(Brand.name) reports it once reopened."
                    : "Context: unknown until \(agent)'s next reply (a new session, /clear or /compact).")
            }
            if limits {
                ForEach(windows) { w in
                    MeterBar(label: w.label, pct: w.limit.shownPct, bar: bars, help: AccountLimits.help(w.name, w.limit, now: now))
                }
            }
            if windows.isEmpty, let cost = statusline?.costUsd, cost.isFinite {
                Text(Format.usd(cost)).font(.system(size: 11, weight: .medium)).monospacedDigit()
                    .foregroundStyle(Chrome.textSecondary)
            }
        }
        .fixedSize()
    }
}

/// "ctx –": a meter whose figure is not known yet (the hover says why).
private struct UnknownMeter: View {
    var label: String
    var help: String

    var body: some View {
        HStack(spacing: 4) {
            Text(label).foregroundStyle(Chrome.textTertiary)
            Text("–").foregroundStyle(Chrome.textTertiary)
        }
        .font(.system(size: 11))
        .help(help)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(help)
    }
}

struct MeterBar: View {
    var label: String
    var pct: Double
    var bar = true
    var help: String

    var body: some View {
        let v = min(max(pct, 0), 100)
        let color: Color = v >= 90 ? .ccxMeterCritical : v >= 70 ? .ccxMeterWarn : .ccxMeterFill
        HStack(spacing: 4) {
            Text(label).foregroundStyle(Chrome.textTertiary)
            if bar {
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.ccxMeterTrack)
                    Capsule().fill(color).frame(width: 26 * v / 100)
                }
                .frame(width: 26, height: 4)
            }
            Text("\(Int(v.rounded()))%").foregroundStyle(v >= 90 ? Color.ccxMeterCritical : v >= 70 ? Color.ccxMeterWarn : Chrome.textSecondary)
                .monospacedDigit()
        }
        .font(.system(size: 11))
        .help(help)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(help)
    }
}

/// The terminal in a rounded well with the theme background, and what floats over it: find bar, scroll position,
/// size control, the Start Claude card, the selection hint.
struct TerminalWell: View {
    @Environment(AppModel.self) private var model
    @Environment(TerminalSettings.self) private var settings
    var target: PtyTarget
    var thread: CcxThread? = nil
    /// Take keyboard focus when shown (not when the drawer under it just opened: the drawer takes it).
    var focusOnAppear = true

    var body: some View {
        let session = model.terminalSession(target)
        let theme = settings.theme
        let history = thread.map { model.history($0.id) }
        ZStack {
            TerminalContainer(session: session, padding: CGFloat(settings.padding),
                              background: settings.wellBackground, blur: settings.blurRadius, focusOnAppear: focusOnAppear,
                              onScroll: { history?.noteScrolled() },
                              onDrag: { model.noteTerminalDrag() })
            if thread.map({ TabExitState.of($0) == nil }) ?? true {
                TerminalOverlay(session: session)
            }
            if let thread, let history {
                ScrollPositionOverlay(history: history)
                if model.offersClaude(in: thread) {
                    StartClaudeCard(thread: thread)
                        .frame(maxHeight: .infinity, alignment: .bottom)
                        .padding(.bottom, 40)
                        .transition(.opacity.combined(with: .scale(scale: 0.97)))
                }
                VStack {
                    SizeControlChip(threadId: thread.id, session: session)
                    Spacer()
                }
                if history.findOpen {
                    FindBar(history: history)
                        .padding(.top, 10).padding(.leading, 8).padding(.trailing, 12)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
                }
            }
            SelectionHint().frame(maxHeight: .infinity, alignment: .bottom)
        }
        .animation(.easeOut(duration: 0.18), value: session.screenLooksEmpty)
        // ⌘F marks every visible match in the grid, the current one stronger.
        .onChange(of: history?.gridQuery, initial: true) { _, q in session.view.findQuery = q }
        .onChange(of: history?.currentScreenRow, initial: true) { _, row in session.view.findCurrentRow = row }
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color.white.opacity(0.07)))
        .shadow(color: .black.opacity(0.25), radius: 8, y: 2)
        .padding(.horizontal, 6)
        .padding(.top, 2)
        .padding(.bottom, 6)
        .id(target)
    }
}

/// Connecting / disconnected states over the terminal.
private struct TerminalOverlay: View {
    @Environment(AppModel.self) private var model
    var session: TerminalSession
    /// It has been connecting for long.
    @State private var slow = false
    @State private var tries = 0

    var body: some View {
        switch session.phase {
        case .ready, .waitingForLayout:
            EmptyView()
        case .connecting:
            VStack(spacing: 10) {
                ProgressView().controlSize(.small)
                if slow {
                    Text(model.isRemote ? RemoteMac.slowHint : "The terminal is slow to open.")
                        .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 300)
                    Button("Reconnect") {
                        tries += 1
                        session.connect()
                    }
                    .buttonStyle(SecondaryButtonStyle())
                }
            }
            .padding(slow ? 18 : 10)
            .background(.ultraThinMaterial, in: .rect(cornerRadius: slow ? 12 : 8))
            .task(id: tries) {
                slow = false
                try? await Task.sleep(for: .seconds(8))
                if !Task.isCancelled { slow = true }
            }
        case .closed(let why), .failed(let why):
            VStack(spacing: 10) {
                Image(systemName: "bolt.horizontal.circle").font(.system(size: 22)).foregroundStyle(Chrome.textTertiary)
                Text(model.store.isConnected ? why : "Reconnecting…")
                    .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                    .multilineTextAlignment(.center)
                Button("Reconnect") { session.connect() }.buttonStyle(SecondaryButtonStyle())
                    .disabled(!model.store.isConnected)
            }
            .padding(18)
            .background(.ultraThinMaterial, in: .rect(cornerRadius: 12))
        }
    }
}

/// What the pane body shows instead of (or as) the live terminal.
enum ThreadPaneContent {
    case unmanaged
    /// The session runs in another terminal and ccx's own window does not: attaching would resume it (the PTY attach
    /// opens the thread) and make a second writer. Read-only until Take Over succeeds or the other claude exits.
    case openElsewhere(OpenElsewhere)
    case terminal

    static func of(_ t: CcxThread) -> ThreadPaneContent {
        if t.isUnmanaged { return .unmanaged }
        // `duplicate`: ccx's window already runs it too, so attaching starts nothing new. A terminal thread's pane
        // is a shell, and attaching never starts claude in it.
        if let e = t.openElsewhere, !e.duplicate, t.kind != .terminal { return .openElsewhere(e) }
        return .terminal
    }
}

/// Managed thread whose session is open in another terminal: no terminal is attached (that would resume it here).
private struct OpenElsewhereNotice: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    var elsewhere: OpenElsewhere

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "rectangle.on.rectangle").font(.system(size: 22)).foregroundStyle(Chrome.textTertiary)
            Text("Open in \(elsewhere.place)").font(.system(size: 15, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
            Text("This conversation is running in another terminal, so \(Brand.name) does not start it here. Take it over to continue in this tab, or quit it there (/exit) and this tab picks it up.")
                .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                .multilineTextAlignment(.center).frame(maxWidth: 440)
            Button("Take Over…") { model.sheet = .takeover(thread.id) }.buttonStyle(PrimaryButtonStyle())
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("thread.openElsewhere")
    }
}

/// Sessions started outside ccx (Q6): read-only until moved in.
private struct UnmanagedNotice: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    @State private var busy = false
    @State private var refusal: ProcessCheckRefusal?

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "eye").font(.system(size: 22)).foregroundStyle(Chrome.textTertiary)
            Text("Started outside \(Brand.name)").font(.system(size: 15, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
            Text("This session runs in another terminal. Move it into \(Brand.name) to keep working on it here: same conversation, same folder.")
                .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                .multilineTextAlignment(.center).frame(maxWidth: 420)
            if let cwd = thread.workingDirectory {
                Text(Format.shortPath(cwd)).font(.system(size: 11.5, design: .monospaced)).foregroundStyle(Chrome.textTertiary)
            }
            HStack {
                if thread.openElsewhere != nil {
                    // The session's own claude is still running there: take over closes exactly that process
                    // (after showing its pid) and resumes it here.
                    Button("Take Over…") { model.sheet = .takeover(thread.id) }.buttonStyle(PrimaryButtonStyle())
                } else if refusal?.writersUnknown == true {
                    // ccx could not check which claude processes run: nothing to confirm, only check again.
                    Button("Check Again") { recheck() }.buttonStyle(PrimaryButtonStyle()).disabled(busy)
                        .accessibilityIdentifier("move.checkAgain")
                } else {
                    Button("Move into \(Brand.name)") { move(force: false) }.buttonStyle(PrimaryButtonStyle()).disabled(busy)
                    if let refusal, UnmanagedMove.offersForce(refusal: refusal.message, openElsewhere: thread.openElsewhere) {
                        // A claude runs in the folder but it is not this session: moving does not close it.
                        Button("It's Another Session — Move Anyway") { move(force: true) }
                            .buttonStyle(SecondaryButtonStyle()).disabled(busy)
                    }
                }
            }
            if let refusal {
                Text(refusal.message).font(.system(size: 11.5)).foregroundStyle(Color.ccxStatusNeedsInputFg)
                    .multilineTextAlignment(.center).frame(maxWidth: 420)
                    .accessibilityIdentifier("move.refusal")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func move(force: Bool) {
        busy = true
        Task {
            refusal = await model.store.adopt(thread.id, force: force)
            busy = false
        }
    }

    private func recheck() {
        busy = true
        Task {
            refusal = await model.store.adoptRecheck(thread.id)
            busy = false
        }
    }
}

enum UnmanagedMove {
    /// Forced adoption skips the "claude is running in this folder" check and closes nothing, so it is offered only
    /// when the daemon saw a claude in the folder and does not attribute this session to it (no `openElsewhere`).
    static func offersForce(refusal: String, openElsewhere: OpenElsewhere?) -> Bool {
        openElsewhere == nil && refusal.contains("still running in")
    }
}
