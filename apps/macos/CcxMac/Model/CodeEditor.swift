import AppKit
import UniformTypeIdentifiers

/// VS Code, when it is installed: opens folders and text files there. Opening a file in an editor never runs it.
enum CodeEditor {
    static let name = "VS Code"
    static let app: URL? = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.microsoft.VSCode")

    /// A file to read and write as text; also one of a kind macOS does not know (`.astro`, `Dockerfile`).
    static func takes(_ file: URL) -> Bool {
        var isFolder: ObjCBool = false
        guard FileManager.default.fileExists(atPath: file.path, isDirectory: &isFolder), !isFolder.boolValue else { return false }
        guard let type = UTType(filenameExtension: file.pathExtension), !type.isDynamic else { return true }
        // macOS takes TypeScript for a video format.
        return type.conforms(to: .text) || ["ts", "mts", "cts"].contains(file.pathExtension.lowercased())
    }

    /// `src/app.ts:12:4`, `src/app.ts#L12`: the line.
    static func line(in address: String) -> Int? {
        address.firstMatch(of: /(?::|#L)(\d+)(?:[:\-]L?\d+)?$/).flatMap { Int($0.1) }
    }

    /// false: there is no VS Code.
    @discardableResult
    static func open(_ file: URL, line: Int? = nil) -> Bool {
        guard let app else { return false }
        if let line {
            // Only its command takes a line; the `vscode://` address asks the user first.
            let command = Process()
            command.executableURL = app.appending(path: "Contents/Resources/app/bin/code")
            command.arguments = ["--goto", "\(file.path):\(line)"]
            if (try? command.run()) != nil { return true }
        }
        NSWorkspace.shared.open([file], withApplicationAt: app, configuration: NSWorkspace.OpenConfiguration())
        return true
    }

    /// `folder`, then the ones above it up to the top of its git checkout; only `folder` outside of one.
    static func upToCheckout(_ folder: String, fileManager: FileManager = .default) -> [String] {
        var out: [String] = [], at = URL(fileURLWithPath: folder).standardizedFileURL
        while true {
            out.append(at.path)
            if fileManager.fileExists(atPath: at.appending(path: ".git").path) { return out }
            if at.path == "/" || out.count > 40 { return [out[0]] }
            at.deleteLastPathComponent()
        }
    }
}

extension AppModel {
    var canOpenInEditor: Bool { !isRemote && CodeEditor.app != nil }

    /// The checkout Claude works in now, else the thread's folder.
    func openInEditor(_ thread: CcxThread) {
        Task {
            await findFolders(ofThread: thread.id)
            let folder = workingFolders[thread.id]?.last ?? thread.workingDirectory
            guard let folder, FileManager.default.fileExists(atPath: folder) else {
                store.toast = Toast(message: "This thread has no folder", kind: .info)
                return
            }
            CodeEditor.open(URL(fileURLWithPath: folder))
        }
    }

    /// Claude moves on from the folder it was started in, and the paths it prints are relative to where it is.
    func findFolders(ofThread id: String) async {
        guard !isRemote, daemon.supports("thread.folder"), let folder = try? await api.threadFolder(id: id) else { return }
        workingFolders[id] = CodeEditor.upToCheckout(folder)
    }

    /// Shows a file of this Mac: Markdown in the app, other text in VS Code. false: neither.
    func showFile(_ file: URL, line: Int?) -> Bool {
        if MarkdownLink.extensions.contains(file.pathExtension.lowercased()) {
            peek(file.path)
            return true
        }
        return CodeEditor.takes(file) && openText(file, line)
    }

    /// A path that is not in the folders known so far: looked for where Claude is now, and said when it is not there.
    func openPath(_ address: String, ofThread id: String?) {
        Task {
            if let id { await findFolders(ofThread: id) }
            let folders = id.flatMap { workingFolders[$0] } ?? []
            if let file = TerminalPath.file(linked: address, folders: folders) {
                if !showFile(file, line: CodeEditor.line(in: address)) { showInFinder(file) }
            } else {
                store.toast = Toast(message: "File not found: \(address.removingPercentEncoding ?? address)", kind: .info)
            }
        }
    }
}
