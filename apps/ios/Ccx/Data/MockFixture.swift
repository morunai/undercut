import Foundation

/// Builders for the generated protocol structs with mock-friendly defaults (their memberwise inits list every field).
enum Make {
    static func thread(
        id: String, project: String, title: String, kind: ThreadKind, status: ThreadStatus,
        createdAt: Int, updatedAt: Int, parent: String? = nil, forkIndex: Int? = nil, branch: String?,
        statusNote: String? = nil, exitCode: Int? = nil, awaitingTrust: Bool? = nil, unmanaged: Bool? = nil,
        pinned: Bool = false, permissionMode: String? = nil, cwd: String? = nil, openElsewhere: OpenElsewhere? = nil,
        forkedFrom: String? = nil, userDetached: Bool? = nil, groupId: String? = nil, ports: [Int]? = nil
    ) -> CcxThread {
        let worktree: String? = unmanaged == true ? "/Users/me/dotfiles" : branch.map { "/Users/me/.ccx/worktrees/\($0)" }
        // Decoded from JSON rather than the generated memberwise initializer, which grows with every new field.
        var o: [String: JSONValue] = [
            "id": .string(id), "projectId": .string(project), "title": .string(title), "kind": .string(kind.rawValue),
            "status": .string(status.rawValue), "createdAt": .number(Double(createdAt)), "updatedAt": .number(Double(updatedAt)),
            "activeSessionId": .string("ses_\(id)"), "sessionIds": .array([.string("ses_\(id)")]), "pinned": .bool(pinned),
            "tmuxWindow": .string(unmanaged == true ? "" : id), "canFork": .bool(kind != .terminal),
            "resumable": .bool(kind != .terminal),
        ]
        func set(_ key: String, _ value: JSONValue?) { if let value { o[key] = value } }
        set("awaitingTrust", awaitingTrust.map(JSONValue.bool))
        set("branch", branch.map(JSONValue.string))
        set("cwd", (cwd ?? worktree).map(JSONValue.string))
        set("worktreePath", worktree.map(JSONValue.string))
        set("exitCode", exitCode.map { .number(Double($0)) })
        set("forkedFromThreadId", (forkedFrom ?? (kind == .fork ? parent : nil)).map(JSONValue.string))
        set("forkPointMessageIndex", forkIndex.map { .number(Double($0)) })
        set("forkPointMessageUuid", parent.map { _ in .string("msg_\(id)_fork") })
        set("parentThreadId", parent.map(JSONValue.string))
        set("permissionMode", permissionMode.map(JSONValue.string))
        set("statusNote", statusNote.map(JSONValue.string))
        set("unmanaged", unmanaged.map(JSONValue.bool))
        set("userDetached", userDetached.map(JSONValue.bool))
        set("groupId", groupId.map(JSONValue.string))
        set("ports", ports.map { .array($0.map { .number(Double($0)) }) })
        if let openElsewhere, let data = try? JSONEncoder().encode(openElsewhere),
           let value = try? JSONDecoder().decode(JSONValue.self, from: data) {
            o["openElsewhere"] = value
        }
        let data = try! JSONEncoder().encode(JSONValue.object(o))
        return try! JSONDecoder().decode(CcxThread.self, from: data)
    }

    static func lane(project: String, thread: String?, repo: String, branch: String, worktree: String,
                     dirty: Bool? = nil, updatedAt: Int) -> Lane {
        Lane(base: "main", branch: branch, dirty: dirty, head: String(Make.mockDigest(worktree).prefix(40)),
             id: "lane_" + String(Make.mockDigest(worktree).prefix(16)), projectID: project, repo: repo,
             threadID: thread, updatedAt: updatedAt, worktreePath: worktree)
    }

