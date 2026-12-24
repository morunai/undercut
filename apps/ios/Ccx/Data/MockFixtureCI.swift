import Foundation

/// A mock thread shaped like the reference recording of the official Claude app (CI triage that hands the fix to a
/// subagent): prose, a link in your message, tool runs with descriptions, an agent row, a bullet list and one
/// background task. Invented content only (SPEC §10). Also the source of the long transcript used to check
/// scrolling (`-ccxThread thr_long`).
extension MockFixture {
    enum CI {
        static let thread = "thr_ci_triage"
        static let agent = "toolu_ci_fix_agent"
        static let agentId = "agt_ci_fix"
        static let longThread = "thr_long"
    }

    static func addCITriage(to state: inout DaemonState, project: String, now: Date) {
        let nowMs = now.epochMs
        func ago(_ s: TimeInterval) -> Int { nowMs - Int(s * 1000) }
        let session = "ses_\(CI.thread)"
        var n = 0
        func m(_ kind: TranscriptMessageKind, _ at: TimeInterval, text: String? = nil, tool: String? = nil,
               id: String? = nil, input: [String: JSONValue]? = nil, content: String? = nil, error: Bool? = nil,
               agent: String? = nil) -> TranscriptMessage {
            n += 1
            return Make.message(kind, uuid: "ci_\(agent ?? "main")_\(n)", session: session, agentId: agent, ts: ago(at),
                                text: text, name: tool, toolUseId: id, input: input, content: content, isError: error)
        }
        func bash(_ at: TimeInterval, _ id: String, _ description: String, _ command: String, _ output: String,
                  agent: String? = nil) -> [TranscriptMessage] {
            [m(.toolUse, at, tool: "Bash", id: id,
               input: ["command": .string(command), "description": .string(description)], agent: agent),
             m(.toolResult, at - 2, id: id, content: output, error: false, agent: agent)]
        }

        state.threads.append(Make.thread(
            id: CI.thread, project: project, title: "Spawn a subagent to review the CI failures", kind: .issue,
            status: .idle, createdAt: ago(3 * 3600), updatedAt: ago(30), branch: "main", cwd: "/Users/me/code/undercut"))
        state.statuslines[CI.thread] = Make.statusline(CI.thread, model: "Opus 5.6", ctx: 52, h5: 31, d7: 12,
                                                        cost: 4.12, updatedAt: ago(5))
        state.agents.append(Make.agent(id: CI.agent, thread: CI.thread, kind: .subagent,
                                       label: "Fix emulation tests on Brave/arm64", status: .running,
                                       startedAt: ago(64), endedAt: nil, agentId: CI.agentId,
                                       agentType: "general-purpose", exitCode: nil))

        let agentPrompt = """
        Repo /Users/me/code/webext (Chrome MV3 extension + local broker + MCP server). PR #72 (device emulation \
        lifted while the human has control) was merged to main (d4557dd). The full-matrix CI on main then failed: \
        run https://github.com/example/webext/actions/runs/49310139455. Reproduce the three failures on the arm64 \
        VM, fix the code (not the tests), run the full test matrix and open a PR. Do not merge.
        """

        var main: [TranscriptMessage] = [
            m(.user, 5400, text: "Clean up the old worktrees once the PRs are merged."),
            m(.assistantText, 5300, text: "Merged and pushed. The old worktrees (`emulation-handoff`, `action-results`, `oopif-intercept-focus`, `results-click-flake`) can be removed now. Want me to clean them up?"),
            m(.user, 900, text: "check this https://github.com/example/webext/actions/runs/49310139455/job/151725239173"),
        ]
        main += bash(880, "ci_b1", "Inspected the failing run and job",
                     "gh run view 49310139455 --json jobs --jq '.jobs[] | \"\\(.name) \\(.conclusion)\"'",
                     "e2e (brave, linux-arm64)  failure\ne2e (chrome, macos)  cancelled\ne2e (chrome, linux-x64)  success")
        main.append(m(.assistantText, 860, text: "The full matrix on `main` fails after #72 in all three jobs, and it is the first time code ran on Brave and Linux arm64, because the PR only ran the Linux x86_64 and macOS tiers. Reading each job's log."))
        main += bash(840, "ci_b2", "Got failures from Brave macOS and arm64 Wayland jobs",
                     "for j in 151725239079 151725239096; do echo \"=== $j\";\ngh run view 49310139455 --job $j --log-failed 2>/dev/null | sed 's/^.*Z //' | grep -E \"^✖|AssertionError|Error:|actual:|expected:|^\\s+[+-] \" | head -30; done",
                     "=== 151725239079\n✖ a viewport screenshot at 80% browser zoom is in CSS pixels (2147.858708ms)\n✖ failing tests:\n✖ a viewport screenshot at 80% browser zoom is in CSS pixels (2147.858708ms)\n  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:\n  + actual - expected\n  +   904,\n  -   903,")
        main.append(m(.assistantText, 820, text: "Three tests fail on #72: the 80% zoom screenshot is 1px off, phone → desktop wheel scroll fails on Linux, and the page keeps the iPhone size after Stop on Brave Linux, which is the bug you saw. The macOS Chrome job was cancelled; checking why first."))
        main += bash(800, "ci_b3", "Checked cancelled macOS job and located failing tests",
                     "gh api repos/example/webext/actions/jobs/151725157483 --jq '\"\\(.started_at) \\(.completed_at)\"'; grep -n \"Stop while a screenshot\\|80% browser zoom\\|drops touch and the phone user agent\" tests/e2e/*.ts",
                     "2026-12-14T14:32:38Z 2026-12-14T14:47:39Z\n2026-12-14T14:32:38Z 2026-12-14T14:47:40Z")
        main.append(m(.assistantText, 780, text: "Both macOS Chrome jobs found no runner within 15 minutes and were cancelled (same as last time), not a test failure. Reading the three tests now."))
        main += bash(760, "ci_b4", "Read the zoom screenshot test", "sed -n '1,80p' tests/e2e/zoom.test.ts", "  1  import { test } from \"node:test\"\n  …  (80 lines)")
        main += bash(740, "ci_b5", "Read the wheel scroll test", "sed -n '1,60p' tests/e2e/wheel.test.ts", "  1  import { test } from \"node:test\"\n  …  (60 lines)")
        main.append(m(.assistantText, 720, text: "The three #72 failures are Brave and Linux arm64 only, and they are real bugs in the code. The macOS Chrome jobs were cancelled for lack of a runner, unrelated to the code; `main` is red, so I'm handing a subagent the job of reproducing on the VM and fixing it on a new branch."))
        main.append(m(.toolUse, 700, tool: "Task", id: CI.agent,
                      input: ["description": .string("Fix emulation tests on Brave/arm64"),
                              "subagent_type": .string("general-purpose"), "prompt": .string(agentPrompt)]))
        main.append(m(.assistantText, 690, text: """
        A subagent is working on this on its own branch `fix/emulation-brave`. Its job:

        - Reproduce the three failures on the arm64 VM (Brave, Wayland).
        - Fix the code. The Stop bug on Brave is real, so it gets fixed in the extension, not in the test.
        - Run the full test matrix.
        - Open a PR, no merge.

        I'll report back when there is a result. If CI is green I'll merge, as you asked.
        """))
        state.transcripts[TranscriptKey(threadId: CI.thread, agentId: nil)] = main

        let steps: [(String, String)] = [
            ("Created worktree and branch off origin/main", "git worktree add ../overtake-fix -b fix/emulation-brave origin/main"),
            ("Viewed failing Brave Linux job log", "gh run view 49310139455 --job 151725239079 --log-failed | tail -80"),
            ("Read emulation test file start", "sed -n '1,120p' tests/e2e/emulation.test.ts"),
            ("Viewed other failing job logs", "gh run view 49310139455 --job 151725239096 --log-failed | tail -80"),
            ("Read rest of emulation test", "sed -n '120,260p' tests/e2e/emulation.test.ts"),
            ("Explored extension layout and PR #72 files", "git show --stat d4557dd && ls extension/src"),
            ("Diff stat of emulation PR changes", "git diff --stat d4557dd~1 d4557dd"),
            ("Found emulation/capture code in background", "grep -rn \"setDeviceMetricsOverride\\|captureScreenshot\" extension/src"),
            ("Read debugger manager and lift/stop code", "sed -n '1,200p' extension/src/debugger.ts"),
            ("Read CDP send and screenshotted handlers", "sed -n '200,320p' extension/src/debugger.ts"),
            ("Found screenshot implementation in engine", "grep -rn \"screenshot\" broker/src/engine"),
            ("Read engine screenshot function", "sed -n '40,140p' broker/src/engine/screenshot.ts"),
            ("Inspected CI workflows for Brave and tiers", "cat .github/workflows/e2e.yml"),
            ("Read plan job and e2e steps and harness boot", "sed -n '1,90p' tests/e2e/harness.ts"),
            ("Checked Lima VM state and tools", "limactl list && limactl shell arm64 -- which brave-browser"),
            ("Checked VM browsers and running processes", "limactl shell arm64 -- ps aux | grep -i brave | head"),
        ]
        var sub: [TranscriptMessage] = [m(.user, 690, text: agentPrompt, agent: CI.agentId)]
        for (i, step) in steps.enumerated() {
            sub += bash(Double(680 - i * 4), "ci_s\(i)", step.0, step.1, "ok", agent: CI.agentId)
        }
        sub.append(m(.toolUse, 600, tool: "Bash", id: "ci_s_live",
                     input: ["command": .string("limactl shell arm64 -- bun test tests/e2e/emulation.test.ts"),
                             "description": .string("Running the emulation tests on the arm64 VM")], agent: CI.agentId))
        state.transcripts[TranscriptKey(threadId: CI.thread, agentId: CI.agentId)] = sub
    }

