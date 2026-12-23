import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A photo or file picked in the composer. It is sent to the Mac (`POST /v1/uploads`) as soon as it is picked;
/// the prompt then carries its path there, and Claude reads it like any file on the Mac.
struct ComposerAttachment: Identifiable, Equatable, Codable, Sendable {
    enum State: Equatable, Codable, Sendable {
        case uploading
        case ready(path: String)
        /// It did not get through; the copy is still here to send again.
        case failed
    }

    var id = UUID()
    var name: String
    /// A small JPEG for the chip (images only).
    var thumbnail: Data?
    var state: State = .uploading
    /// The copy being sent, below `StagedFile.root` (the app's own folder can move with an update).
    var staged: String?
    /// When the Mac got it.
    var sentAt: Date?

    var stagedFile: URL? { staged.map { StagedFile.root.appending(path: $0) } }

    /// The Mac has deleted it, or is about to.
    func isExpired(now: Date) -> Bool {
        sentAt.map { now.timeIntervalSince($0) > Attachments.keepSeconds } ?? false
    }

    var path: String? {
        if case .ready(let path) = state { return path }
        return nil
    }
}

enum Attachments {
    /// The daemon refuses bigger uploads (`UPLOAD_MAX_BYTES`, packages/protocol).
    static let maxBytes = 50 * 1024 * 1024
    /// More than this in one prompt is more likely a mistake than a request.
    static let maxCount = 10
    /// The daemon deletes uploads after 7 days (`UPLOAD_KEEP_DAYS`, packages/protocol); a little less, to be sure.
    static let keepSeconds: TimeInterval = 6.5 * 24 * 3600

    /// The prompt as sent: the text, then the attachments' paths on the Mac (shell-quoted, one per line).
    static func prompt(text: String, paths: [String]) -> String {
        SentAttachments.prompt(text: text, paths: paths)
    }

    /// "Photo.jpg", "Photo 2.jpg", … : unique among the names already in the composer.
    static func uniqueName(_ name: String, taken: [String]) -> String {
        guard taken.contains(name) else { return name }
        let base = (name as NSString).deletingPathExtension
        let ext = (name as NSString).pathExtension
        var n = 2
        while true {
            let candidate = ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)"
            if !taken.contains(candidate) { return candidate }
            n += 1
        }
    }

    /// A photo as Claude can read it: JPEG (HEIC is not), at most `maxPixel` on the long side, upright.
    static func jpeg(from data: Data, maxPixel: Int = 2048, quality: Double = 0.85) -> Data? {
        CGImageSourceCreateWithData(data as CFData, nil).flatMap { jpeg($0, maxPixel: maxPixel, quality: quality) }
    }

    /// The same from a file, without reading all of it into memory.
    static func jpeg(fromFile url: URL, maxPixel: Int = 2048, quality: Double = 0.85) -> Data? {
        CGImageSourceCreateWithURL(url as CFURL, nil).flatMap { jpeg($0, maxPixel: maxPixel, quality: quality) }
    }

    private static func jpeg(_ source: CGImageSource, maxPixel: Int, quality: Double) -> Data? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).flatMap { jpeg($0, quality: quality) }
    }

    static func jpeg(_ image: CGImage, quality: Double) -> Data? {
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        return CGImageDestinationFinalize(dest) ? out as Data : nil
    }

    /// Image types Claude reads as they are; any other image (HEIC, TIFF, RAW…) is sent as JPEG.
    static func claudeReads(_ type: UTType) -> Bool {
        [UTType.jpeg, .png, .gif, .webP].contains { type.conforms(to: $0) }
    }

    /// "IMG_0042.HEIC" → "IMG_0042.jpg".
    static func jpegName(_ name: String) -> String {
        let base = (name as NSString).deletingPathExtension
        return (base.isEmpty || base.hasPrefix(".") ? "Photo" : base) + ".jpg"
    }

    /// The daemon won't take it, however often it is sent (too big, too old a daemon); not a connection that broke.
    static func isRefusal(_ error: any Error) -> Bool {
        guard let status = (error as? DaemonClientError)?.status else { return false }
        return status == 501 || ((400..<500).contains(status) && ![401, 408, 429].contains(status))
    }

    /// Why an upload failed, for the line above the composer.
    static func failure(_ name: String, _ error: any Error) -> String {
        if let e = error as? DaemonClientError, e.status == 404 {
            return "Couldn't send \(name): update \(Brand.name) on the Mac to receive files."
        }
        if let e = error as? DaemonClientError, e.status == 413 {
            return "Couldn't send \(name): it's over 50 MB."
        }
        return "Couldn't send \(name). " + HumanError.describe(error).sentence
    }

    /// A drawn stand-in photo (a sunset gradient) for mock screenshots.
    static func sampleImage(width: Int = 900, height: Int = 1200) -> Data? {
        guard let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
              let gradient = CGGradient(colorSpace: CGColorSpaceCreateDeviceRGB(), colorComponents: [
                  0.98, 0.62, 0.36, 1, 0.83, 0.35, 0.47, 1, 0.24, 0.20, 0.45, 1,
              ], locations: [0, 0.55, 1], count: 3) else { return nil }
        ctx.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: 0, y: height), options: [])
        ctx.setFillColor(red: 1, green: 0.9, blue: 0.7, alpha: 0.9)
        ctx.fillEllipse(in: CGRect(x: width / 2 - 140, y: height / 2 - 40, width: 280, height: 280))
        guard let image = ctx.makeImage() else { return nil }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, image, nil)
        return CGImageDestinationFinalize(dest) ? out as Data : nil
    }
}

