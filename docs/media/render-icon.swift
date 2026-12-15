// Renders the Undercut app icon: docs/media/icon.svg (master) and the PNGs of the macOS and iOS asset catalogs.
// The geometry lives here once; the SVG and the PNGs are both drawn from it.
//
//   xcrun swift docs/media/render-icon.swift                   # run from the repo root
//   xcrun swift docs/media/render-icon.swift --preview <dir>   # also writes a size sheet and 1024 px previews
//
// Concept: two racing lines through a right-hander, seen from above, on a graphite tile. The off-white car holds the
// wide line; the amber one comes from behind and outside, dives under it onto the inside and comes out ahead.
// Each line thickens from its tail to its head, so the direction of travel reads at a glance.
import AppKit
import CoreGraphics
import Foundation

// MARK: Geometry (1024 x 1024 canvas, y down; macOS grid: 824 px tile inset 100 px)

func P(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x, y: y) }

let tile = CGRect(x: 100, y: 100, width: 824, height: 824)
let graphiteTop = (0x2A, 0x2C, 0x31), graphiteBottom = (0x1C, 0x1D, 0x21)
let amber = (0xF5, 0xB8, 0x3D), silver = (0xDE, 0xE0, 0xE4)

/// Circular arc around `c`, angles in degrees (180 = left of the centre, 270 = above it).
func arc(_ c: CGPoint, _ r: CGFloat, _ a: CGFloat, _ b: CGFloat, steps: Int = 200) -> [CGPoint] {
    (0...steps).map { i in
        let t = (a + (b - a) * CGFloat(i) / CGFloat(steps)) * .pi / 180
        return P(c.x + r * cos(t), c.y + r * sin(t))
    }
}
/// The circle through three points (centre, radius).
func circle(_ a: CGPoint, _ b: CGPoint, _ c: CGPoint) -> (CGPoint, CGFloat) {
    let d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y))
    let a2 = a.x * a.x + a.y * a.y, b2 = b.x * b.x + b.y * b.y, c2 = c.x * c.x + c.y * c.y
    let o = P((a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d,
              (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d)
    return (o, hypot(a.x - o.x, a.y - o.y))
}
func angle(_ o: CGPoint, _ p: CGPoint) -> CGFloat {
    let d = atan2(p.y - o.y, p.x - o.x) * 180 / .pi
    return d < 90 ? d + 360 : d
}
func polar(_ r: CGFloat, _ deg: CGFloat) -> CGPoint { P(r * cos(deg * .pi / 180), r * sin(deg * .pi / 180)) }

/// The wide line: an arc around (0, 0).
let wideRadius: CGFloat = 500, wideSpan: (CGFloat, CGFloat) = (196, 262)
/// The undercut: one arc through a point behind and outside, the crossing on the wide line, and a point inside and
/// ahead of the other car.
let underFrom = polar(650, 192), underCross = polar(wideRadius, 212), underTo = polar(300, 288)
/// The whole drawing is turned by this much (degrees, negative = counter-clockwise) to sit on the diagonal.
let tilt: CGFloat = -14

func turned(_ pts: [CGPoint]) -> [CGPoint] {
    let t = tilt * .pi / 180
    return pts.map { P($0.x * cos(t) - $0.y * sin(t), $0.x * sin(t) + $0.y * cos(t)) }
}
let rawWide = turned(arc(.zero, wideRadius, wideSpan.0, wideSpan.1))
let rawUnder: [CGPoint] = {
    let (o, r) = circle(underFrom, underCross, underTo)
    return turned(arc(o, r, angle(o, underFrom), angle(o, underTo)))
}()

/// The artwork scaled to a 600 px box and centred on the tile.
let fit: (k: CGFloat, dx: CGFloat, dy: CGFloat) = {
    let all = rawWide + rawUnder, xs = all.map(\.x), ys = all.map(\.y)
    let k = 600 / max(xs.max()! - xs.min()!, ys.max()! - ys.min()!)
    return (k, 512 - k * (xs.min()! + xs.max()!) / 2, 530 - k * (ys.min()! + ys.max()!) / 2)   // optical centre: a bit low
}()
func fitted(_ pts: [CGPoint]) -> [CGPoint] { pts.map { P($0.x * fit.k + fit.dx, $0.y * fit.k + fit.dy) } }
let wide = fitted(rawWide), under = fitted(rawUnder)

struct Style { var head: CGFloat; var tail: CGFloat; var gap: CGFloat; var effects: Bool }
func style(forPixels px: Int) -> Style {
    switch px {
    case ..<24: Style(head: 118, tail: 92, gap: 30, effects: false)
    case ..<48: Style(head: 100, tail: 60, gap: 26, effects: false)
    case ..<160: Style(head: 86, tail: 44, gap: 14, effects: true)
    default: Style(head: 80, tail: 40, gap: 11, effects: true)
    }
}

/// A line as a filled outline that widens from `tail` to `head` (round ends).
func ribbon(_ pts: [CGPoint], tail: CGFloat, head: CGFloat) -> CGPath {
    let n = pts.count
    var left: [CGPoint] = [], right: [CGPoint] = []
    for i in 0..<n {
        let a = pts[max(i - 1, 0)], b = pts[min(i + 1, n - 1)]
        let len = max(hypot(b.x - a.x, b.y - a.y), 0.001), nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len
        let f = CGFloat(i) / CGFloat(n - 1), e = 1 - (1 - min(f / 0.7, 1)) * (1 - min(f / 0.7, 1))   // ease out
        let h = (tail + (head - tail) * e) / 2
        left.append(P(pts[i].x + nx * h, pts[i].y + ny * h)); right.append(P(pts[i].x - nx * h, pts[i].y - ny * h))
    }
    // Round ends as half circles, so the outline is one simple polygon.
    func cap(_ c: CGPoint, from a: CGPoint, _ h: CGFloat) -> [CGPoint] {
        let a0 = atan2(a.y - c.y, a.x - c.x)
        return (1..<24).map { i in let t = a0 - .pi * CGFloat(i) / 24; return P(c.x + h * cos(t), c.y + h * sin(t)) }
    }
    let p = CGMutablePath()
    p.addLines(between: left + cap(pts[n - 1], from: left[n - 1], head / 2) + right.reversed() + cap(pts[0], from: right[0], tail / 2))
    p.closeSubpath()
    return p
}

/// Superellipse (n = 5), close to Apple's continuous-corner tile.
func squirclePoints(_ r: CGRect, steps: Int = 240) -> [CGPoint] {
    let n: CGFloat = 5, a = r.width / 2, b = r.height / 2
    return (0..<steps).map { i in
        let t = CGFloat(i) / CGFloat(steps) * 2 * .pi
        let c = cos(t), s = sin(t)
        let x = pow(abs(c), 2 / n) * a * (c < 0 ? -1 : 1), y = pow(abs(s), 2 / n) * b * (s < 0 ? -1 : 1)
        return P(r.midX + x, r.midY + y)
    }
}

// MARK: CoreGraphics renderer

func cg(_ c: (Int, Int, Int), _ a: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: CGFloat(c.0) / 255, green: CGFloat(c.1) / 255, blue: CGFloat(c.2) / 255, alpha: a)
}

