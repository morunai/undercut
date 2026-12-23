import SwiftUI

/// Rename / delete for a thread or a project: a rename alert with a text field, and a delete sheet built from the
/// daemon's delete preview (`DeleteSheet`). Shared by the lists (swipe actions, context menus) and the thread
/// screen's "…" menu.
enum ManagedObject: Identifiable, Hashable {
    case thread(id: String, title: String)
    case project(id: String, name: String)
    /// A thread group: rename only (its delete is a confirmation in the list, nothing to preview).
    case group(id: String, name: String)

    var id: String {
        switch self {
        case .thread(let id, _): "thread-\(id)"
        case .project(let id, _): "project-\(id)"
        case .group(let id, _): "group-\(id)"
        }
    }

    var name: String {
        switch self {
        case .thread(_, let title): title
        case .project(_, let name), .group(_, let name): name
        }
    }

    var noun: String {
        switch self {
        case .thread: "thread"
        case .project: "project"
        case .group: "group"
        }
    }
}

struct ManageActions: ViewModifier {
    @Environment(AppStore.self) private var store
    @Binding var renaming: ManagedObject?
    @Binding var deleting: ManagedObject?
    var onDeleted: (ManagedObject) -> Void = { _ in }

    @State private var newName = ""

    func body(content: Content) -> some View {
        content
            .alert("Rename \(renaming?.noun ?? "")", isPresented: Binding(
                get: { renaming != nil }, set: { if !$0 { renaming = nil } }
            ), presenting: renaming) { object in
                TextField("Name", text: $newName)
                    .accessibilityIdentifier("rename.field")
                Button("Cancel", role: .cancel) {}
                Button("Rename") { rename(object) }
                    .disabled(newName.allSatisfy(\.isWhitespace))
                    .accessibilityIdentifier("rename.confirm")
            }
            .onChange(of: renaming) { _, object in newName = object?.name ?? "" }
            .sheet(item: $deleting) { object in
                DeleteSheet(object: object, onDeleted: onDeleted)
            }
    }

    private func rename(_ object: ManagedObject) {
        let name = newName
        Task {
            switch object {
            case .thread(let id, _): await store.renameThread(id, to: name)
            case .project(let id, _): await store.renameProject(id, to: name)
            case .group(let id, _): await store.renameGroup(id, to: name)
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
