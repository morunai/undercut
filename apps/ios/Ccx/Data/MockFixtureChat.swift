import Foundation

/// A thread whose chat has every kind of row, for screenshots and UI tests (`-ccxMockChat`). Invented content only (SPEC §10).
extension MockFixture {
    static let rowsThread = "thr_rows"

    /// `waitsFor`: "rows" for nothing, "working" while Claude works, else the request or dialog on the card.
    static func addChatRows(to state: inout DaemonState, waitsFor: String, now: Date) {
        let id = rowsThread, session = "ses_\(rowsThread)", root = "/Users/me/code/shop"
        func ago(_ s: TimeInterval) -> Int { now.epochMs - Int(s * 1000) }
        var n = 0
        func m(_ kind: TranscriptMessageKind, _ at: TimeInterval, text: String? = nil, tool: String? = nil, id: String? = nil,
               input: [String: JSONValue]? = nil, content: String? = nil, failed: Bool? = nil,
               _ more: [String: JSONValue?] = [:]) -> TranscriptMessage {
            n += 1
            let message = Make.message(kind, uuid: "rows_\(n)", session: session, agentId: nil, ts: ago(at), text: text, name: tool,
                                       toolUseId: id, input: input, content: content, isError: failed)
            return more.isEmpty ? message : message.patched(more)
        }
        func call(_ at: TimeInterval, _ tool: String, _ input: [String: JSONValue], _ output: String, failed: Bool = false,
                  _ more: [String: JSONValue?] = [:]) -> [TranscriptMessage] {
            let use = "rows_call_\(n)"
            return [m(.toolUse, at, tool: tool, id: use, input: input), m(.toolResult, at - 1, id: use, content: output, failed: failed, more)]
        }
        let testLog = (1...210).map { "\u{1B}[32m✓\u{1B}[0m cart total \($0) adds up" }.joined(separator: "\n")
            + "\n✗ cart total with two coupons\n  expected 1800, got 2000\n\n210 pass, 1 fail\n"
        let old = """
        export function total(cart: Cart) {
          let sum = 0
          for (const line of cart.lines) {
            sum += line.price * line.count
          }
          const coupon = cart.coupons[0]
          if (coupon) sum -= coupon.amount
          return sum
        }
        """
        let new = old.replacingOccurrences(of: "  const coupon = cart.coupons[0]\n  if (coupon) sum -= coupon.amount\n",
                                           with: "  for (const coupon of cart.coupons) {\n    sum -= coupon.amount\n  }\n")
        let edit: [String: JSONValue] = ["file_path": .string("\(root)/src/checkout/cart.ts"), "old_string": .string(old), "new_string": .string(new)]
        let plan = "# Move coupons to the server\n\n1. Add `POST /coupons/check` to the **api**.\n2. Call it from `cart.ts` and keep the old sum as a fallback.\n3. Delete the client-side table once the numbers agree for a week.\n\n"
            + (1...12).map { "- Check the \($0). page that shows a total, on a phone and on a desktop" }.joined(separator: "\n")

        var chat: [TranscriptMessage] = [
            m(.user, 9000, text: "Two coupons on one cart only take off the first. Here is what the shop's log says:\n\n"
                + (1...40).map { "12:04:\(10 + $0) checkout cart=\(4000 + $0) coupons=2 total=2000 expected=1800" }.joined(separator: "\n")),
            m(.thinking, 8990, text: "**Only the first coupon is read.** The rest of the list is ignored."),
        ]
        chat += call(8980, "Read", ["file_path": .string("\(root)/src/checkout/cart.ts")], old)
        chat.append(m(.assistantText, 8970, text: "`total` only looks at the first coupon. Fixing it and running the tests."))
        chat += call(8960, "Edit", edit, "The file has been updated.")
        chat += call(8950, "Bash", ["command": .string("bun test cart"), "description": .string("Ran the cart tests")], testLog, failed: true)
        chat += [
            m(.assistantText, 8748, text: "Both coupons count now. It is in [cart.ts](src/checkout/cart.ts#L6):\n\n```ts\nfor (const coupon of cart.coupons) {\n  sum -= coupon.amount // every coupon, in the order they were added to the cart\n}\n```\n\nTo check it yourself:\n\n```bash\nbun test cart --coverage\n```"),
            m(.compactBoundary, 8000, ["preTokens": .number(162_000), "postTokens": .number(18_000),
                                       "summary": .string("The cart total **counts every coupon** now.")]),
            m(.user, 3000, text: "Same on the phone, see the photos\n\n" + (1...5).map { "/Users/me/.ccx/uploads/\(id)/\($0)/Photo\($0).jpg" }.joined(separator: "\n")),
            m(.assistantText, 2990, text: "That page has its own sum. I'd rather move it to the server:"),
        ]
        chat += call(2980, "ExitPlanMode", ["plan": .string(plan)], "User has approved your plan.")
        chat.append(m(.user, 1500, text: "go ahead"))
        chat += call(1490, "Edit", edit, "The file has been updated.")
        chat += call(1480, "SendUserFile", ["files": .array([.string("\(root)/report.pdf")])], "sent")
        chat += [
            m(.system, 1470, text: "API Error: 529 the service is overloaded. Try again in a moment.", ["subtype": .string("api_error")]),
            m(.user, 700, text: "and now?"),
            m(.assistantText, 690, text: "Working on the endpoint. Where each page stands:\n\n| Page | Sum today | After the change | Risk |\n| --- | --- | --- | --- |\n| Cart | In the browser | From the server, with the old sum as a fallback | Low |\n| Checkout | In the browser | From the server | Medium, it takes the payment |\n| Receipt | From the server | Unchanged | None |"),
            m(.system, 680, text: "You've reached your usage limit. It resets at 04:00.", ["subtype": .string("api_error")]),
        ]
        state.transcripts[TranscriptKey(threadId: id, agentId: nil)] = chat

        let requests: [String: (tool: String, input: [String: JSONValue])] = [
            "question": ("AskUserQuestion", ["questions": .array([.object([
                "question": .string("How should an expired coupon behave?"), "header": .string("Coupons"),
                "options": .array([
                    .object(["label": .string("Remove it"), "description": .string("The total changes, with a note")]),
                    .object(["label": .string("Keep it until checkout"), "description": .string("The server says no at the end")]),
                ])]), .object([
                "question": .string("Which carts should be fixed now?"), "header": .string("Carts"), "multiSelect": .bool(true),
                "options": .array([
                    .object(["label": .string("Open carts"), "description": .string("Changed in the last 30 days")]),
                    .object(["label": .string("Guest carts")]),
                    .object(["label": .string("Archived carts"), "description": .string("Slow, about 2 million rows")]),
                ])])])]),
            "edit": ("Edit", edit),
            "command": ("Bash", ["command": .string((1...24).map { "psql shop -c 'update carts_\($0) set total = null'" }.joined(separator: "\n")),
                                 "description": .string("Clear the cached totals"), "dangerouslyDisableSandbox": .bool(true)]),
            "expired": ("Bash", ["command": .string("bun run deploy")]),
            "plan": ("ExitPlanMode", ["plan": .string(plan)]),
        ]
        var thread = Make.thread(id: id, project: IDs.undercut, title: "Coupons on the cart", kind: .task, status: .idle,
                                 createdAt: ago(9000), updatedAt: ago(1), branch: "fix/coupons", cwd: root)
        if let request = requests[waitsFor] {
            state.permissions.append(Make.permission(id: "prm_rows", thread: id, tool: request.tool, input: request.input, summary: request.tool,
                                                     createdAt: ago(waitsFor == "expired" ? 600 : 20)))
        }
        if waitsFor == "trust" { thread = thread.patched(["awaitingTrust": .bool(true)]) }
        if waitsFor != "rows" { thread = thread.patched(["status": .string(waitsFor == "working" ? "working" : "needs_input")]) }
        state.threads.append(thread)
        state.statuslines[id] = Make.statusline(id, model: "Opus 5.6", ctx: 57, h5: 31, d7: 12, cost: 1.2, updatedAt: ago(5))
        state.pullRequests[id] = [PullRequest(branch: "fix/coupons", checks: .passed, number: 128, repository: "acme/shop",
                                              state: .pullRequestStateOpen, title: "Count every coupon", url: "https://github.com/acme/shop/pull/128")]
    }
}