    static func agent(
        id: String, thread: String, kind: AgentKind, label: String, status: AgentStatus, startedAt: Int,
        endedAt: Int? = nil, agentId: String? = nil, agentType: String? = nil, exitCode: Int? = nil
    ) -> Agent {
        Agent(
            agentID: agentId, agentType: agentType, backgroundTaskID: kind == .shell ? "b\(id.suffix(8))" : nil, doing: nil,
            endedAt: endedAt, exitCode: exitCode, id: id, kind: kind, label: label, outputPath: nil, parentAgentID: nil,
            sessionID: "ses_\(thread)", startedAt: startedAt, status: status, summary: nil, threadID: thread,
            transcriptPath: agentId.map { "~/.claude/projects/undercut/subagents/agent-\($0).jsonl" }, turnEndedAt: nil,
            workflow: nil
        )
    }

    static func statusline(_ thread: String, model: String, ctx: Double, h5: Double?, d7: Double?, cost: Double,
                           updatedAt: Int) -> Statusline {
        // One account: every thread's sample carries the same windows (the next whole hour + 3 h, + 4 days 2 h).
        let hour = (Int(Date.now.timeIntervalSince1970) / 3600 + 1) * 3600 * 1000
        return Statusline(agentLimits: nil, contextPct: ctx, contextTokens: Int(ctx * 2000), costUsd: cost, effort: "high",
                          limit5HPct: h5, limit5HResetsAt: h5 == nil ? nil : hour + 3 * 3_600_000,
                          limit7DPct: d7, limit7DResetsAt: d7 == nil ? nil : hour + 98 * 3_600_000,
                          model: model, modelID: "claude-" + model.lowercased().replacing(/[ .]/, with: "-"), raw: [:], threadID: thread, updatedAt: updatedAt)
    }

    static func permission(id: String, thread: String, tool: String, input: [String: JSONValue], summary: String,
                           createdAt: Int) -> PermissionRequest {
        PermissionRequest(
            createdAt: createdAt, decidedBy: nil, expiresAt: createdAt + 580_000, id: id,
            inputDigest: mockDigest(JSONValue.object(input).prettyPrinted), message: nil, permissionMode: "default",
            resolvedAt: nil, sessionID: "ses_\(thread)", status: .pending, summary: summary, threadID: thread,
            toolInput: input.jsonAny, toolName: tool, toolUseID: nil
        )
    }

    static func message(
        _ kind: TranscriptMessageKind, uuid: String, session: String, agentId: String?, ts: Int, text: String? = nil,
        name: String? = nil, toolUseId: String? = nil, input: [String: JSONValue]? = nil, content: String? = nil,
        isError: Bool? = nil
    ) -> TranscriptMessage {
        TranscriptMessage(
            agentID: agentId, imageCount: nil, images: nil, kind: kind, parentUUID: nil, sessionID: session, text: text,
            truncated: nil, ts: ts, uuid: uuid, messageID: nil, model: nil, durationMS: nil, input: input?.jsonAny,
            name: name, toolUseID: toolUseId, backgroundTaskID: nil, content: content, isError: isError,
            launchedAgentID: nil, resultStatus: nil, logicalParentUUID: nil, postTokens: nil, preTokens: nil,
            summary: nil, trigger: nil, subtype: nil, command: nil, output: nil, outputFile: nil, status: nil,
            taskID: nil, fromAgentID: nil
        )
    }

    /// Stand-in for SHA-256(canonicalJson(toolInput)): the mock only checks that a decision echoes it.
    static func mockDigest(_ text: String) -> String {
        var h: UInt32 = 0x811C_9DC5
        var out = ""
        var round: UInt32 = 0
        while out.count < 64 {
            for b in text.utf8 { h = (h ^ (UInt32(b) &+ round)) &* 0x0100_0193 }
            out += String(format: "%08x", h)
            round += 1
        }
        return String(out.prefix(64))
    }
}

/// Seed data for `MockDaemonClient`. Invented content only — never real transcripts (SPEC §10).
struct MockFixture: Sendable {
    static let models: [ClaudeModel] = [
        model("default", "Default (recommended)", "Use the default model", "claude-opus-5-6"),
        model("opus", "Opus", "Opus 5.6 · For complex work", "claude-opus-5-6"),
        model("sonnet", "Sonnet", "Sonnet 5.6 · For everyday tasks", "claude-sonnet-5-6"),
        model("haiku", "Haiku", "Haiku 5.5 · Fastest for quick answers", "claude-haiku-5-5", efforts: []),
    ]

