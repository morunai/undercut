import Foundation

/// A workspace project organised in groups (api-changes §10), shaped like the sidebar mockups in docs/design/sidebar:
/// "Auth renew" (open), "Bugs on staging" (collapsed, with a thread waiting for an Edit), "Sprint 47", threads in no group,
/// and a Done bucket. Invented content only (SPEC §10). Added with `-ccxMockAcme YES`.
extension MockFixture {
    enum Acme {
        static let project = "prj_acme"
        static let auth = "grp_auth_renew"
        static let bug = "grp_bug_stg"
        static let sprint = "grp_sprint_47"

        static let unifyLogin = "thr_sk_1280"
        static let sessionCookie = "thr_sk_1280_cookie"
        static let tokenRotation = "thr_sk_1291"
        static let authTests = "thr_sk_auth_tests"
        static let embedDialog = "thr_sk_1400"
        static let redirectLoop = "thr_sk_1395"
        static let cors = "thr_sk_1388"
        static let bannerOverlap = "thr_sk_1379"
        static let timezone = "thr_sk_1297"
        static let csvExport = "thr_sk_1302"
        static let cancelCopy = "thr_sk_1288"
        static let devServer = "thr_sk_dev"
        static let firebaseRules = "thr_sk_scratch"

        static let embedPermission = "prm_sk_edit"
        static let rotationPermission = "prm_sk_bash"
    }

