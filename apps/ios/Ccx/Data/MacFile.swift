import Foundation
import UniformTypeIdentifiers

/// A file on the Mac that is looked at here: fetched into a temporary folder and shown by Quick Look, which plays videos
/// and knows most kinds.
enum MacFile {
    /// Fetching more than this is asked first: it takes a while, and may cost mobile data.
    static let largeBytes = 50 * 1024 * 1024

    enum Failure: LocalizedError, Equatable {
        case missing, folder

        var errorDescription: String? {
            switch self {
            case .missing: "It isn't there any more."
            case .folder: "It is a folder."
            }
        }
    }

    /// Where a link may lead: Claude often names files by their path in the project.
    static func candidates(_ path: String, in folder: String?) -> [String] {
        if path.hasPrefix("/") || path == "~" || path.hasPrefix("~/") { return [path] }
        guard let folder else { return [] }
        return [(folder as NSString).appendingPathComponent(path)]
    }

    /// The first of them that is there.
    static func find(_ paths: [String], stat: (String) async throws -> PathStatResponse) async throws -> PathStatResponse {
        for path in paths {
            do {
                let info = try await stat(path)
                if info.kind == .dir { throw Failure.folder }
                return info
            } catch let error as DaemonClientError where error.status == 404 { continue }
        }
        throw Failure.missing
    }

    /// TypeScript to us, a kind of video to the system.
    private static let code: Set<String> = ["ts", "mts", "cts"]

    private static func type(_ name: String) -> UTType? {
        let ext = (name as NSString).pathExtension.lowercased()
        return code.contains(ext) ? .sourceCode : UTType(filenameExtension: ext)
    }

    static func isVideo(_ name: String) -> Bool { type(name)?.conforms(to: .movie) == true }

    /// Made to be looked at: a tap shows it at once.
    static func isMedia(_ name: String) -> Bool {
        guard let type = type(name) else { return false }
        return [.image, .audiovisualContent, .pdf].contains { type.conforms(to: $0) }
    }

    /// The name it gets here. Quick Look goes by the ending and shows code and the like only as plain text.
    static func shownName(_ name: String, head: Data) -> String {
        let type = type(name)
        if let type, !type.isDynamic, !type.conforms(to: .text) || type.conforms(to: .html) || type.conforms(to: .rtf)
            || type == .plainText || type == .commaSeparatedText { return name }
        // Cut in the middle of a letter, the end does not count.
        let isText = !head.contains(0) && (0...3).contains { String(data: head.dropLast($0), encoding: .utf8) != nil }
        return isText ? name + ".txt" : name
    }

    private static var folder: URL { FileManager.default.temporaryDirectory.appending(path: "mac-files", directoryHint: .isDirectory) }

    /// Fetches it, telling how much is here (0…1), into a folder of its own.
    static func fetch(_ request: URLRequest, name: String, progress: @escaping @Sendable (Double) -> Void) async throws -> URL {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 60
        c.urlCache = nil
        c.httpCookieStorage = nil
        let session = URLSession(configuration: c)
        defer { session.finishTasksAndInvalidate() }
        let (file, response) = try await session.download(for: request, delegate: DownloadProgress(progress))
        defer { try? FileManager.default.removeItem(at: file) }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let body = (try? JSONDecoder().decode(ErrorResponse.self, from: Data(contentsOf: file)))?.error
            throw DaemonClientError.http(status: status, code: body?.code.rawValue, message: body?.message)
        }
        return try keep(file, name: name)
    }

    /// Moves a fetched file to where Quick Look reads it.
    static func keep(_ file: URL, name: String) throws -> URL {
        let handle = try FileHandle(forReadingFrom: file)
        let head = (try? handle.read(upToCount: 4096)) ?? Data()
        try? handle.close()
        let place = folder.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: place, withIntermediateDirectories: true)
        let target = place.appending(path: shownName(name, head: head))
        try FileManager.default.moveItem(at: file, to: target)
        return target
    }

    static func discard(_ file: URL) { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }

    /// What a quit left behind.
    static func sweep() { try? FileManager.default.removeItem(at: folder) }
}

private final class DownloadProgress: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let report: @Sendable (Double) -> Void
    private var observation: NSKeyValueObservation?

    init(_ report: @escaping @Sendable (Double) -> Void) { self.report = report }

    func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) {
        observation = task.progress.observe(\.fractionCompleted) { [report] progress, _ in report(progress.fractionCompleted) }
    }
}
