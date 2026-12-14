import Foundation
import os
import QuartzCore

/// Debug aid (`-ccxHitchLog YES`): counts frames that took longer than 1.5 refresh intervals while the app runs
/// and logs a summary every 2 s (subsystem dev.ccx.ios, category Perf). The simulator does not report hitch
/// metrics to XCTest, so this is how scrolling of long transcripts is checked there.
@MainActor
final class HitchMonitor: NSObject {
    static let shared = HitchMonitor()
    private static let log = Logger(subsystem: "dev.ccx.ios", category: "Perf")
    private var link: CADisplayLink?
    private var last: CFTimeInterval = 0
    private var frames = 0
    private var hitches = 0
    private var hitchTime: CFTimeInterval = 0
    private var worst: CFTimeInterval = 0
    private var windowStart: CFTimeInterval = 0

    func start() {
        guard link == nil else { return }
        let link = CADisplayLink(target: self, selector: #selector(tick(_:)))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    @objc private func tick(_ link: CADisplayLink) {
        let now = link.timestamp
        defer { last = now }
        guard last > 0 else { windowStart = now; return }
        let interval = link.targetTimestamp - link.timestamp
        let gap = now - last
        frames += 1
        if gap > interval * 1.5 {
            hitches += 1
            hitchTime += gap - interval
            worst = max(worst, gap)
        }
        if now - windowStart >= 2 {
            let span = now - windowStart
            let ratio = hitchTime / span * 1000
            Self.log.notice("frames=\(self.frames) hitches=\(self.hitches) hitchMsPerS=\(ratio, format: .fixed(precision: 1)) worstMs=\(self.worst * 1000, format: .fixed(precision: 1))")
            frames = 0; hitches = 0; hitchTime = 0; worst = 0; windowStart = now
        }
    }
}
