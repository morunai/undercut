import SwiftUI

/// Rename / delete for a thread or a project: a rename alert with a text field, a delete confirmation, and a
/// second confirmation when the daemon refuses (unmerged branch, project with threads). Shared by the lists
/// (swipe actions, context menus) and the thread screen's "…" menu.
enum ManagedObject: Identifiable, Hashable {
    case thread(id: String, title: String)
    case project(id: String, name: String)

    var id: String {
        switch self {
        case .thread(let id, _): "thread-\(id)"
        case .project(let id, _): "project-\(id)"
        }
    }

    var name: String {
        switch self {
        case .thread(_, let title): title
        case .project(_, let name): name
        }
    }

    var noun: String {
        switch self {
        case .thread: "thread"
        case .project: "project"
        }
    }
}

struct ManageActions: ViewModifier {
    @Environment(AppStore.self) private var store
    @Binding var renaming: ManagedObject?
    @Binding var deleting: ManagedObject?
    var onDeleted: (ManagedObject) -> Void = { _ in }

    @State private var newName = ""
    @State private var forceReason: String?
    @State private var forceTarget: ManagedObject?

    func body(content: Content) -> some View {
        content
            .alert("Rename \(renaming?.noun ?? "")", isPresented: Binding(
                get: { renaming != nil }, set: { if !$0 { renaming = nil } }
            ), presenting: renaming) { object in
                TextField("Name", text: $newName)
                    .accessibilityIdentifier("rename.field")
                Button("Cancel", role: .cancel) {}
                Button("Rename") { rename(object) }
                    .accessibilityIdentifier("rename.confirm")
            }
            .onChange(of: renaming) { _, object in newName = object?.name ?? "" }
            .confirmationDialog(deleteTitle(deleting), isPresented: Binding(
                get: { deleting != nil }, set: { if !$0 { deleting = nil } }
            ), titleVisibility: .visible, presenting: deleting) { object in
                Button("Delete", role: .destructive) { delete(object, force: false) }
                    .accessibilityIdentifier("delete.confirm")
                Button("Cancel", role: .cancel) {}
            } message: { object in
                Text(deleteMessage(object))
            }
            .confirmationDialog("Delete anyway?", isPresented: Binding(
                get: { forceTarget != nil }, set: { if !$0 { forceTarget = nil } }
            ), titleVisibility: .visible, presenting: forceTarget) { object in
                Button(forceButton(object), role: .destructive) { delete(object, force: true) }
                    .accessibilityIdentifier("delete.force")
                Button("Cancel", role: .cancel) {}
            } message: { _ in
                Text(forceReason ?? "")
            }
    }

    private func deleteTitle(_ object: ManagedObject?) -> String {
        guard let object else { return "" }
        return "Delete “\(object.name)”?"
    }

    private func deleteMessage(_ object: ManagedObject) -> String {
        switch object {
        case .thread:
            "Closes its terminal and removes its worktree if the branch is merged. The conversation stays in ~/.claude and can be resumed with claude --resume."
        case .project:
            "Removes the project from ccx. The folder on your Mac is not touched."
        }
    }

    private func forceButton(_ object: ManagedObject) -> String {
        switch object {
        case .thread: "Delete and discard the branch"
        case .project: "Delete the project and its threads"
        }
    }

    private func forceMessage(_ object: ManagedObject, daemonReason: String) -> String {
        switch object {
        case .thread:
            return daemonReason
        case .project(let id, _):
            let n = store.state.threads(inProject: id).count
            return "It still has \(n) thread\(n == 1 ? "" : "s"). Delete \(n == 1 ? "it" : "them") too? Their terminals close; worktrees with uncommitted or unmerged work stay on disk with their branches."
        }
    }

    private func rename(_ object: ManagedObject) {
        let name = newName
        Task {
            switch object {
            case .thread(let id, _): await store.renameThread(id, to: name)
            case .project(let id, _): await store.renameProject(id, to: name)
            }
        }
    }

    private func delete(_ object: ManagedObject, force: Bool) {
        Task {
            let outcome: DeleteOutcome = switch object {
            case .thread(let id, _): await store.deleteThread(id, force: force)
            case .project(let id, _): await store.deleteProject(id, force: force)
            }
            switch outcome {
            case .deleted:
                onDeleted(object)
            case .needsForce(let reason):
                forceReason = forceMessage(object, daemonReason: reason)
                forceTarget = object
            case .failed(let why):
                store.lastError = why
            }
        }
    }
}

extension View {
    func manageActions(renaming: Binding<ManagedObject?>, deleting: Binding<ManagedObject?>,
                       onDeleted: @escaping (ManagedObject) -> Void = { _ in }) -> some View {
        modifier(ManageActions(renaming: renaming, deleting: deleting, onDeleted: onDeleted))
    }
}