/// fullBleed: iOS (opaque square; the system applies its own mask). Otherwise the macOS tile with its shadow.
func render(px: Int, fullBleed: Bool) -> CGImage {
    let st = style(forPixels: px)
    let ctx = CGContext(data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0,
                        space: CGColorSpace(name: CGColorSpace.sRGB)!,
                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    let s = CGFloat(px) / 1024
    ctx.translateBy(x: 0, y: CGFloat(px)); ctx.scaleBy(x: s, y: -s)   // y down, like the SVG
    if fullBleed {
        // The drawing a little larger than on the Mac tile, still clear of iOS's rounded mask.
        let k: CGFloat = 1.08
        ctx.translateBy(x: 512, y: 512); ctx.scaleBy(x: k, y: k); ctx.translateBy(x: -512, y: -512)
    }
    let shape = CGMutablePath(); shape.addLines(between: squirclePoints(tile)); shape.closeSubpath()
    let body = fullBleed ? CGPath(rect: CGRect(x: -100, y: -100, width: 1224, height: 1224), transform: nil) : shape

    if !fullBleed && st.effects {
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -10 * s), blur: 22 * s, color: cg((0, 0, 0), 0.34))
        ctx.addPath(body); ctx.setFillColor(cg(graphiteBottom)); ctx.fillPath()
        ctx.restoreGState()
    }
    ctx.saveGState(); ctx.addPath(body); ctx.clip()
    let grad = CGGradient(colorsSpace: nil, colors: [cg(graphiteTop), cg(graphiteBottom)] as CFArray, locations: [0, 1])!
    let span = fullBleed ? (CGFloat(0), CGFloat(1024)) : (tile.minY, tile.maxY)
    ctx.drawLinearGradient(grad, start: P(512, span.0), end: P(512, span.1),
                           options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
    let silverLine = ribbon(wide, tail: st.tail, head: st.head)
    // The amber line in its own layer, so the wide line can cut a gap where it passes over it.
    ctx.beginTransparencyLayer(auxiliaryInfo: nil)
    ctx.addPath(ribbon(under, tail: st.tail, head: st.head)); ctx.setFillColor(cg(amber)); ctx.fillPath()
    ctx.setBlendMode(.clear)
    ctx.addPath(ribbon(wide, tail: st.tail + 2 * st.gap, head: st.head + 2 * st.gap)); ctx.fillPath()
    ctx.setBlendMode(.normal)
    ctx.endTransparencyLayer()
    ctx.addPath(silverLine); ctx.setFillColor(cg(silver)); ctx.fillPath()
    ctx.restoreGState()
    if !fullBleed && st.effects {
        // A darker rim and a hairline of light along the top edge.
        ctx.saveGState(); ctx.addPath(shape); ctx.clip()
        ctx.addPath(shape); ctx.setLineWidth(6); ctx.setStrokeColor(cg((0, 0, 0), 0.35)); ctx.strokePath()
        let lowered = CGMutablePath(); lowered.addPath(shape, transform: CGAffineTransform(translationX: 0, y: 3))
        ctx.addPath(shape); ctx.addPath(lowered); ctx.setFillColor(cg((255, 255, 255), 0.10)); ctx.fillPath(using: .evenOdd)
        ctx.restoreGState()
    }
    return ctx.makeImage()!
}

