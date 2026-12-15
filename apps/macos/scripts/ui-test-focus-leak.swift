// UI test for the QA P0 focus leak: text typed into ⌘K / ⌘F / a rename field must never reach the shell behind it.
//
// Drives a running Debug build (its automation hooks, App/Automation.swift) with real key events through the app's
// event queue, then reads the terminal screens back. Run it against an isolated daemon only:
//
//   scripts/run-isolated.sh build/DerivedData/Build/Products/Debug/ccx.app &     # finish onboarding, add a project
//   xcrun swift scripts/ui-test-focus-leak.swift [runs] [--activate]              # default 10 runs, app in background
//
// Each run: ⌘⌫ → Esc (cancel the delete sheet) → ⌘K → 1 2 3 → Return → Esc; ⌘F → 1 2 3 → Return → Esc; the same after
// switching tabs and with a split; an inline tab rename cancelled with Esc. After each step no screen may show the
// typed text (or "command not found"), and at the end of every run a command typed normally must reach the shell
// (the keyboard was handed back). Exit code 0 when every run passed.
import Foundation

let runs = CommandLine.arguments.dropFirst().compactMap { Int($0) }.first ?? 10
let dumpPath = NSTemporaryDirectory() + "ccx-focus-dump.json"

func send(_ command: String, wait: Double = 0.35) {
    DistributedNotificationCenter.default().postNotificationName(
        Notification.Name("dev.ccx.mac.automation"), object: command, userInfo: nil, deliverImmediately: true)
    Thread.sleep(forTimeInterval: wait)
}

func state() -> [String: Any] {
    try? FileManager.default.removeItem(atPath: dumpPath)
    send("dump:\(dumpPath)", wait: 0.25)
    for _ in 0..<20 {
        if let d = FileManager.default.contents(atPath: dumpPath),
           let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { return j }
        Thread.sleep(forTimeInterval: 0.1)
    }
    fatalError("the app did not answer `dump` (is a Debug build running?)")
}

func screens(_ s: [String: Any]) -> [String: String] {
    ((s["screens"] as? [String: [String]]) ?? [:]).mapValues { $0.joined(separator: "\n") }
}

var failures: [String] = []

var tested: Set<String> = []

func check(_ name: String, leaked token: String) {
    let s = state()
    for (id, text) in screens(s) where tested.contains(id) {
        // The token, or digits the shell tried to run (a keystroke lost on the way still leaves "13").
        if text.contains(token) || text.range(of: #"command not found: [0-9]+"#, options: .regularExpression) != nil {
            failures.append("\(name): terminal \(id) shows \"\(token)\" or an error:\n\(text.split(separator: "\n").suffix(4).joined(separator: "\n"))")
        }
    }
}

func expect(_ name: String, _ cond: Bool, _ detail: @autoclosure () -> String) {
    if !cond { failures.append("\(name): \(detail())") }
}

// `--activate`: bring the app to the front (events then go through the real queue); default: background routing.
if CommandLine.arguments.contains("--activate") { send("activate", wait: 0.5) } else { send("front", wait: 0.3) }
send("dismiss-sheet")
// Two fresh terminals with no history (tmux brings old history back into view when a pane grows, e.g. on ⌘D), the
// other tabs closed.
guard (state()["activeThread"] as? String)?.isEmpty == false else {
    print("Open a terminal tab first (a project with a shell)."); exit(2)
}
send("new:terminal", wait: 2.5)
let first = (state()["activeThread"] as? String) ?? ""
send("close-other-tabs", wait: 0.5)
send("new:terminal", wait: 2.5)
let second = (state()["activeThread"] as? String) ?? first
send("open-thread:\(first)", wait: 1.0)
tested = [first, second]
var s0 = state()

for run in 1...runs {
    let token = "1\(run % 10)3"   // 113, 123, … (digits only, like the QA run)
    // 1. Cancel a sheet, then the palette.
    send("key-cmd:delete", wait: 0.6)
    s0 = state()
    expect("run \(run) sheet", (s0["sheet"] as? String)?.isEmpty == false, "⌘⌫ did not open the delete sheet")
    send("key-esc", wait: 0.6)
    send("key-cmd:k", wait: 0.6)
    s0 = state()
    expect("run \(run) palette opened", (s0["paletteOpen"] as? Bool) == true, "⌘K did not open the palette")
    send("keys:\(token)", wait: 0.4)
    s0 = state()
    expect("run \(run) palette", (s0["captureFieldText"] as? String) == token,
           "palette field has \"\(s0["captureFieldText"] ?? "")\", first responder \(s0["firstResponder"] ?? "")")
    send("keys:\\r", wait: 0.4)
    send("key-esc", wait: 0.6)
    check("run \(run) palette after sheet", leaked: token)

    // 2. Find.
    send("key-cmd:f", wait: 0.6)
    s0 = state()
    expect("run \(run) find opened", (s0["findOpen"] as? Bool) == true, "⌘F did not open the find bar")
    send("keys:\(token)\\r", wait: 0.5)
    s0 = state()
    expect("run \(run) find", (s0["firstResponder"] as? String)?.hasPrefix("CaptureTextField:find") == true,
           "find field lost the keyboard: \(s0["firstResponder"] ?? "")")
    send("key-esc", wait: 0.6)
    check("run \(run) find", leaked: token)

    // 3. After switching tabs (⌘⇧] / open), palette and find again.
    send("open-thread:\(second)", wait: 0.8)
    send("key-cmd:k", wait: 0.5)
    send("keys:\(token)\\r", wait: 0.4)
    send("key-esc", wait: 0.5)
    send("key-cmd:f", wait: 0.5)
    send("keys:\(token)\\r", wait: 0.4)
    send("key-esc", wait: 0.5)
    check("run \(run) after switching tabs", leaked: token)

    // 4. Split (⌘D), then the palette and find in the split.
    send("open-thread:\(first)", wait: 0.8)
    send("key-cmd:d", wait: 1.0)
    send("key-cmd:k", wait: 0.5)
    send("keys:\(token)\\r", wait: 0.4)
    send("key-esc", wait: 0.5)
    send("key-cmd:f", wait: 0.5)
    send("keys:\(token)\\r", wait: 0.4)
    send("key-esc", wait: 0.5)
    send("key-cmd:d", wait: 0.8)
    check("run \(run) split", leaked: token)

    // 5. Inline tab rename cancelled with Esc.
    send("rename-tab", wait: 0.6)
    send("keys:\(token)", wait: 0.3)
    send("key-esc", wait: 0.6)
    check("run \(run) tab rename", leaked: token)

    // 6. The keyboard came back: a command typed now reaches the shell (the marker survives a lost keystroke).
    let marker = "ok\(run)z"
    send("keys:echo \(marker)\\r", wait: 1.0)
    s0 = state()
    let active = (s0["activeThread"] as? String) ?? first
    let shown = screens(s0)[active] ?? ""
    expect("run \(run) focus restored", shown.contains(marker),
           "typing after the overlays did not reach the shell (first responder \(s0["firstResponder"] ?? ""))")
    send("type:clear; tmux clear-history\\r", wait: 0.5)
    send("open-thread:\(first)", wait: 0.6)
    print("run \(run): \(failures.isEmpty ? "ok" : "\(failures.count) failure(s) so far")")
}

if failures.isEmpty {
    print("PASS: \(runs) runs, nothing typed into an overlay reached a terminal; the keyboard came back every time.")
    exit(0)
}
print("FAIL:\n" + failures.joined(separator: "\n"))
exit(1)
