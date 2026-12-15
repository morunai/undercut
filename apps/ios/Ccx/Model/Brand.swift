import Foundation

/// The product name a person reads, shared by the iOS and macOS apps. Only prose uses it: the `ccx` command, bundle
/// ids (`dev.ccx.*`), `CCX_*` variables, `~/.ccx`, storage keys and protocol prefixes keep their names.
enum Brand {
    static let name = "Undercut"
    /// Shown in the macOS About panel (project.yml copyright) and the iOS settings / pairing footer.
    static let disclaimer = "Unofficial; not affiliated with Anthropic."
}