func writePNG(_ img: CGImage, _ url: URL) throws {
    try NSBitmapImageRep(cgImage: img).representation(using: .png, properties: [:])!.write(to: url)
}

// MARK: SVG master (the large-size style)

func svgPath(_ path: CGPath) -> String {
    var out: [String] = []
    path.applyWithBlock { el in
        let p = el.pointee.points
        func f(_ q: CGPoint) -> String { String(format: "%.1f %.1f", q.x, q.y) }
        switch el.pointee.type {
        case .moveToPoint: out.append("M" + f(p[0]))
        case .addLineToPoint: out.append("L" + f(p[0]))
        case .addQuadCurveToPoint: out.append("Q" + f(p[0]) + " " + f(p[1]))
        case .addCurveToPoint: out.append("C" + f(p[0]) + " " + f(p[1]) + " " + f(p[2]))
        case .closeSubpath: out.append("Z")
        @unknown default: break
        }
    }
    return out.joined(separator: " ")
}

func svg() -> String {
    let st = style(forPixels: 1024)
    func hex(_ c: (Int, Int, Int)) -> String { String(format: "#%02X%02X%02X", c.0, c.1, c.2) }
    let shape = CGMutablePath(); shape.addLines(between: squirclePoints(tile)); shape.closeSubpath()
    let tileD = svgPath(shape), silverD = svgPath(ribbon(wide, tail: st.tail, head: st.head))
    let amberD = svgPath(ribbon(under, tail: st.tail, head: st.head))
    let gapD = svgPath(ribbon(wide, tail: st.tail + 2 * st.gap, head: st.head + 2 * st.gap))
    return """
    <svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
      <title>Undercut</title>
      <!-- App icon master, generated with the PNGs by docs/media/render-icon.swift (16 and 32 px use thicker lines). -->
      <defs>
        <linearGradient id="graphite" x1="0" y1="\(tile.minY)" x2="0" y2="\(tile.maxY)" gradientUnits="userSpaceOnUse">
          <stop offset="0" stop-color="\(hex(graphiteTop))"/><stop offset="1" stop-color="\(hex(graphiteBottom))"/>
        </linearGradient>
        <filter id="shadow" x="-10%" y="-10%" width="120%" height="130%">
          <feDropShadow dx="0" dy="10" stdDeviation="11" flood-color="#000" flood-opacity="0.34"/>
        </filter>
        <clipPath id="tile"><path d="\(tileD)"/></clipPath>
        <mask id="under" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
          <rect width="1024" height="1024" fill="#FFF"/>
          <path d="\(gapD)" fill="#000"/>
        </mask>
      </defs>
      <path d="\(tileD)" fill="url(#graphite)" filter="url(#shadow)"/>
      <g clip-path="url(#tile)">
        <path d="\(amberD)" fill="\(hex(amber))" mask="url(#under)"/>
        <path d="\(silverD)" fill="\(hex(silver))"/>
        <path d="\(tileD)" fill="none" stroke="#000" stroke-opacity="0.35" stroke-width="6"/>
        <path d="\(tileD)" fill="none" stroke="#FFF" stroke-opacity="0.10" stroke-width="3" transform="translate(0 1.5)"/>
      </g>
    </svg>

    """
}