    /// The outside session (`zsh startup profiling`) is still open in Warp: the thread offers "Take over".
    static func addOpenElsewhere(to state: inout DaemonState, now: Date) {
        let id = IDs.zshProfiling
        guard let i = state.threads.firstIndex(where: { $0.id == id }) else { return }
        let since = now.epochMs - 25 * 60_000
        state.threads[i] = state.threads[i].patched(["openElsewhere": .object([
            "app": .string("Warp"), "duplicate": .bool(false), "pid": .number(48213), "pids": .array([.number(48213)]),
            "sessionId": .string("ses_\(id)"), "since": .number(Double(since)), "tty": .string("ttys003"),
            "processes": .array([.object(["pid": .number(48213), "started": .string("Tue Dec 15 00:58:02 2026"),
                                          "sessionId": .string("ses_\(id)")])]),
        ])])
        let session = "ses_\(id)"
        state.transcripts[TranscriptKey(threadId: id, agentId: nil)] = [
            Make.message(.user, uuid: "zsh_1", session: session, agentId: nil, ts: since,
                         text: "zsh takes 1.2 s to start. Find out why."),
            Make.message(.assistantText, uuid: "zsh_2", session: session, agentId: nil, ts: since + 60_000,
                         text: "`zprof` puts 70% of startup in `nvm` and `compinit`. Lazy-loading `nvm` alone brings it to 0.4 s."),
        ]
    }

