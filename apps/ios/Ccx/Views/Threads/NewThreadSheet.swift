import SwiftUI

/// What "+" on a project offers (QA P1 #3): a labeled choice, Claude first, instead of a hidden long press.
enum NewThreadChoice: String, CaseIterable, Identifiable, Sendable {
    case claude, terminal, worktree

    var id: String { rawValue }

    var title: String { title(CodingAgent.claude) }

    /// `agent`: who works in it (`AppStore.newThreadAgent`).
    func title(_ agent: String) -> String {
        switch self {
        case .claude: "New \(CodingAgent.name(agent)) Thread"
        case .terminal: "New Terminal"
        case .worktree: "New Worktree…"
        }
    }

    func subtitle(_ agent: String) -> String {
        switch self {
        case .claude: "\(CodingAgent.product(agent)) in the project folder. Chat here or in its terminal."
        case .terminal: "A shell in the project folder. Start Claude in it any time."
        case .worktree: "Its own folder on a branch you pick, so work doesn't collide."
        }
    }

    func symbol(_ agent: String) -> String {
        switch self {
        case .claude: CodingAgent.symbol(agent)
        case .terminal: "apple.terminal"
        case .worktree: "arrow.triangle.branch"
        }
    }

    /// Workspace projects (a folder of repos) have no single repo to branch.
    static func available(isWorkspace: Bool) -> [NewThreadChoice] {
        isWorkspace ? [.claude, .terminal] : [.claude, .terminal, .worktree]
    }

    /// The request for the immediate choices; nil for the worktree, which asks for a branch first.
    var immediate: (kind: NewThreadKind, worktree: Bool)? {
        switch self {
        case .claude: (.task, false)
        case .terminal: (.terminal, false)
        case .worktree: nil
        }
    }
}

struct NewThreadSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let projectId: String
    /// "+" on a group's header: the new thread goes into that group (api-changes §10).
    var groupId: String? = nil
    /// Called with the new thread's id: the list closes the sheet and opens it.
    let created: (String) -> Void

    @State private var path: [Step] = []
    @State private var creating: NewThreadChoice?

    enum Step: Hashable {
        case branches
        case createFrom(String)
        case newGroup
    }

    var body: some View {
        let isWorkspace = store.state.project(projectId)?.isWorkspace == true
        NavigationStack(path: $path) {
            // An error card or a larger text size makes the choices scroll instead of hiding the last ones.
            ScrollView {
                VStack(spacing: CCXSpace.s10) {
                    AgentSwitch(projectId: projectId)
                        .disabled(creating != nil || store.isOffline)
                    ForEach(NewThreadChoice.available(isWorkspace: isWorkspace)) { choice in
                        Button { pick(choice) } label: {
                            ChoiceRow(choice: choice, agent: store.newThreadAgent(projectId), primary: choice == .claude, busy: creating == choice)
                        }
                        .buttonStyle(.plain)
                        .disabled(creating != nil || store.isOffline)
                        .accessibilityIdentifier("new.\(choice.rawValue)")
                    }
                    if group == nil {
                        Button { path.append(.newGroup) } label: {
                            Label("New Group…", systemImage: "folder.badge.plus")
                                .font(CCXFont.bodyStrong)
                                .frame(maxWidth: .infinity, minHeight: CCXSize.touchTarget)
                                .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(Color.ccxTextPrimary)
                        .disabled(creating != nil || store.isOffline)
                        .accessibilityIdentifier("new.group")
                    }
                }
                .padding(.horizontal, CCXSpace.s16)
                .padding(.top, CCXSpace.s8)
            }
            .scrollBounceBehavior(.basedOnSize)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
            .background(Color.ccxSurfaceRaised)
            .navigationDestination(for: Step.self) { step in
                switch step {
                case .branches:
                    BranchPickerView(projectId: projectId, create: create(_:_:), createNew: { path.append(.createFrom($0)) })
                case .createFrom(let name):
                    CreateFromView(projectId: projectId, newBranch: name, create: create(_:_:))
                case .newGroup:
                    GroupEditorView(projectId: projectId) { _ in dismiss() }
                }
            }
        }
        .presentationDetents(detents(isWorkspace: isWorkspace))
        .sheetSurface()
        .accessibilityIdentifier("new.sheet")
        .task { await store.refreshAgents() }
    }

    private var group: ThreadGroup? { groupId.flatMap { store.state.group($0) } }

    private var title: String {
        if let group { return "New in \(group.name)" }
        return "New in \(store.state.project(projectId)?.name ?? "project")"
    }

    private func detents(isWorkspace: Bool) -> Set<PresentationDetent> {
        if path.last == .newGroup { return [.height(400), .large] }
        guard path.isEmpty else { return [.large] }
        let others = store.otherAgents
        let height: CGFloat = (isWorkspace ? 300 : 380) + (group == nil ? CCXSize.touchTarget + CCXSpace.s10 : 0)
            + (others.isEmpty ? 0 : Metrics.minTap + CCXSpace.s10) + (others.allSatisfy(\.ready) ? 0 : CCXSpace.s40)
        return [.height(height), .large]
    }

    private func pick(_ choice: NewThreadChoice) {
        guard let request = choice.immediate else { return path.append(.branches) }
        creating = choice
        Task {
            let id = await store.createThread(projectId: projectId, kind: request.kind, worktree: request.worktree,
                                              groupId: groupId)
            creating = nil
            if let id { created(id) }
        }
    }

    /// The worktree screens: Claude or a terminal, on `branch`.
    private func create(_ kind: NewThreadKind, _ branch: BranchChoice) async {
        if let id = await store.createThread(projectId: projectId, kind: kind, worktree: true, branch: branch,
                                             groupId: groupId) {
            created(id)
        }
    }
}