    static func addAcme(to state: inout DaemonState, now: Date) {
        typealias S = Acme
        let nowMs = now.epochMs
        func ago(_ s: TimeInterval) -> Int { nowMs - Int(s * 1000) }
        let root = "/Users/me/work/acme-ws"

        state.projects.append(Project.make(createdAt: ago(86400 * 60), id: S.project, kind: .workspace, name: "acme-ws",
                                      pinned: false, repoPath: root))
        func group(_ id: String, _ name: String, _ color: ThreadGroupColor, _ order: Int, collapsed: Bool) -> ThreadGroup {
            ThreadGroup(collapsed: collapsed, color: color, createdAt: ago(86400 * Double(10 - order)), id: id, name: name,
                        order: order, projectID: S.project)
        }
        state.groups += [
            group(S.auth, "Auth renew", .violet, 0, collapsed: false),
            group(S.bug, "Bugs on staging", .pink, 1, collapsed: true),
            group(S.sprint, "Sprint 47", .teal, 2, collapsed: false),
        ]

        func thread(_ id: String, _ title: String, _ status: ThreadStatus, updated: TimeInterval, group: String?,
                    kind: ThreadKind = .issue, parent: String? = nil, ports: [Int]? = nil, exitCode: Int? = nil) -> CcxThread {
            Make.thread(id: id, project: S.project, title: title, kind: kind, status: status, createdAt: ago(updated + 7200),
                        updatedAt: ago(updated), parent: parent, forkIndex: parent.map { _ in 8 }, branch: nil,
                        exitCode: exitCode, cwd: root, groupId: group, ports: ports)
        }
        func terminal(_ t: CcxThread) -> CcxThread {
            t.patched(["claudeRunning": .bool(false), "titleSource": .string("job"), "activeSessionId": nil,
                       "sessionIds": .array([]), "canFork": .bool(false)])
        }

        var threads = [
            thread(S.unifyLogin, "TKT-1280 unify checkout login", .working, updated: 4, group: S.auth),
            thread(S.sessionCookie, "try session cookie", .idle, updated: 480, group: S.auth, kind: .fork, parent: S.unifyLogin),
            thread(S.tokenRotation, "TKT-1291 refresh token rotation", .needsInput, updated: 75, group: S.auth),
            terminal(thread(S.authTests, "auth-api tests", .idle, updated: 60, group: S.auth, kind: .terminal)),

            thread(S.embedDialog, "1400 web-embed dialog STG", .needsInput, updated: 40, group: S.bug),
            thread(S.redirectLoop, "1395 STG login redirect loop", .working, updated: 9, group: S.bug),
            thread(S.cors, "1388 STG CORS on /v2/session", .working, updated: 22, group: S.bug),
            thread(S.bannerOverlap, "1379 STG cookie banner overlap", .idle, updated: 3600, group: S.bug),

            thread(S.timezone, "TKT-1297 firestore timezone", .working, updated: 3, group: S.sprint, ports: [9099]),
            thread(S.csvExport, "TKT-1302 orders CSV export", .idle, updated: 720, group: S.sprint)
                .patched(["unread": .object(["at": .number(Double(ago(720))), "text": .string("The export is ready to review.")])]),
            thread(S.cancelCopy, "TKT-1288 cancel-flow copy", .exited, updated: 3900, group: S.sprint, exitCode: 0),

            terminal(thread(S.devServer, "dev server", .idle, updated: 300, group: nil, kind: .terminal, ports: [5173])),
            thread(S.firebaseRules, "scratch: firebase rules", .failed, updated: 1500, group: nil),
        ]
        let done: [(String, String?, TimeInterval)] = [
            ("TKT-1270 passkey copy tweaks", S.auth, 86400),
            ("1361 STG image 404s", S.bug, 90000),
            ("TKT-1265 delivery date picker", S.sprint, 2 * 86400),
            ("TKT-1259 analytics events", nil, 3 * 86400),
            ("TKT-1250 upgrade firebase-admin", nil, 4 * 86400),
            ("Release notes 2.13", nil, 6 * 86400),
        ]
        for (i, d) in done.enumerated() {
            threads.append(thread("thr_sk_done_\(i)", d.0, .done, updated: d.2, group: d.1))
        }
        state.threads += threads

        state.sessions += threads.filter { $0.kind != .terminal }.map { t in
            Session(agent: nil, cwd: root, endedAt: nil, endReason: nil, forkPointMessageUUID: t.forkPointMessageUUID, handoffFrom: nil, hasMessages: true,
                    id: t.activeSessionID ?? "ses_\(t.id)", parentCandidates: nil,
                    parentSessionID: t.parentThreadID.map { "ses_\($0)" }, parentVia: t.parentThreadID.map { _ in .fork },
                    source: t.kind == .fork ? .fork : .startup, startedAt: t.createdAt, threadID: t.id,
                    transcriptPath: "/Users/me/.claude/projects/acme-ws/\(t.id).jsonl")
        }

        func activity(_ thread: String, _ verb: String, _ glyph: String, started: TimeInterval, tokens: Int) -> ThreadActivity {
            ThreadActivity(elapsedSEC: Int(started), glyph: glyph, startedAt: ago(started), state: .working,
                           text: "\(glyph) \(verb)… (\(Int(started))s · ↓ \(tokens) tokens · esc to interrupt)",
                           threadID: thread, tokens: tokens, tokensDirection: .down, updatedAt: ago(1), verb: verb)
        }
        for a in [
            activity(S.unifyLogin, "Refactoring", "✻", started: 134, tokens: 4200),
            activity(S.redirectLoop, "Investigating", "✶", started: 312, tokens: 9100),
            activity(S.cors, "Testing", "✢", started: 41, tokens: 800),
            activity(S.timezone, "Cogitating", "✻", started: 48, tokens: 1300),
        ] { state.activities[a.threadID] = a }

        func pullRequest(_ number: Int, _ repo: String, _ branch: String, _ title: String, _ prState: PullRequestState,
                         _ checks: PullRequestChecks?) -> PullRequest {
            PullRequest(branch: branch, checks: checks, number: number, repository: "acme/\(repo)", state: prState, title: title,
                        url: "https://github.com/acme/\(repo)/pull/\(number)")
        }
        state.pullRequests = [
            S.unifyLogin: [pullRequest(412, "web", "tkt-1280-unify-login", "One checkout login", .pullRequestStateOpen, .running),
                           pullRequest(88, "auth-api", "tkt-1280-unify-login", "Accept the checkout session", .draft, .passed)],
            S.csvExport: [pullRequest(407, "web", "tkt-1302-csv", "Export orders as CSV", .pullRequestStateOpen, .passed)],
            S.bannerOverlap: [pullRequest(398, "web", "1379-banner", "Keep the cookie banner clear of the footer", .merged, .passed)],
        ]

        let editInput: [String: JSONValue] = [
            "file_path": .string("\(root)/web-embed/src/components/CheckoutDialog.tsx"),
            "old_string": .string("window.top.location.href = loginUrl"),
            "new_string": .string("window.open(loginUrl, \"_blank\", \"noopener\")"),
        ]
        let bashInput: [String: JSONValue] = [
            "command": .string("pnpm db:migrate --env stg"),
            "description": .string("Run the token-rotation migration on staging"),
        ]
        state.permissions += [
            Make.permission(id: S.embedPermission, thread: S.embedDialog, tool: "Edit", input: editInput,
                            summary: "web-embed/src/components/CheckoutDialog.tsx", createdAt: ago(40)),
            Make.permission(id: S.rotationPermission, thread: S.tokenRotation, tool: "Bash", input: bashInput,
                            summary: "pnpm db:migrate --env stg", createdAt: ago(75)),
        ]

        var n = 0
        func m(_ thread: String, _ kind: TranscriptMessageKind, _ at: TimeInterval, text: String? = nil, tool: String? = nil,
               id: String? = nil, input: [String: JSONValue]? = nil, content: String? = nil) -> TranscriptMessage {
            n += 1
            return Make.message(kind, uuid: "sk_\(thread)_\(n)", session: "ses_\(thread)", agentId: nil, ts: ago(at), text: text,
                                name: tool, toolUseId: id, input: input, content: content, isError: kind == .toolResult ? false : nil)
        }
        state.transcripts[TranscriptKey(threadId: S.embedDialog, agentId: nil)] = [
            m(S.embedDialog, .user, 400, text: "On STG the web-embed checkout dialog sends people to the login page inside the iframe. Fix it so login opens outside the embed."),
            m(S.embedDialog, .toolUse, 380, tool: "Grep", id: "sk_g1",
              input: ["pattern": .string("loginUrl"), "path": .string("\(root)/web-embed/src")]),
            m(S.embedDialog, .toolResult, 378, id: "sk_g1", content: "web-embed/src/components/CheckoutDialog.tsx:88:    window.top.location.href = loginUrl"),
            m(S.embedDialog, .assistantText, 300, text: "The dialog navigates `window.top`, which the host sites block from a sandboxed iframe, so the redirect lands inside the embed. Opening the login in a new tab keeps the cart state and works with their sandbox flags."),
            m(S.embedDialog, .toolUse, 40, tool: "Edit", id: "sk_e1", input: editInput),
        ]
    }
}