/// Copies of what is being sent: uploads stream from them (a 50 MB file is never held in memory), and they are deleted
/// once the upload is done. Not in the temporary directory: an upload the app's end cut off goes on at the next launch.
enum StagedFile {
    /// Drafts and their files, left out of backups.
    static let support: URL = {
        var url = URL.applicationSupportDirectory.appending(path: "ccx-composer", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
        return url
    }()

    static var root: URL { support.appending(path: "files", directoryHint: .isDirectory) }

    /// "<folder>/<name>" below `root`.
    static func relativePath(_ file: URL) -> String { file.pathComponents.suffix(2).joined(separator: "/") }

    static func write(_ data: Data, name: String) throws -> URL {
        try staged(name) { try data.write(to: $0, options: .completeFileProtectionUntilFirstUserAuthentication) }
    }

    static func copy(_ source: URL, name: String) throws -> URL {
        try staged(name) { try FileManager.default.copyItem(at: source, to: $0) }
    }

    /// Where a file called `name` can be written.
    static func reserve(_ name: String) throws -> URL { try staged(name) { _ in } }

    /// A new folder with `name` in it, made by `fill`; nothing is left behind when that throws (disk full).
    private static func staged(_ name: String, _ fill: (URL) throws -> Void) throws -> URL {
        let url = try folder().appending(path: safe(name))
        do {
            try fill(url)
        } catch {
            discard(url)
            throw error
        }
        return url
    }

    /// Removes the file and its folder.
    static func discard(_ url: URL) {
        try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
    }

    /// Everything but `paths` (relative).
    static func sweep(keeping paths: Set<String>) {
        let kept = Set(paths.compactMap { $0.split(separator: "/").first.map(String.init) })
        for folder in (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
        where !kept.contains(folder.lastPathComponent) {
            try? FileManager.default.removeItem(at: folder)
        }
    }

    private static func folder() throws -> URL {
        let url = root.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    private static func safe(_ name: String) -> String {
        let last = (name as NSString).lastPathComponent.replacingOccurrences(of: ":", with: "-")
        return last.isEmpty || last.hasPrefix(".") ? "file" + last : last
    }
}
