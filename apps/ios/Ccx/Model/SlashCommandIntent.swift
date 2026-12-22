/// When composer text is a slash command. Typing "/" into an empty field (one keystroke) or picking "Slash command"
/// is the user asking for one; pasted text that happens to start with "/" (a path) is not, and the daemon then
/// sends it as an ordinary prompt. Removing the leading "/" ends command mode.
enum SlashCommandIntent {
    static func after(edit old: String, to new: String, wasCommand: Bool) -> Bool {
        guard new.hasPrefix("/") else { return false }
        if wasCommand { return true }
        return old.isEmpty && new == "/"
    }
}