private struct ChoiceRow: View {
    let choice: NewThreadChoice
    let agent: String
    let primary: Bool
    let busy: Bool

    var body: some View {
        HStack(spacing: CCXSpace.s12) {
            Image(systemName: choice.symbol(agent))
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(primary ? Color.ccxActionPrimaryFg : Color.ccxTextPrimary)
                .frame(width: 40, height: 40)
                .background(primary ? Color.ccxActionPrimaryBg : Color.ccxFillSelected,
                            in: .rect(cornerRadius: CCXRadius.md, style: .continuous))
            VStack(alignment: .leading, spacing: CCXSpace.s2) {
                Text(choice.title(agent))
                    .font(CCXFont.bodyStrong)
                    .foregroundStyle(Color.ccxTextPrimary)
                Text(choice.subtitle(agent))
                    .font(CCXFont.meta)
                    .foregroundStyle(Color.ccxTextSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: CCXSpace.s8)
            if busy {
                ProgressView()
            } else {
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Color.ccxTextTertiary)
            }
        }
        .padding(CCXSpace.s12)
        .background(Color.ccxFillHover, in: .rect(cornerRadius: CCXRadius.xl, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: CCXRadius.xl, style: .continuous)
            .stroke(Color.ccxBorderSubtle, lineWidth: Metrics.hairline))
        .contentShape(.rect)
    }
}

// MARK: - Worktree: pick a branch

/// One searchable list of branches (local first, remote tagged, ones checked out elsewhere disabled). Picking one
/// starts a worktree on it; a name that doesn't exist offers "Create new branch".
private struct BranchPickerView: View {
    @Environment(AppStore.self) private var store
    let projectId: String
    let create: (NewThreadKind, BranchChoice) async -> Void
    let createNew: (String) -> Void

    @State private var query = ""
    @State private var list: BranchList?
    /// The daemon's own answer for a query (`?q=` is fuzzy: `rmt` finds `origin/remote-only`), best match first.
    @State private var answered: (query: String, branches: [BranchInfo])?
    @State private var error: String?
    @State private var selected: BranchInfo?
    @State private var kind: NewThreadKind = .task
    @State private var creating = false