    /// A terminal tab (login shell in the project folder) with no claude running in it, one whose shell exited,
    /// and states for the exit cards (QA Q6): claude ended with a conversation, claude stopped before one.
    static func addTerminalThread(to state: inout DaemonState, project: String, now: Date) {
        let t = Make.thread(id: "thr_shell", project: project, title: "zsh — undercut", kind: .terminal, status: .idle,
                            createdAt: now.epochMs - 7_200_000, updatedAt: now.epochMs - 1_800_000, branch: "main",
                            cwd: "/Users/me/code/undercut")
        state.threads.append(t.patched(["claudeRunning": .bool(false), "titleSource": .string("job"),
                                        "activeSessionId": nil, "sessionIds": .array([])]))
        let ended = Make.thread(id: "thr_shell_exited", project: project, title: "npm run dev", kind: .terminal,
                                status: .exited, createdAt: now.epochMs - 9_000_000, updatedAt: now.epochMs - 2_400_000,
                                branch: "main", exitCode: 0, cwd: "/Users/me/code/undercut")
        state.threads.append(ended.patched(["claudeRunning": .bool(false), "titleSource": .string("job"),
                                            "activeSessionId": nil, "sessionIds": .array([]),
                                            "lastExit": .object(["what": .string("shell"), "code": .number(0),
                                                                 "at": .number(Double(now.epochMs - 2_400_000))])]))
        if let i = state.threads.firstIndex(where: { $0.id == IDs.hookLatency }) {
            state.threads[i] = state.threads[i].patched([
                "lastExit": .object(["what": .string("claude"), "reason": .string("prompt_input_exit"),
                                     "at": .number(Double(now.epochMs - 7_200_000))]),
                "resumable": .bool(true), "canFork": .bool(true)])
        }
        let noStart = Make.thread(id: "thr_no_start", project: project, title: "Upgrade Bun to 1.3", kind: .task, status: .exited,
                                  createdAt: now.epochMs - 5_500_000, updatedAt: now.epochMs - 5_400_000,
                                  branch: "main", exitCode: 1, cwd: "/Users/me/code/undercut")
        state.threads.append(noStart.patched([
            "lastExit": .object(["what": .string("claude"), "code": .number(1), "reason": .string("API Error: Connection error."),
                                 "at": .number(Double(now.epochMs - 5_400_000))]),
            "resumable": .bool(false), "canFork": .bool(false)]))
    }

