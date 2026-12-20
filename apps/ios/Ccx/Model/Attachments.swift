import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A photo or file picked in the composer. It is sent to the Mac (`POST /v1/uploads`) as soon as it is picked;
/// the prompt then carries its path there, and Claude reads it like any file on the Mac.
struct ComposerAttachment: Identifiable, Equatable, Sendable {
    enum State: Equatable, Sendable {
        case uploading
        case ready(path: String)
    }

    let id = UUID()
    var name: String
    /// A small JPEG for the chip (images only).
    var thumbnail: Data?
    var state: State = .uploading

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

    /// The prompt as sent: the text, then the attachments' paths on the Mac (shell-quoted, one per line).
    static func prompt(text: String, paths: [String]) -> String {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let files = paths.map(ShellQuote.path).joined(separator: "\n")
        if files.isEmpty { return text }
        return text.isEmpty ? files : text + "\n\n" + files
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
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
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

/// Copies of what is being sent, in a folder of their own under the app's temporary directory: uploads stream
/// from them (a 50 MB file is never held in memory), and they are deleted once the upload is done.
enum StagedFile {
    static var root: URL { FileManager.default.temporaryDirectory.appending(path: "ccx-attachments", directoryHint: .isDirectory) }

    static func write(_ data: Data, name: String) throws -> URL {
        try staged(name) { try data.write(to: $0, options: .completeFileProtectionUntilFirstUserAuthentication) }
    }

    static func copy(_ source: URL, name: String) throws -> URL {
        try staged(name) { try FileManager.default.copyItem(at: source, to: $0) }
    }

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

    /// Leftovers of a run that ended mid-upload.
    static func sweep() {
        try? FileManager.default.removeItem(at: root)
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
