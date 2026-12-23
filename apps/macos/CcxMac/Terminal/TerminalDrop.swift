import AppKit

/// What a drop onto a terminal types, as in Terminal.app: files become their paths, shell-quoted and separated by
/// spaces; a link becomes its URL; text is pasted as is. Claude Code turns a pasted image path into an attached image.
enum TerminalDrop {
    /// Pasteboard types a terminal accepts: files, file promises (a screenshot's floating thumbnail, a Mail
    /// attachment, a Photos picture), links and text.
    static var types: [NSPasteboard.PasteboardType] {
        [.fileURL, .URL, .string] + NSFilePromiseReceiver.readableDraggedTypes.map { NSPasteboard.PasteboardType($0) }
    }

    /// Dropped files (Finder, a file proxy), in drag order.
    static func files(from pasteboard: NSPasteboard) -> [URL] {
        let options: [NSPasteboard.ReadingOptionKey: Any] = [.urlReadingFileURLsOnly: true]
        return (pasteboard.readObjects(forClasses: [NSURL.self], options: options) as? [URL]) ?? []
    }

    /// One of the app's own drags (a tab, a sidebar row or group): they reorder, they are never text to type.
    static func isInternal(_ string: String) -> Bool {
        [TabDrag.prefix, ThreadDrag.prefix, GroupDrag.prefix].contains { string.hasPrefix($0) }
    }

    static func isInternal(_ pasteboard: NSPasteboard) -> Bool {
        pasteboard.string(forType: .string).map { isInternal($0) } ?? false
    }

    /// A dropped link or text, when the drag carries no files.
    static func text(from pasteboard: NSPasteboard) -> String? {
        if isInternal(pasteboard) { return nil }
        if pasteboard.availableType(from: [.URL]) != nil,
           let url = (pasteboard.readObjects(forClasses: [NSURL.self], options: nil) as? [URL])?.first {
            return url.isFileURL ? shellQuoted(url.path) : url.absoluteString
        }
        if let string = pasteboard.string(forType: .string), !string.isEmpty { return string }
        return nil
    }

    /// "/a/My\ File.png /b/c.txt" for dropped files.
    static func text(forFiles urls: [URL]) -> String? {
        let paths = urls.filter(\.isFileURL).map { shellQuoted($0.path) }
        return paths.isEmpty ? nil : paths.joined(separator: " ")
    }

    /// A path a shell reads back as one word (`ShellQuote`, shared with the iPhone app).
    static func shellQuoted(_ path: String) -> String { ShellQuote.path(path) }

    /// An image on the pasteboard (a screenshot copied with ⌃⇧⌘4, an image copied in Preview), as PNG.
    static func pastedImagePNG(_ pasteboard: NSPasteboard) -> Data? {
        if let png = pasteboard.data(forType: .png) { return png }
        guard let tiff = pasteboard.data(forType: .tiff), let rep = NSBitmapImageRep(data: tiff) else { return nil }
        return rep.representation(using: .png, properties: [:])
    }

    /// A pasted image as a file to send ("Pasted Image.png" in a fresh temporary folder).
    static func writePasted(_ png: Data) throws -> URL {
        let file = try promiseDestination().appending(path: "Pasted Image.png")
        try png.write(to: file)
        return file
    }

    /// Where promised files are written before their paths are typed: a fresh folder per drop in the temporary
    /// directory, so two drops of "Screenshot.png" never overwrite each other.
    static func promiseDestination() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appending(path: "Dropped Files", directoryHint: .isDirectory)
            .appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }
}

/// Collects the files of one promise drop as they are written, then hands them over once, in drag order.
@MainActor
final class PromisedDrop {
    private let expected: Int
    private var received: [(index: Int, url: URL)] = []
    private var finished = 0
    private let done: @MainActor ([URL]) -> Void

    init(expected: Int, done: @escaping @MainActor ([URL]) -> Void) {
        self.expected = expected
        self.done = done
    }

    /// Has the promised files of a drop written to a fresh temporary folder and hands them over. False: it promises none.
    static func receive(from pasteboard: NSPasteboard, done: @escaping @MainActor ([URL]) -> Void) -> Bool {
        guard let promises = pasteboard.readObjects(forClasses: [NSFilePromiseReceiver.self]) as? [NSFilePromiseReceiver],
              !promises.isEmpty else { return false }
        guard let destination = try? TerminalDrop.promiseDestination() else { return true }
        let drop = PromisedDrop(expected: promises.reduce(0) { $0 + max($1.fileTypes.count, 1) }, done: done)
        for (index, promise) in promises.enumerated() {
            promise.receivePromisedFiles(atDestination: destination, options: [:], operationQueue: queue) { url, error in
                let file: URL? = error == nil ? url : nil
                Task { @MainActor in drop.deliver(index, file) }
            }
        }
        return true
    }

    private static let queue: OperationQueue = {
        let q = OperationQueue()
        q.qualityOfService = .userInitiated
        q.name = "dev.ccx.mac.terminal-drop"
        return q
    }()

    /// One promised file arrived (nil: it failed). The last one types them all.
    func deliver(_ index: Int, _ url: URL?) {
        if let url { received.append((index, url)) }
        finished += 1
        if finished == expected { done(received.sorted { $0.index < $1.index }.map(\.url)) }
    }
}
