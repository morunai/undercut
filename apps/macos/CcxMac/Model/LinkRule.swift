import AppKit

/// What a click on a link may do. A link's words need not say where it leads: a file is shown and never run.
enum LinkRule {
    /// Files that run or lead elsewhere when opened, also without being executable.
    static let running: Set<String> = ["command", "terminal", "tool", "workflow", "inetloc", "fileloc", "webloc"]

    /// Opening it would run something: an app or another package, a program, a script.
    static func runs(_ file: URL) -> Bool {
        let target = file.resolvingSymlinksInPath()
        if [file, target].contains(where: { running.contains($0.pathExtension.lowercased()) }) { return true }
        var isFolder: ObjCBool = false
        guard FileManager.default.fileExists(atPath: target.path, isDirectory: &isFolder) else { return false }
        return isFolder.boolValue ? NSWorkspace.shared.isFilePackage(atPath: target.path)
            : FileManager.default.isExecutableFile(atPath: target.path)
    }

    /// Opens a file in its app, or selects it in Finder when opening would run it.
    static func show(_ file: URL) {
        if runs(file) { NSWorkspace.shared.activateFileViewerSelecting([file]) } else { NSWorkspace.shared.open(file) }
    }
}
