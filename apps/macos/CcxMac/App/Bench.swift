#if DEBUG
import AppKit

/// Performance scenarios for scripts/bench.ts, in an isolated app only. Each one does something people do (scroll, type,
/// switch tabs) and prints what it cost as one "BENCH {json}" line:
///
/// - `cpu`: main-thread CPU, percent of the time it took (not the wall clock: other programs do not count).
/// - `all`: CPU of every thread of the app: what the main thread hands to others (drawing, the socket) counts here.
/// - `layouts`: layouts of SwiftUI hosting views a second. Text that scrolls in a terminal needs none. This one is the
///   same on every Mac, and catches what a small test window is too fast to show.
/// - `dropped`: screen refreshes the main thread missed, percent; `worst`: the longest it was away, in milliseconds.
/// - `memory`: the app's footprint in MB.
/// - `work`: million instructions a second, all threads of the app: hardly depends on what else the Mac does, so small
///   differences show here.
/// - `wakeups`: how often the app woke an idle processor, a second.
@MainActor
enum Bench {
    struct Plan: Decodable {
        /// A full-screen program that scrolls by itself, as Claude Code does.
        let screen: String
        /// A shell with a long history.
        let shell: String
        /// A program that updates a status line all the time.
        let stream: String
        let chat: String
        let others: [String]
        /// Tabs opened and closed before "after use".
        let churn: Int
        /// Only the scenarios with this in their name.
        var only: String?
        /// Also print who asked for the layouts.
        var why: Bool?
    }

    private static var only: String?

    private static var running = false

    static func run(plan path: String, model: AppModel) {
        guard !running, let data = FileManager.default.contents(atPath: path),
              let plan = try? JSONDecoder().decode(Plan.self, from: data) else { return }
        running = true
        only = plan.only
        LayoutCounter.asksWhy = plan.why == true
        Task {
            await scenarios(plan, model)
            print("BENCH done")
            fflush(stdout)
            running = false
        }
    }

    private static func scenarios(_ plan: Plan, _ model: AppModel) async {
        func show(_ id: String) async {
            model.open(.thread(id))
            await pause(1.2)
        }
        func terminal(_ id: String) -> CcxTerminalView? { model.terminals.existing(.thread(id))?.view }
        func working(_ on: Bool) {
            for id in plan.others.prefix(8) { Automation.run("fake-thread:\(id):status=\"\(on ? "working" : "idle")\"", model: model) }
        }

        await show(plan.screen)
        await measure("idle", refreshes: false) { await pause(4) }
        guard let screen = terminal(plan.screen) else { return print("BENCH failed: no terminal") }
        await measure("scroll a program") { await flick(screen) }
        working(true)
        await pause(1)
        await measure("8 threads working", refreshes: false) { await pause(4) }
        await measure("scroll, 8 threads working") { await flick(screen) }
        let batches = burst(plan, model)
        if batches.joined().count != 960 { print("BENCH failed: the burst has \(batches.joined().count) events") }
        await measure("a burst of updates") {
            for events in batches {
                model.store.apply(batch: events)
                await pause(0.05)
            }
        }
        for id in plan.others.prefix(8) + [plan.screen] { model.store.apply(.threadActivity(threadId: id, activity: nil)) }
        working(false)
        // The thread on screen worked and is done: nothing on screen changes any more.
        for change in ["claudeRunning=true", "status=\"working\"", "status=\"idle\""] {
            Automation.run("fake-thread:\(plan.screen):\(change)", model: model)
            await pause(1.2)
        }
        await measure("idle after a turn", refreshes: false) { await pause(4) }

        await show(plan.stream)
        await measure("a program that keeps printing") { await pause(2) }

        await show(plan.shell)
        if let shell = terminal(plan.shell) {
            await measure("scroll a shell's history") { await flick(shell) }
            model.jumpToLive()
            await pause(0.5)
            await measure("typing") {
                for _ in 0..<40 {
                    shell.send(txt: "a")
                    await pause(0.04)
                }
            }
            shell.send(txt: "\u{15}")
        }

        if let sidebar = scrollView(in: shellWindow(screen, model), leftmost: true) {
            await measure("scroll the sidebar") { await flick(sidebar) }
        }
        let tabs = [plan.screen, plan.shell, plan.stream] + plan.others.prefix(5)
        for id in tabs { model.open(.thread(id)); await pause(0.4) }
        await measure("switch tabs") {
            for i in 0..<24 {
                model.open(.thread(tabs[i % tabs.count]))
                await pause(0.1)
            }
        }

        await show(plan.chat)
        if let thread = model.store.thread(plan.chat), thread.canShowChat {
            model.showChat(thread)
            await pause(1)
            for _ in 0..<40 { Automation.run("fake-transcript:\(plan.chat)", model: model) }
            await pause(2.5)
            await measure("a chat at rest") { await pause(2) }
            if let chat = scrollView(in: shellWindow(screen, model), leftmost: false) {
                await measure("scroll a chat") { await flick(chat) }
                await measure("read a chat") { await flick(chat, points: 1200) }
                await measure("a chat, notch by notch") {
                    for i in 0..<24 {
                        wheel(chat, by: i < 12 ? 60 : -60)
                        await pause(0.15)
                    }
                }
            }
            await measure("open a chat") {
                for _ in 0..<5 {
                    model.showTerminal(plan.chat)
                    await pause(0.2)
                    model.showChat(thread)
                    await pause(0.6)
                }
            }
            await measure("a reply streams into a chat") { await stream(into: thread, model) }
        }

        // Weak: what is still there once the tabs are closed is a leak.
        let sessions = NSHashTable<TerminalSession>.weakObjects(), views = NSHashTable<CcxTerminalView>.weakObjects()
        for i in 0..<plan.churn {
            model.open(.thread(plan.others[i % plan.others.count]))
            await pause(0.05)
            for s in model.terminals.all { sessions.add(s); views.add(s.view) }
            if i % 10 == 9 { model.closeOtherTabs(.thread(plan.others[i % plan.others.count])) }
        }
        await show(plan.screen)
        model.closeOtherTabs(.thread(plan.screen))
        await pause(1.5)
        if plan.churn > 0 {
            print("BENCH open terminals: \(model.terminals.all.count), in memory: \(sessions.allObjects.count) sessions, \(views.allObjects.count) views")
        }
        if let screen = terminal(plan.screen) {
            await measure("scroll a program, after use") { await flick(screen) }
        }
    }

