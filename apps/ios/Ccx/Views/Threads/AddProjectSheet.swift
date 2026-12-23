import SwiftUI

/// Add Project: walk through the Mac's folders and take the one you are in.
struct AddProjectSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let added: (Project) -> Void

    @State private var folder: DirListResponse?
    /// The folder asked for: its rows stay out of reach until it is here.
    @State private var opening: String?
    @State private var problem: String?
    @State private var query = ""
    @State private var adding = false

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                List {
                    if let folder, let parent = folder.parent, query.isEmpty {
                        row(symbol: "arrow.turn.left.up", title: name(of: parent, home: folder.home), id: "up") { open(parent) }
                            .accessibilityLabel("Up to \(name(of: parent, home: folder.home))")
                    }
                    ForEach(shown, id: \.name) { entry in
                        let path = ((folder?.path ?? "/") as NSString).appendingPathComponent(entry.name)
                        row(symbol: "folder", title: entry.name, note: project(at: path) == nil ? nil : "Added",
                            id: "open.\(entry.name)") { open(path) }
                    }
                    if folder != nil, shown.isEmpty {
                        Text(query.isEmpty ? "No folders in here." : "No folder with that name in here.")
                            .font(.callout)
                            .foregroundStyle(Color.ccxTextTertiary)
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                    if folder?.truncated == true, query.isEmpty {
                        Text("Only the first entries of this folder are shown.")
                            .font(CCXFont.meta)
                            .foregroundStyle(Color.ccxTextTertiary)
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .disabled(opening != nil || adding)
                .onChange(of: folder?.path) { _, _ in
                    if let first = folder?.parent == nil ? shown.first.map({ "open.\($0.name)" }) : "up" { proxy.scrollTo(first, anchor: .top) }
                }
            }
            .background(Color.ccxSurfaceRaised)
            .overlay { if folder == nil, problem == nil { ProgressView() } }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Find in this folder")
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .navigationTitle(folder.map { name(of: $0.path, home: $0.home) } ?? "Add Project")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                if opening != nil, folder != nil { ToolbarItem(placement: .topBarTrailing) { ProgressView() } }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { bar }
        }
        .presentationDetents([.large])
        .sheetSurface()
        .interactiveDismissDisabled(adding)
        .task { if folder == nil { open(start) } }
        .accessibilityIdentifier("project.add.sheet")
    }

    private var bar: some View {
        VStack(alignment: .leading, spacing: CCXSpace.s10) {
            if let problem {
                HStack {
                    Text(problem).font(CCXFont.meta).foregroundStyle(CCXStatus.needsInput.fg)
                    Spacer()
                    if folder == nil { Button("Try Again") { open("~") }.buttonStyle(.quietAction).controlSize(.small) }
                }
            } else {
                Text(hint)
                    .font(CCXFont.meta)
                    .foregroundStyle(Color.ccxTextTertiary)
                    .lineLimit(2)
                    .truncationMode(.middle)
            }
            Button { add() } label: {
                Group {
                    if adding { ProgressView() } else { Text(here == nil ? "Add This Folder" : "Open Project") }
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(.primaryAction)
            .disabled(!canAdd)
            .accessibilityIdentifier("project.add.confirm")
        }
        .padding(CCXSpace.s16)
        .background(Color.ccxSurfaceRaised)
    }

    private func row(symbol: String, title: String, note: String? = nil, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: CCXSpace.s12) {
                Image(systemName: symbol).foregroundStyle(Color.ccxTextSecondary).frame(width: CCXSpace.s24)
                Text(title).font(.callout).foregroundStyle(Color.ccxTextPrimary).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: CCXSpace.s8)
                if let note { Text(note).font(CCXFont.meta).foregroundStyle(Color.ccxTextTertiary) }
                if id != "up" {
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Color.ccxTextTertiary)
                }
            }
            .frame(maxWidth: .infinity, minHeight: CCXSize.touchTarget, alignment: .leading)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .id(id)
        .accessibilityIdentifier("project.add.\(id)")
    }

    // MARK: What it says

    private var shown: [DirEntry] {
        let folders = folder?.entries.filter { $0.kind == .dir } ?? []
        return query.isEmpty ? folders : folders.filter { $0.name.localizedStandardContains(query) }
    }

    /// The project this folder is already.
    private var here: Project? { folder.flatMap { project(at: $0.path) } }

    private func project(at path: String) -> Project? { store.state.projects.first { !$0.isHome && $0.repoPath == path } }

    /// The home folder and the disk itself are no projects: every thread would see everything.
    private var canAdd: Bool {
        guard let folder, opening == nil, !adding, !store.isOffline else { return false }
        return folder.path != folder.home && folder.parent != nil
    }

    private var hint: String {
        guard let folder else { return " " }
        if folder.path == folder.home || folder.parent == nil { return "Open the folder of your project." }
        return Format.shortPath(folder.path)
    }

    private func name(of path: String, home: String) -> String {
        path == home ? "Home" : path == "/" ? "Macintosh HD" : (path as NSString).lastPathComponent
    }

    // MARK: What it does

    /// Beside the newest project: the next one is mostly there too.
    private var start: String {
        let newest = store.state.projects.filter { !$0.isHome }.max { $0.createdAt < $1.createdAt }
        return newest.map { ($0.repoPath as NSString).deletingLastPathComponent } ?? "~"
    }

    private func open(_ path: String) {
        opening = path
        problem = nil
        Task {
            do {
                let fresh = try await store.listFolder(path)
                guard opening == path else { return }
                query = ""
                folder = fresh
            } catch {
                guard opening == path else { return }
                // Beside a project that is on a disk not connected now: from home instead.
                if folder == nil, path != "~" { return open("~") }
                problem = AppError("Couldn't open the folder", error).message
            }
            opening = nil
        }
    }

    private func add() {
        if let here { return added(here) }
        guard let folder else { return }
        adding = true
        Task {
            let project = await store.addProject(path: folder.path)
            adding = false
            if let project { added(project) }
        }
    }
}