    static let codexModels: [ClaudeModel] = [
        model("gpt-6.3-astra", "GPT-6.3-Astra", "For the hardest work", "gpt-6.3-astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]),
        model("gpt-5.5", "GPT-5.5", "For everyday tasks", "gpt-5.5", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]),
    ]

    private static func model(_ id: String, _ name: String, _ description: String, _ modelID: String,
                              efforts: [String] = ["low", "medium", "high", "xhigh", "max"]) -> ClaudeModel {
        ClaudeModel(description: description, efforts: efforts, id: id, modelID: modelID, name: name)
    }

    var state: DaemonState

    enum IDs {
        static let undercut = "prj_undercut"
        static let storefront = "prj_storefront"
        static let dotfiles = "prj_dotfiles"
        /// Workspace project (ADR 0003): a folder of repos, threads run at its root, lanes are observed.
        static let workspace = "prj_work"

        /// Main demo thread: working, with subagents and background shells.
        static let recovery = "thr_recovery"
        /// Dormant fork (lazy recovery: claude starts when opened).
        static let launchdFork = "thr_recovery_launchd"
        /// Fork that needs input, with a pending permission.
        static let lazyResumeFork = "thr_recovery_lazy"
        static let iosShell = "thr_ios_shell"
        /// claude exited (code 0); Resume restarts it.
        static let hookLatency = "thr_hook_latency"
        static let statuslineFix = "thr_statusline"

        static let cartRounding = "thr_cart_rounding"
        static let passkeys = "thr_passkeys"
        static let redisFork = "thr_passkeys_redis"
        static let next16 = "thr_next16"
        /// Folder-trust dialog on screen (Q12).
        static let onboarding = "thr_onboarding"
        /// Session started outside ccx: read-only (Q6).
        static let zshProfiling = "thr_zsh"
        /// Workspace thread (no branch, cwd = workspace root) with two lanes.
        static let billing = "thr_billing"

        static let explore = "toolu_explore_01"
        static let e2e = "toolu_e2e_02"
        static let reviewer = "toolu_review_03"
        static let bunTest = "toolu_shell_bun"
        static let tailLog = "toolu_shell_tail"

        /// Claude agent ids (transcript keys) of the subagents above.
        static let exploreAgent = "agt_explore"
        static let e2eAgent = "agt_e2e"
        static let reviewerAgent = "agt_review"

        static let lazyPermission = "prm_launchctl_01"
    }