    /// A reply as the daemon sends it while Claude writes: whole lines, 20 a second.
    private static func stream(into thread: CcxThread, _ model: AppModel) async {
        for part in 0..<60 {
            let text = switch part % 10 {
            case 0: "## Step \(part / 10 + 1)\n\n"
            case 6: "```swift\nlet total = items.map(\\.price).reduce(0, +)\n"
            case 7: "return total\n```\n\n"
            case 8: "- The **cart** keeps what was in it.\n"
            case 9: "- A payment that times out is tried again.\n\n"
            default: "The total reads every item once, and keeps `rounding` until all rows of the cart add up again.\n"
            }
            model.store.apply(.transcriptPartial(LivePart(threadId: thread.id, sessionId: thread.activeSessionID ?? "demo", messageId: "bench",
                                                          part: part, text: text, isFinal: false)))
            await pause(0.05)
        }
    }

    /// What the daemon sends while eight threads and the one on screen work hard: 60 batches, each with a tool call, the
    /// turn's clock and tokens, a statusline and the thread itself, of four of them.
    private static func burst(_ plan: Plan, _ model: AppModel) -> [[MacEvent]] {
        let threads = Array(plan.others.prefix(8)) + [plan.screen]
        func data(_ json: Any) -> Data { (try? JSONSerialization.data(withJSONObject: json)) ?? Data() }
        let held = threads.map { id in
            model.store.thread(id).flatMap { try? JSONSerialization.jsonObject(with: JSONEncoder().encode($0)) as? [String: Any] } ?? [:]
        }
        let started = Date().epochMs
        return (0..<60).map { i in
            (0..<4).flatMap { k -> [MacEvent] in
                let n = (i + k) % threads.count, id = threads[n], now = started + i * 50
                let thread = try? WireCompat.decodeThread(held[n].merging(["updatedAt": now, "status": "working"]) { $1 })
                let activity = try? JSONDecoder().decode(ThreadActivity.self, from: data(
                    ["threadId": id, "state": "working", "verb": "Brewing", "text": "", "startedAt": started, "elapsedSec": i / 20,
                     "tokens": 100 * i, "tokensDirection": "down", "updatedAt": now]))
                let line = try? JSONDecoder().decode(Statusline.self, from: data(
                    ["threadId": id, "model": "Model", "contextPct": 20 + i / 4, "updatedAt": now, "raw": [String: String]()]))
                let call = try? JSONDecoder().decode([TranscriptMessage].self, from: data(
                    [["kind": "tool_use", "name": "Read", "toolUseId": "\(i)-\(k)", "uuid": "\(i)-\(k)", "sessionId": "s", "ts": now,
                      "input": ["file_path": "/shop/file\(i / 3).ts"]]]))
                return [thread.map { .threadUpserted($0) }, activity.map { .threadActivity(threadId: id, activity: $0) },
                        line.map { .statusline($0) }, call.map { .transcriptAppended(threadId: id, agentId: nil, messages: $0) }]
                    .compactMap { $0.map(MacEvent.daemon) }
            }
        }
    }

    private static func pause(_ seconds: Double) async { try? await Task.sleep(for: .seconds(seconds)) }