    /// A child terminal (decoded from its wire shape: the generated initializer grows with the protocol).
    static func auxTerminal(id: String, thread: String, title: String, cwd: String, command: String?, ports: [Int],
                            createdAt: Int, exited: Bool = false) -> AuxTerminal {
        var o: [String: JSONValue] = ["id": .string(id), "threadId": .string(thread), "title": .string(title),
                                      "cwd": .string(cwd), "ports": .array(ports.map { .number(Double($0)) }),
                                      "createdAt": .number(Double(createdAt))]
        if let command { o["command"] = .string(command) }
        if exited { o["exited"] = .bool(true) }
        return try! JSONValue.object(o).decode(AuxTerminal.self)
    }

    /// Child terminals of the main demo thread: a dev server with a port, a test watcher, a shell that exited.
    static func addAuxTerminals(to state: inout DaemonState, now: Date) {
        let cwd = state.thread(IDs.recovery)?.workingDirectory ?? "/Users/me/code/undercut"
        state.terminals = [
            auxTerminal(id: "trm_dev", thread: IDs.recovery, title: "bun run dev", cwd: cwd, command: "bun run dev",
                        ports: [5173, 47811], createdAt: now.epochMs - 3_600_000),
            auxTerminal(id: "trm_test", thread: IDs.recovery, title: "bun test --watch", cwd: cwd + "/apps/daemon",
                        command: "bun test --watch", ports: [], createdAt: now.epochMs - 1_800_000),
            auxTerminal(id: "trm_scratch", thread: IDs.recovery, title: "zsh — undercut", cwd: cwd, command: nil, ports: [],
                        createdAt: now.epochMs - 600_000, exited: true),
        ]
    }

    /// The daemon rebuilt lost terminals (`-ccxMockRecovery YES`, QA Q7).
    static func recovery(now: Date) -> RecoveryInfo {
        // Decoded from the wire shape (the generated initializers grow with every daemon release).
        let json = """
        {"reason": "tmux_lost", "at": \(now.epochMs - 90_000), "windowsRecreated": 5, "agentsInterrupted": 1,
         "stopped": [{"threadId": "\(IDs.recovery)", "title": "Daemon: tmux recovery", "processes": ["claude"], "wasWorking": true},
                     {"threadId": "thr_shell_exited", "title": "npm run dev", "processes": ["shell"]}],
         "resumable": [{"threadId": "\(IDs.recovery)", "title": "Daemon: tmux recovery", "sessionId": "ses_\(IDs.recovery)", "resumed": true},
                       {"threadId": "\(IDs.iosShell)", "title": "iOS Liquid Glass shell", "sessionId": "ses_\(IDs.iosShell)", "resumed": false}]}
        """
        return try! JSONDecoder().decode(RecoveryInfo.self, from: Data(json.utf8))
    }