// MARK: Main

let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let mac = root.appending(path: "apps/macos/CcxMac/Support/Assets.xcassets/AppIcon.appiconset")
let ios = root.appending(path: "apps/ios/Ccx/Support/Assets.xcassets/AppIcon.appiconset")
try FileManager.default.createDirectory(at: ios, withIntermediateDirectories: true)
try svg().write(to: root.appending(path: "docs/media/icon.svg"), atomically: true, encoding: .utf8)
for pt in [16, 32, 128, 256, 512] {
    try writePNG(render(px: pt, fullBleed: false), mac.appending(path: "icon_\(pt)x\(pt).png"))
    try writePNG(render(px: pt * 2, fullBleed: false), mac.appending(path: "icon_\(pt)x\(pt)@2x.png"))
}
// iOS wants an opaque image: draw onto a context without alpha.
let opaque = CGContext(data: nil, width: 1024, height: 1024, bitsPerComponent: 8, bytesPerRow: 0,
                       space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
opaque.draw(render(px: 1024, fullBleed: true), in: CGRect(x: 0, y: 0, width: 1024, height: 1024))
try writePNG(opaque.makeImage()!, ios.appending(path: "icon_1024.png"))

if let i = CommandLine.arguments.firstIndex(of: "--preview"), i + 1 < CommandLine.arguments.count {
    let dir = URL(fileURLWithPath: CommandLine.arguments[i + 1])
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    // Sizes at 1x on a light and a dark backdrop, then 16 and 32 px blown up 8x (nearest neighbour), then 256 px.
    let w = 1100, h = 640
    let sheet = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                          space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    sheet.setFillColor(cg((236, 236, 238))); sheet.fill(CGRect(x: 0, y: 320, width: w, height: 320))
    sheet.setFillColor(cg((30, 30, 32))); sheet.fill(CGRect(x: 0, y: 0, width: w, height: 320))
    sheet.interpolationQuality = .none
    for y in [340, 20] {
        var x = 20
        for pt in [16, 32, 64, 128] {
            sheet.draw(render(px: pt, fullBleed: false), in: CGRect(x: x, y: y + 280 - pt, width: pt, height: pt)); x += pt + 24
        }
        sheet.draw(render(px: 16, fullBleed: false), in: CGRect(x: x, y: y + 152, width: 128, height: 128)); x += 152
        sheet.draw(render(px: 32, fullBleed: false), in: CGRect(x: x, y: y + 24, width: 256, height: 256)); x += 280
        sheet.draw(render(px: 256, fullBleed: false), in: CGRect(x: x, y: y + 24, width: 256, height: 256))
    }
    try writePNG(sheet.makeImage()!, dir.appending(path: "sheet.png"))
    try writePNG(render(px: 1024, fullBleed: false), dir.appending(path: "mac-1024.png"))
    try writePNG(opaque.makeImage()!, dir.appending(path: "ios-1024.png"))
}
print("wrote docs/media/icon.svg, macOS AppIcon (10 PNGs), iOS AppIcon (1024 px)")