    private static func shellWindow(_ view: NSView, _ model: AppModel) -> NSWindow? {
        view.window ?? model.terminals.all.lazy.compactMap(\.view.window).first ?? NSApp.windows.first { $0.isVisible && $0.frame.width > 600 }
    }

    /// The sidebar's list (leftmost), or the largest other one: the chat.
    private static func scrollView(in window: NSWindow?, leftmost: Bool) -> NSScrollView? {
        guard let root = window?.contentView else { return nil }
        var found: [NSScrollView] = []
        func walk(_ v: NSView) {
            if let s = v as? NSScrollView, !s.isHiddenOrHasHiddenAncestor, s.frame.height > 200 { found.append(s) }
            v.subviews.forEach(walk)
        }
        walk(root)
        func x(_ v: NSView) -> CGFloat { v.convert(v.bounds, to: nil).minX }
        return leftmost ? found.min { x($0) < x($1) } : found.filter { x($0) > 150 }.max { $0.frame.width < $1.frame.width }
    }

    // MARK: A flick

    /// A trackpad flick back and one forth: 120 events a second each, slowing down.
    private static func flick(_ view: NSView, points: Double = 6000) async {
        for direction in [1.0, -1.0] {
            let shape = (0..<120).map { pow(0.97, Double($0)) }
            let sum = shape.reduce(0, +)
            await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                var step = 0
                let timer = Timer(timeInterval: 1.0 / 120, repeats: true) { timer in
                    let finished = MainActor.assumeIsolated {
                        guard step < shape.count else { return true }
                        wheel(view, by: direction * shape[step] / sum * points)
                        step += 1
                        return false
                    }
                    guard finished else { return }
                    timer.invalidate()
                    done.resume()
                }
                RunLoop.main.add(timer, forMode: .common)
            }
        }
    }

    private static func wheel(_ view: NSView, by delta: Double) {
        guard let window = view.window, let screen = NSScreen.screens.first,
              let cg = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: Int32(delta.rounded()),
                               wheel2: 0, wheel3: 0) else { return }
        let p = window.convertPoint(toScreen: view.convert(NSPoint(x: view.bounds.midX, y: view.bounds.midY), to: nil))
        cg.location = CGPoint(x: p.x, y: screen.frame.maxY - p.y)
        // The window's number (no public name): without it the event belongs to no window.
        if let field = CGEventField(rawValue: 51) { cg.setIntegerValueField(field, value: Int64(window.windowNumber)) }
        guard let event = NSEvent(cgEvent: cg) else { return }
        // `sendEvent` drops it in a window that takes no mouse (DebugLaunch): look for the view under it as AppKit does,
        // which costs too, then hand it over. A table in a chat gets it first.
        let hit = window.contentView?.superview?.hitTest(view.convert(NSPoint(x: view.bounds.midX, y: view.bounds.midY), to: nil))
        (hit?.isDescendant(of: view) == true ? hit : view)?.scrollWheel(with: event)
    }

    // MARK: Measuring

    /// `refreshes`: follow the screen's; not at rest, where that itself is most of what the app does.
    private static func measure(_ name: String, refreshes follow: Bool = true, _ work: () async -> Void) async {
        if let only, !name.contains(only) { return }
        LayoutCounter.install()
        LayoutCounter.reasons = [:]
        LayoutCounter.views = [:]
        print("BENCH start \(name)")
        fflush(stdout)
        let refreshes = follow ? Refreshes() : nil
        let layouts = LayoutCounter.count
        let cpu = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
        let all = clock_gettime_nsec_np(CLOCK_PROCESS_CPUTIME_ID)
        let before = usage()
        let began = CACurrentMediaTime()
        await work()
        let time = CACurrentMediaTime() - began
        let used = Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - cpu) / 1e9
        let usedAll = Double(clock_gettime_nsec_np(CLOCK_PROCESS_CPUTIME_ID) - all) / 1e9
        let (dropped, worst) = refreshes.stop()
        let after = usage()
        let (dropped, worst) = refreshes?.stop() ?? (0, 0)
        let result: [String: Any] = ["name": name, "cpu": round(used / time * 1000) / 10,
                                     "all": round(usedAll / time * 1000) / 10,
                                     "layouts": round(Double(LayoutCounter.count - layouts) / time * 10) / 10,
                                     "dropped": round(dropped * 1000) / 10, "worst": round(worst * 10000) / 10, "memory": footprint(),
                                     "work": round(Double(after.instructions - before.instructions) / time / 1e5) / 10,
                                     "wakeups": round(Double(after.wakeups - before.wakeups) / time * 10) / 10]
        if let data = try? JSONSerialization.data(withJSONObject: result, options: .sortedKeys) {
            print("BENCH " + String(decoding: data, as: UTF8.self))
            for (view, n) in LayoutCounter.views.sorted(by: { $0.value > $1.value }).prefix(8) { print("LAID OUT \(n) times: \(view)") }
            for (stack, n) in LayoutCounter.reasons.sorted(by: { $0.value > $1.value }).prefix(8) {
                print("WHY \(name): \(n) times\n\(stack)")
            }
            fflush(stdout)
        }
    }

    private static func usage() -> (instructions: UInt64, wakeups: UInt64) {
        var info = rusage_info_v4()
        let ok = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(getpid(), RUSAGE_INFO_V4, $0) }
        }
        return ok == 0 ? (info.ri_instructions, info.ri_interrupt_wkups) : (0, 0)
    }

    private static func footprint() -> Int {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
        }
        return kr == KERN_SUCCESS ? Int(info.phys_footprint / 1_048_576) : 0
    }

    private final class Refreshes: NSObject {
        private var link: CADisplayLink?
        private var last: Double?
        private var seen = 0, missed = 0
        private var worst = 0.0

        override init() {
            super.init()
            link = NSScreen.main?.displayLink(target: self, selector: #selector(tick))
            link?.add(to: .main, forMode: .common)
        }

        @objc private func tick(_ link: CADisplayLink) {
            if let last {
                let gap = link.timestamp - last
                let frame = max(link.duration, 0.001)
                missed += max(0, Int((gap / frame).rounded()) - 1)
                worst = max(worst, gap)
            }
            seen += 1
            last = link.timestamp
        }

        func stop() -> (dropped: Double, worst: Double) {
            link?.invalidate()
            return (Double(missed) / Double(max(1, seen + missed)), worst)
        }
    }
}