    /// `longTranscript` adds a 2,000-message thread (`thr_long`) for scrolling checks.
    static func standard(now: Date = .now, longTranscript: Bool = false, deepTurns: Bool = false) -> MockFixture {
        let nowMs = now.epochMs
        func ago(_ s: TimeInterval) -> Int { nowMs - Int(s * 1000) }
        typealias I = IDs

        let projects = [
            Project.make(createdAt: ago(86400 * 30), id: I.undercut, kind: .repo, name: "undercut", pinned: true, repoPath: "/Users/me/code/undercut"),
            Project.make(createdAt: ago(86400 * 90), id: I.storefront, kind: .repo, name: "storefront", pinned: false, repoPath: "/Users/me/code/storefront"),
            Project.make(createdAt: ago(86400 * 400), id: I.dotfiles, kind: nil, name: "dotfiles", pinned: false, repoPath: "/Users/me/dotfiles"),
            Project.make(createdAt: ago(86400 * 10), id: I.workspace, kind: .workspace, name: "work", pinned: false, repoPath: "/Users/me/work"),
        ]

        func thread(
            _ id: String, _ project: String, _ title: String, _ kind: ThreadKind, _ status: ThreadStatus,
            updated: TimeInterval, parent: String? = nil, branch: String?, exitCode: Int? = nil,
            awaitingTrust: Bool? = nil, unmanaged: Bool? = nil, note: String? = nil, cwd: String? = nil
        ) -> CcxThread {
            Make.thread(id: id, project: project, title: title, kind: kind, status: status,
                        createdAt: ago(updated + 3600), updatedAt: ago(updated), parent: parent,
                        forkIndex: parent.map { _ in 12 }, branch: branch, statusNote: note, exitCode: exitCode,
                        awaitingTrust: awaitingTrust, unmanaged: unmanaged, cwd: cwd)
        }

        let threads = [
            thread(I.recovery, I.undercut, "Daemon: tmux recovery", .issue, .working, updated: 40, branch: "feat/tmux-recovery",
                   note: "reconcile on restart"),
            thread(I.launchdFork, I.undercut, "try launchd KeepAlive", .fork, .dormant, updated: 900, parent: I.recovery, branch: "feat/tmux-recovery-launchd"),
            thread(I.lazyResumeFork, I.undercut, "lazy resume on tab open", .fork, .needsInput, updated: 120, parent: I.recovery, branch: "feat/tmux-recovery-lazy"),
            thread(I.iosShell, I.undercut, "iOS Liquid Glass shell", .task, .working, updated: 15, branch: "feat/ios-shell"),
            thread(I.hookLatency, I.undercut, "Hook ingestion latency", .issue, .exited, updated: 7200, branch: "perf/hooks", exitCode: 0),
            thread(I.statuslineFix, I.undercut, "Fix statusline relay passthrough", .issue, .failed, updated: 5400, branch: "fix/statusline"),

            thread(I.cartRounding, I.storefront, "fix-cart totals rounding", .issue, .needsInput, updated: 600, branch: "fix/cart-rounding"),
            thread(I.passkeys, I.storefront, "feat-auth passkeys", .issue, .working, updated: 200, branch: "feat/auth-passkeys"),
            thread(I.redisFork, I.storefront, "try Redis sessions", .fork, .idle, updated: 3000, parent: I.passkeys, branch: "feat/auth-redis"),
            thread(I.next16, I.storefront, "Upgrade to Next 16", .task, .done, updated: 86400 * 2, branch: "chore/next16"),
            thread(I.onboarding, I.storefront, "onboarding flow", .issue, .needsInput, updated: 300, branch: "feat/onboarding",
                   awaitingTrust: true),

            thread(I.zshProfiling, I.dotfiles, "zsh startup profiling", .task, .idle, updated: 86400 * 3, branch: "main",
                   unmanaged: true),

            thread(I.billing, I.workspace, "billing: retry webhooks", .task, .idle, updated: 400, branch: nil,
                   cwd: "/Users/me/work"),
        ]
        let lanes = [
            Make.lane(project: I.workspace, thread: I.billing, repo: "/Users/me/work/api", branch: "fix/webhook-retry",
                      worktree: "/Users/me/work/api/.worktrees/webhook-retry", dirty: true, updatedAt: ago(420)),
            Make.lane(project: I.workspace, thread: nil, repo: "/Users/me/work/web", branch: "HEAD",
                      worktree: "/Users/me/work/web/.worktrees/scratch", updatedAt: ago(3000)),
        ]

        func agent(_ id: String, _ kind: AgentKind, _ label: String, _ status: AgentStatus, started: TimeInterval,
                   ended: TimeInterval? = nil, thread: String = I.recovery, agentId: String? = nil,
                   exitCode: Int? = nil) -> Agent {
            Make.agent(id: id, thread: thread, kind: kind, label: label, status: status, startedAt: ago(started),
                       endedAt: ended.map(ago), agentId: agentId, agentType: kind == .subagent ? "Explore" : nil,
                       exitCode: exitCode)
        }
        var agents = [
            agent(I.explore, .subagent, "Explore: reconcile", .running, started: 134, agentId: I.exploreAgent),
            agent(I.e2e, .subagent, "e2e reruns", .running, started: 61, agentId: I.e2eAgent),
            agent("toolu_review_starting", .subagent, "code-reviewer: lazy attach", .starting, started: 2),
            agent(I.reviewer, .subagent, "code-reviewer", .done, started: 1500, ended: 1300, agentId: I.reviewerAgent),
            agent(I.bunTest, .shell, "bun test --watch", .running, started: 1900),
            agent(I.tailLog, .shell, "tail -f ~/.ccx/daemon.log", .running, started: 640),
            agent("toolu_shell_build_fail", .shell, "bun run build:hooks", .failed, started: 2400, ended: 2390, exitCode: 1),
            agent("toolu_shell_stopped", .shell, "bun run dev", .stopped, started: 3000, ended: 2950, exitCode: 143),
            agent("toolu_sub_interrupted", .subagent, "Explore: launchd plist", .interrupted, started: 9000, ended: 8900,
                  agentId: "agt_launchd"),
            agent("toolu_passkeys_sub", .subagent, "WebAuthn spec reader", .running, started: 300, thread: I.passkeys,
                  agentId: "agt_webauthn"),
        ]
        for n in 0..<29 {
            agents.append(agent("toolu_done_\(n)", n.isMultiple(of: 3) ? .shell : .subagent,
                                n.isMultiple(of: 3) ? "git status" : "Explore #\(n)", .done,
                                started: Double(5000 + n * 60), ended: Double(4950 + n * 60),
                                agentId: n.isMultiple(of: 3) ? nil : "agt_done_\(n)"))
        }

        func line(_ thread: String, ctx: Double, h5: Double?, d7: Double?, cost: Double) -> Statusline {
            Make.statusline(thread, model: "Opus 5.6", ctx: ctx, h5: h5, d7: d7, cost: cost, updatedAt: ago(5))
        }
        let statuslines = [
            line(I.recovery, ctx: 42, h5: 31, d7: 12, cost: 3.84),
            line(I.lazyResumeFork, ctx: 57, h5: 31, d7: 12, cost: 1.22),
            line(I.launchdFork, ctx: 38, h5: nil, d7: nil, cost: 0.61),
            line(I.iosShell, ctx: 23, h5: 31, d7: 12, cost: 0.97),
            line(I.cartRounding, ctx: 64, h5: 31, d7: 12, cost: 2.10),
            line(I.passkeys, ctx: 81, h5: 74, d7: 12, cost: 5.47),
        ]

        let launchctlInput: [String: JSONValue] = [
            "command": .string("launchctl bootstrap gui/501 ~/Library/LaunchAgents/dev.ccx.daemon.plist"),
            "description": .string("Load the ccx daemon launch agent"),
        ]
        let permissions = [
            Make.permission(id: I.lazyPermission, thread: I.lazyResumeFork, tool: "Bash", input: launchctlInput,
                            summary: "launchctl bootstrap gui/501 …/dev.ccx.daemon.plist", createdAt: ago(95)),
        ]

        let sessions = threads.map { t in
            Session(agent: nil, cwd: t.workingDirectory ?? "/", endedAt: nil, endReason: nil, forkPointMessageUUID: t.forkPointMessageUUID,
                    handoffFrom: nil, hasMessages: true, id: t.activeSessionID ?? "ses_\(t.id)", parentCandidates: nil,
                    parentSessionID: t.parentThreadID.map { "ses_\($0)" }, parentVia: t.parentThreadID.map { _ in .fork },
                    source: t.isUnmanaged ? .unknown : (t.kind == .fork ? .fork : .startup), startedAt: t.createdAt,
                    threadID: t.id, transcriptPath: "/Users/me/.claude/projects/undercut/\(t.id).jsonl")
        }

        let activities = [
            ThreadActivity(elapsedSEC: 17, glyph: "✶", startedAt: ago(17), state: .working,
                           text: "✶ Ideating… (17s · ↓ 1.5k tokens · esc to interrupt)", threadID: I.recovery,
                           tokens: 1500, tokensDirection: .down, updatedAt: ago(0), verb: "Ideating"),
            ThreadActivity(elapsedSEC: 36, glyph: "✻", startedAt: ago(400), state: .done, text: "✻ Brewed for 36s",
                           threadID: I.billing, tokens: nil, tokensDirection: nil, updatedAt: ago(364), verb: "Brewed"),
        ]
        var state = DaemonState(snapshot: StateSnapshot.make(
            activities: activities, agents: agents, lanes: lanes, permissions: permissions, projects: projects, recovery: nil, seq: 0, sessions: sessions,
            statuslines: statuslines, threads: threads))

        // Transcripts
        var clock = ago(600)
        var counter = 0
        func msg(_ thread: String, _ kind: TranscriptMessageKind, _ text: String, agent: String? = nil,
                 tool: String? = nil, toolUse: String? = nil, input: [String: JSONValue]? = nil,
                 error: Bool? = nil) -> TranscriptMessage {
            clock += 9000
            counter += 1
            let isResult = kind == .toolResult
            return Make.message(kind, uuid: "m_\(thread)_\(agent ?? "main")_\(counter)", session: "ses_\(thread)",
                                agentId: agent, ts: clock, text: isResult || kind == .toolUse ? nil : text, name: tool,
                                toolUseId: toolUse, input: input, content: isResult ? text : nil,
                                isError: isResult ? (error ?? false) : nil)
        }
        func put(_ thread: String, _ agent: String?, _ messages: [TranscriptMessage]) {
            state.transcripts[TranscriptKey(threadId: thread, agentId: agent)] = messages
        }

        put(I.recovery, nil, [
            msg(I.recovery, .user, "When the tmux server dies, the daemon should rebuild one window per open thread on restart — but lazily. Can you plan and implement the reconcile step?"),
            msg(I.recovery, .thinking, "I need to see how windows are named today and where the SQLite threads table lives before I touch reconcile. Then decide what \"lazy\" means: create the window, but only run claude --resume when the tab is opened."),
            msg(I.recovery, .toolUse, "", tool: "Grep", toolUse: "tu_grep_1",
                input: ["pattern": .string("new-window"), "path": .string("/Users/me/code/undercut/apps/daemon/src")]),
            msg(I.recovery, .toolResult, "apps/daemon/src/tmux.ts:41:  await tmux(\"new-window\", \"-d\", \"-t\", SESSION, \"-n\", thread.id)\napps/daemon/src/tmux.ts:88:  // TODO: reconcile", toolUse: "tu_grep_1"),
            msg(I.recovery, .toolUse, "", tool: "Read", toolUse: "tu_read_1",
                input: ["file_path": .string("/Users/me/code/undercut/apps/daemon/src/tmux.ts")]),
            msg(I.recovery, .toolResult, "  1  import { $ } from \"bun\"\n  2  \n  3  export const SESSION = \"ccx\"\n  …  (142 lines)", toolUse: "tu_read_1"),
            msg(I.recovery, .assistantText, "Window naming is already `ccx:<threadId>`, so reconcile can be a set difference:\n\n1. `tmux list-windows -t ccx -F '#W'` → live ids\n2. open threads in SQLite → expected ids\n3. create **missing** windows *without* starting `claude`; mark them `dormant`\n\nI'll spin up an explorer for edge cases and rerun the e2e suite in the background."),
            msg(I.recovery, .toolUse, "", tool: "Task", toolUse: I.explore,
                input: ["description": .string("Explore: reconcile"), "subagent_type": .string("Explore"),
                        "prompt": .string("Find every place the daemon assumes a tmux window exists.")]),
            msg(I.recovery, .toolUse, "", tool: "Task", toolUse: I.e2e,
                input: ["description": .string("e2e reruns"), "subagent_type": .string("general-purpose")]),
            msg(I.recovery, .toolUse, "", tool: "Bash", toolUse: "tu_bash_tail",
                input: ["command": .string("tail -f ~/.ccx/daemon.log"), "run_in_background": .bool(true)]),
            msg(I.recovery, .toolResult, "Command running in background with ID: b1f2e3d4a", toolUse: "tu_bash_tail"),
            msg(I.recovery, .toolUse, "", tool: "Edit", toolUse: "tu_edit_1",
                input: ["file_path": .string("/Users/me/code/undercut/apps/daemon/src/reconcile.ts"),
                        "old_string": .string("// TODO: reconcile"),
                        "new_string": .string("const missing = expected.filter((id) => !live.has(id))")]),
            msg(I.recovery, .toolResult, "The file reconcile.ts has been updated.", toolUse: "tu_edit_1"),
            msg(I.recovery, .assistantText, "First pass of `reconcile()` is in. Waiting on the explorer before wiring `--resume` on first attach."),
        ])

        put(I.recovery, I.exploreAgent, [
            msg(I.recovery, .user, "Find every place the daemon assumes a tmux window exists.", agent: I.exploreAgent),
            msg(I.recovery, .toolUse, "", agent: I.exploreAgent, tool: "Glob", toolUse: "tu_x_glob",
                input: ["pattern": .string("apps/daemon/src/**/*.ts")]),
            msg(I.recovery, .toolResult, "14 files", agent: I.exploreAgent, toolUse: "tu_x_glob"),
            msg(I.recovery, .toolUse, "", agent: I.exploreAgent, tool: "Grep", toolUse: "tu_x_grep",
                input: ["pattern": .string("send-keys|select-window"), "path": .string("/Users/me/code/undercut/apps/daemon")]),
            msg(I.recovery, .toolResult, "src/prompt.ts:12\nsrc/pty.ts:30\nsrc/fork.ts:57", agent: I.exploreAgent, toolUse: "tu_x_grep"),
            msg(I.recovery, .assistantText, "Three call sites assume the window is live: `prompt.ts` (send-keys), `pty.ts` (attach) and `fork.ts`. Checking whether they handle a missing window…", agent: I.exploreAgent),
        ])
        put(I.recovery, I.e2eAgent, [
            msg(I.recovery, .user, "Rerun the recovery e2e suite until it is green 3× in a row.", agent: I.e2eAgent),
            msg(I.recovery, .toolUse, "", agent: I.e2eAgent, tool: "Bash", toolUse: "tu_e_run1",
                input: ["command": .string("bun test e2e/recovery.test.ts")]),
            msg(I.recovery, .toolResult, "✓ 5 threads reappear after kill-server\n✗ fork tree preserved (expected parent t_3, got null)", agent: I.e2eAgent, toolUse: "tu_e_run1", error: true),
            msg(I.recovery, .assistantText, "Run 1 failed on fork parent linkage. Retrying with a fresh tmux server.", agent: I.e2eAgent),
        ])
        put(I.recovery, I.reviewerAgent, [
            msg(I.recovery, .assistantText, "Reviewed `tmux.ts`: no blockers. One `should`: quote window names when they contain dots.", agent: I.reviewerAgent),
        ])

        put(I.lazyResumeFork, nil, [
            msg(I.lazyResumeFork, .user, "Make the daemon start on login and keep it alive."),
            msg(I.lazyResumeFork, .assistantText, "I wrote `~/Library/LaunchAgents/dev.ccx.daemon.plist` with `KeepAlive` and `RunAtLoad`. Next I need to load it with `launchctl`."),
            msg(I.lazyResumeFork, .toolUse, "", tool: "Bash", toolUse: "tu_launchctl", input: launchctlInput),
        ])

        put(I.iosShell, nil, [
            msg(I.iosShell, .user, "Build the iOS shell against a mock daemon."),
            msg(I.iosShell, .assistantText, "Starting with the generated protocol types and a `DaemonClient` protocol."),
        ])

        addCITriage(to: &state, project: I.undercut, now: now)
        addOpenElsewhere(to: &state, now: now)
        addTerminalThread(to: &state, project: I.undercut, now: now)
        addAuxTerminals(to: &state, now: now)
        if longTranscript { addLongThread(to: &state, project: I.undercut, now: now, deepTurns: deepTurns) }
        return MockFixture(state: state)
    }
}