    var body: some View {
        let branches = answered.flatMap { $0.query == query && !query.isEmpty ? $0.branches : nil }
            ?? list?.ordered(matching: query) ?? []
        let typed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let exists = list?.contains(typed) ?? false
        let existingNames = Set((list?.branches ?? []).flatMap { [$0.name, $0.shortName] })
                List {
            Section {
                Picker("Start", selection: $kind) {
                    Text(CodingAgent.name(store.newThreadAgent(projectId))).tag(NewThreadKind.task)
                    Text("Terminal").tag(NewThreadKind.terminal)
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
                .accessibilityIdentifier("worktree.kind")
            }
            if let error {
                Label(error, systemImage: "exclamationmark.triangle.fill")
                    .font(CCXFont.meta)
                    .foregroundStyle(CCXStatus.failed.fg)
                    .listRowBackground(Color.ccxFillHover)
            }
            let local = branches.filter { !$0.isRemote }
            let remote = branches.filter(\.isRemote)
            if !local.isEmpty {
                Section { ForEach(local) { row($0) } } header: { SectionLabel(text: "Branches") }
            }
            if !remote.isEmpty {
                Section { ForEach(remote) { row($0) } } header: { SectionLabel(text: "Remote") }
            }
            if !typed.isEmpty && !exists {
                let problem = BranchNames.problem(typed, existing: existingNames)
                Section {
                    Button { createNew(typed) } label: {
                        VStack(alignment: .leading, spacing: CCXSpace.s2) {
                            Label("Create New Branch “\(typed)”", systemImage: "plus")
                                .font(CCXFont.row)
                                .foregroundStyle(problem == nil ? Color.ccxTextPrimary : Color.ccxTextTertiary)
                            if let problem {
                                Text(problem).font(CCXFont.meta).foregroundStyle(CCXStatus.needsInput.fg)
                            }
                        }
                    }
                    .disabled(problem != nil)
                    .listRowBackground(Color.ccxFillHover)
                    .accessibilityIdentifier("worktree.createNew")
                }
            }
            if list != nil && branches.isEmpty && typed.isEmpty {
                Text("No branches found.").foregroundStyle(Color.ccxTextTertiary)
                    .listRowBackground(Color.ccxFillHover)
            }
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(.compact)
        .contentMargins(.top, CCXSpace.s8, for: .scrollContent)
        .scrollContentBackground(.hidden)
        .background(Color.ccxSurfaceRaised)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search or name a new branch")
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .overlay { if list == nil && error == nil { ProgressView() } }
        .navigationTitle("Worktree Branch")
        .navigationBarTitleDisplayMode(.inline)
        // The Create button lives at the bottom, where it stays while the search field is active.
        .safeAreaInset(edge: .bottom, spacing: 0) {
            CreateBar(hint: hint, title: selected?.externalFolder != nil ? "Open Thread There" : "Create Worktree",
                      enabled: selected != nil, creating: creating, id: "worktree.create") {
                guard let selected else { return }
                creating = true
                Task {
                    await create(kind, selected.externalFolder.map(BranchChoice.folder) ?? .existing(selected.name))
                    creating = false
                }
            }
        }
        .task(id: query) {
            // Typing narrows locally at once; the daemon is asked after a short pause (`?q=`).
            if list != nil { try? await Task.sleep(for: .milliseconds(250)) }
            if Task.isCancelled { return }
            do {
                let fresh = try await store.branches(projectId: projectId, query: query)
                list = list.map { $0.merging(fresh) } ?? fresh
                answered = (query, fresh.branches)
                error = nil
            } catch {
                if Task.isCancelled { return } // typed on
                self.error = AppError("Couldn't list branches", error).message
                if list == nil { list = .empty(projectId) }
            }
        }
    }

    private var hint: String {
        if let selected, let folder = selected.externalFolder { return "Opens in its existing folder \(Format.shortPath(folder))." }
        if let selected { return "A new worktree folder on \(selected.isRemote ? "a local copy of " : "")\(selected.name)." }
        return "Pick a branch, or type a new name."
    }

    private func row(_ b: BranchInfo) -> some View {
        Button {
            selected = selected == b ? nil : b
        } label: {
            HStack(spacing: CCXSpace.s10) {
                Image(systemName: b.isRemote ? "cloud" : "arrow.triangle.branch")
                    .font(.system(size: 13))
                    .foregroundStyle(Color.ccxTextTertiary)
                    .frame(width: 18)
                VStack(alignment: .leading, spacing: CCXSpace.s2) {
                    HStack(spacing: CCXSpace.s6) {
                        Text(b.name)
                            .font(CCXFont.monoCode)
                            .foregroundStyle(b.isUnavailable ? Color.ccxTextTertiary : Color.ccxTextPrimary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        if b.isRemote {
                            Text("remote")
                                .font(CCXFont.eyebrow)
                                .foregroundStyle(Color.ccxTextSecondary)
                                .padding(.horizontal, CCXSpace.s6)
                                .padding(.vertical, 1)
                                .background(Color.ccxFillSelected, in: .capsule)
                        }
                    }
                    if b.hasLocal == true && b.checkedOutAt == nil {
                        Text("Has a local branch \(b.shortName): pick that one")
                            .font(CCXFont.meta)
                            .foregroundStyle(Color.ccxTextTertiary)
                            .lineLimit(1)
                    } else if let folder = b.externalFolder {
                        Text("In \(Format.shortPath(folder)) · opens there")
                            .font(CCXFont.meta)
                            .foregroundStyle(Color.ccxTextTertiary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    } else if b.isUnavailable {
                        Text("Checked out in \(b.checkedOutAt.map(Format.shortPath) ?? "the project folder")")
                            .font(CCXFont.meta)
                            .foregroundStyle(Color.ccxTextTertiary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    } else if let updated = b.lastCommitAt {
                        Text([b.subject, Format.ago(Date(epochMs: updated))].compactMap { $0 }.joined(separator: " · "))
                            .lineLimit(1)
                            .font(CCXFont.meta)
                            .foregroundStyle(Color.ccxTextTertiary)
                    }
                }
                Spacer(minLength: 0)
                if selected == b {
                    Image(systemName: "checkmark").font(.system(size: 15, weight: .semibold)).foregroundStyle(Color.ccxTextPrimary)
                }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(b.isUnavailable)
        .listRowBackground(Color.ccxFillHover)
        .accessibilityIdentifier("branch.\(b.name)")
    }
}

// MARK: - Worktree: create a new branch from…

private struct CreateFromView: View {
    @Environment(AppStore.self) private var store
    let projectId: String
    let newBranch: String
    let create: (NewThreadKind, BranchChoice) async -> Void

    @State private var query = ""
    @State private var list: BranchList?
    @State private var base: String?
    @State private var fetchFirst = true
    @State private var kind: NewThreadKind = .task
    @State private var creating = false
    @State private var error: String?

    var body: some View {
        let branches = list?.ordered(matching: query) ?? []
        List {
            Section {
                HStack(spacing: CCXSpace.s10) {
                    Image(systemName: "plus.circle.fill").foregroundStyle(Color.ccxTextPrimary)
                    Text(newBranch).font(CCXFont.monoCode).foregroundStyle(Color.ccxTextPrimary)
                }
                .listRowBackground(Color.ccxFillHover)
                Toggle(isOn: $fetchFirst) {
                    VStack(alignment: .leading, spacing: CCXSpace.s2) {
                        Text("Fetch latest first").font(CCXFont.row)
                        Text("Update remote branches before branching off.").font(CCXFont.meta).foregroundStyle(Color.ccxTextTertiary)
                    }
                }
                .tint(Color.ccxStatusDoneDot)
                .listRowBackground(Color.ccxFillHover)
                .accessibilityIdentifier("worktree.fetch")
            } header: {
                SectionLabel(text: "New branch")
            }
            Section {
                Picker("Start", selection: $kind) {
                    Text(CodingAgent.name(store.newThreadAgent(projectId))).tag(NewThreadKind.task)
                    Text("Terminal").tag(NewThreadKind.terminal)
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())
            }
            if let chips = list?.baseChips, !chips.isEmpty, query.isEmpty {
                Section {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: CCXSpace.s8) {
                            ForEach(chips, id: \.self) { chip in
                                Button { base = chip } label: {
                                    Text(chip == list?.currentHead && chip != list?.defaultBranch ? "\(chip) (HEAD)" : chip)
                                        .font(CCXFont.monoId)
                                        .padding(.horizontal, CCXSpace.s12)
                                        .padding(.vertical, CCXSpace.s6)
                                        .foregroundStyle(base == chip ? Color.ccxActionPrimaryFg : Color.ccxTextPrimary)
                                        .background(base == chip ? Color.ccxActionPrimaryBg : Color.ccxFillSelected, in: .capsule)
                                        .frame(minHeight: Metrics.minTap)
                                        .contentShape(.rect)
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(base == chip ? .isSelected : [])
                                .accessibilityIdentifier("base.chip.\(chip)")
                            }
                        }
                    }
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                } header: {
                    SectionLabel(text: "Create from")
                }
            }
            Section {
                ForEach(branches) { b in
                    Button { base = b.name } label: {
                        HStack(spacing: CCXSpace.s10) {
                            Image(systemName: b.isRemote ? "cloud" : "arrow.triangle.branch")
                                .font(.system(size: 13)).foregroundStyle(Color.ccxTextTertiary).frame(width: 18)
                            Text(b.name).font(CCXFont.monoCode).foregroundStyle(Color.ccxTextPrimary).lineLimit(1)
                            if b.name == list?.defaultBranch {
                                Text("default").font(CCXFont.eyebrow).foregroundStyle(Color.ccxTextSecondary)
                                    .padding(.horizontal, CCXSpace.s6).padding(.vertical, 1)
                                    .background(Color.ccxFillSelected, in: .capsule)
                            }
                            Spacer(minLength: 0)
                            if base == b.name {
                                Image(systemName: "checkmark").font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(Color.ccxTextPrimary)
                            }
                        }
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .listRowBackground(Color.ccxFillHover)
                    .accessibilityIdentifier("base.\(b.name)")
                }
            } header: {
                if !(list?.baseChips.isEmpty ?? true) && query.isEmpty { SectionLabel(text: "All branches") }
                else { SectionLabel(text: "Create from") }
            }
            if let error {
                Label(error, systemImage: "exclamationmark.triangle.fill")
                    .font(CCXFont.meta).foregroundStyle(CCXStatus.failed.fg)
                    .listRowBackground(Color.ccxFillHover)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Color.ccxSurfaceRaised)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .automatic), prompt: "Search branches")
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .overlay { if list == nil && error == nil { ProgressView() } }
        .navigationTitle("Create From")
        .navigationBarTitleDisplayMode(.inline)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            CreateBar(hint: base.map { "New branch \(newBranch) from \($0)\(fetchFirst ? ", fetched first" : "")." } ?? "Pick where it starts.",
                      title: "Create Branch and Worktree", enabled: base != nil, creating: creating, id: "worktree.createFrom") {
                guard let base else { return }
                creating = true
                Task {
                    await create(kind, .new(name: newBranch, baseRef: base, fetch: fetchFirst))
                    creating = false
                }
            }
        }
        .task {
            do {
                let fresh = try await store.branches(projectId: projectId)
                list = fresh
                if base == nil { base = fresh.suggestedBase }
            } catch {
                self.error = AppError("Couldn't list branches", error).message
                list = .empty(projectId)
            }
        }
    }
}

/// Bottom bar with what will happen and the Create button (disabled until a branch is chosen).
private struct CreateBar: View {
    let hint: String
    let title: String
    let enabled: Bool
    let creating: Bool
    let id: String
    let action: () -> Void

    var body: some View {
        VStack(spacing: CCXSpace.s8) {
            Text(hint)
                .font(CCXFont.meta)
                .foregroundStyle(Color.ccxTextTertiary)
                .lineLimit(2)
                .truncationMode(.middle)
                .multilineTextAlignment(.center)
            Button(action: action) {
                HStack(spacing: CCXSpace.s8) {
                    if creating { ProgressView().controlSize(.small) }
                    Text(title).font(CCXFont.bodyStrong)
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(.primaryAction)
            .controlSize(.large)
            .disabled(!enabled || creating)
            .accessibilityIdentifier(id)
        }
        .padding(.horizontal, CCXSpace.s16)
        .padding(.top, CCXSpace.s8)
        .padding(.bottom, CCXSpace.s8)
        .background(Color.ccxSurfaceRaised)
    }
}

extension ListBranchesResponse {
    static func empty(_ projectId: String) -> ListBranchesResponse {
        ListBranchesResponse(branches: [], currentHead: nil, defaultBranch: nil, projectID: projectId, suggested: nil, truncated: false)
    }
}