/// Counts how often SwiftUI's hosting views are laid out.
@MainActor
private enum LayoutCounter {
    static var count = 0
    static var asksWhy = false
    /// Stack traces of what marked a hosting view for layout.
    static var reasons: [String: Int] = [:]
    /// Layouts of each hosting view, by its type and size.
    static var views: [String: Int] = [:]
    private static var counted: [AnyClass] = []

    /// The hosting views on screen now. Each is a class of its own (the type of its root view), and none calls
    /// `NSView.layout`, so every class is counted by itself.
    static func install() {
        var classes: [AnyClass] = []
        func walk(_ view: NSView) {
            let type: AnyClass = type(of: view)
            // Also a subclass of ours, whatever its name.
            let isHosting = sequence(first: type, next: { class_getSuperclass($0) }).contains { String(describing: $0).hasPrefix("NSHostingView") }
            if isHosting, !classes.contains(where: { $0 == type }) { classes.append(type) }
            view.subviews.forEach(walk)
        }
        for window in NSApp.windows { if let root = window.contentView?.superview ?? window.contentView { walk(root) } }
        func depth(_ c: AnyClass) -> Int { sequence(first: c, next: { class_getSuperclass($0) }).reduce(0) { n, _ in n + 1 } }
        for type in classes.sorted(by: { depth($0) < depth($1) }) {
            guard !counted.contains(where: { type.isSubclass(of: $0) }),
                  let method = class_getInstanceMethod(type, #selector(NSView.layout)) else { continue }
            counted.append(type)
            let original = unsafeBitCast(method_getImplementation(method), to: (@convention(c) (NSView, Selector) -> Void).self)
            let counting: @convention(block) (NSView) -> Void = { view in
                MainActor.assumeIsolated {
                    count += 1
                    if asksWhy { views["\(String(describing: Swift.type(of: view)).prefix(60)) \(Int(view.frame.width))x\(Int(view.frame.height / 100))00", default: 0] += 1 }
                }
                original(view, #selector(NSView.layout))
            }
            if asksWhy { countReasons(type) }
            class_replaceMethod(type, #selector(NSView.layout), imp_implementationWithBlock(counting), method_getTypeEncoding(method))
        }
    }

    private static func countReasons(_ type: AnyClass) {
        let selector = NSSelectorFromString("setNeedsLayout:")
        guard let method = class_getInstanceMethod(type, selector) else { return }
        let original = unsafeBitCast(method_getImplementation(method), to: (@convention(c) (NSView, Selector, Bool) -> Void).self)
        let asking: @convention(block) (NSView, Bool) -> Void = { view, needed in
            MainActor.assumeIsolated {
                guard needed, !view.needsLayout else { return }
                let stack = "of \(String(describing: Swift.type(of: view)).prefix(60))\n" + Foundation.Thread.callStackSymbols.dropFirst(2).prefix(60).joined(separator: "\n")
                reasons[stack, default: 0] += 1
            }
            original(view, selector, needed)
        }
        class_replaceMethod(type, selector, imp_implementationWithBlock(asking), method_getTypeEncoding(method))
    }
}
#endif