    /// 2,000 messages (prose, tool runs, your prompts) for scrolling checks.
    static func addLongThread(to state: inout DaemonState, project: String, now: Date, count: Int = 2000, deepTurns: Bool = false) {
        let nowMs = now.epochMs
        let session = "ses_\(CI.longThread)"
        // The newest of its project, so it leads the list (rows keep their creation order).
        state.threads.append(Make.thread(
            id: CI.longThread, project: project, title: "Long transcript (2k messages)", kind: .task, status: .idle,
            createdAt: nowMs - 120_000, updatedAt: nowMs - 60_000, branch: "main", cwd: "/Users/me/code/undercut"))
        var list: [TranscriptMessage] = []
        list.reserveCapacity(count)
        let paragraphs = [
            "Window naming is already `ccx:<threadId>`, so reconcile can be a set difference between live windows and open threads.",
            "The hook posts within **40 ms** on a warm daemon; the slow path is the first `bun` start after login.\n\n- cache the token\n- reuse the socket\n- skip the health check when the pid file is fresh",
            "Done. The fork tree survives `tmux kill-server`, and opening each tab resumes its latest session.",
        ]
        // As in real work: a page holds a turn or two, folded into a few rows.
        var turn = 0
        while deepTurns, list.count < count {
            let ts = nowMs - (count - list.count) * 20_000
            func add(_ kind: TranscriptMessageKind, _ text: String) {
                list.append(Make.message(kind, uuid: "long_\(list.count)", session: session, agentId: nil, ts: ts, text: text))
            }
            add(.user, turn.isMultiple(of: 3) ? String(repeating: "Look at this again, it is still not what I meant. ", count: 14) : "go on \(turn)")
            for step in 0..<(20 + turn * 7 % 40) {
                let id = "long_tool_\(list.count)"
                if step.isMultiple(of: 6) { add(.assistantText, paragraphs[step % paragraphs.count]) }
                list.append(Make.message(.toolUse, uuid: "long_\(list.count)", session: session, agentId: nil, ts: ts, name: "Bash", toolUseId: id,
                                         input: ["command": .string("bun test --filter step\(step)")]))
                list.append(Make.message(.toolResult, uuid: "long_\(list.count)", session: session, agentId: nil, ts: ts + 1000,
                                         toolUseId: id, content: "42 pass", isError: false))
            }
            add(.assistantText, Array(repeating: paragraphs, count: count - list.count < 130 ? 1 : [30, 1, 60, 1][turn % 4]).joined().joined(separator: "\n\n"))
            turn += 1
        }
        var i = 0
        while list.count < count {
            let ts = nowMs - (count - list.count) * 20_000
            let k = i % 6
            if k == 0 {
                list.append(Make.message(.user, uuid: "long_\(list.count)", session: session, agentId: nil, ts: ts,
                                         text: "Step \(i / 6 + 1): keep going with the next part of the plan."))
            } else if k == 1 || k == 2 {
                let id = "long_tool_\(list.count)"
                list.append(Make.message(.toolUse, uuid: "long_\(list.count)", session: session, agentId: nil, ts: ts,
                                         name: "Bash", toolUseId: id,
                                         input: ["command": .string("bun test apps/daemon --filter step\(i)"),
                                                 "description": .string("Ran the daemon tests for step \(i / 6 + 1)")]))
                list.append(Make.message(.toolResult, uuid: "long_\(list.count)", session: session, agentId: nil,
                                         ts: ts + 1000, toolUseId: id, content: "42 pass\n0 fail", isError: false))
            } else {
                list.append(Make.message(.assistantText, uuid: "long_\(list.count)", session: session, agentId: nil,
                                         ts: ts, text: paragraphs[i % paragraphs.count]))
            }
            i += 1
        }
        state.transcripts[TranscriptKey(threadId: CI.longThread, agentId: nil)] = list
    }
}
