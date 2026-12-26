import SwiftUI

/// Branch names git accepts (`git check-ref-format --branch`, the common rules): nil when fine, else why not.
enum BranchName {
    static func problem(_ name: String) -> String? {
        let n = name
        if n.isEmpty { return nil }
        if n.contains(where: { $0.isWhitespace }) { return "Branch names can't contain spaces." }
        for bad in ["~", "^", ":", "?", "*", "[", "\\"] where n.contains(bad) {
            return "Branch names can't contain “\(bad)”."
        }
        if n.contains("..") { return "Branch names can't contain “..”." }
        if n.contains("@{") { return "Branch names can't contain “@{”." }
        if n.contains("//") { return "Branch names can't contain “//”." }
        if n.hasPrefix("-") { return "Branch names can't start with “-”." }
        if n.hasPrefix("/") || n.hasSuffix("/") { return "Branch names can't start or end with “/”." }
        if n.hasSuffix(".") || n.hasSuffix(".lock") { return "Branch names can't end with “.” or “.lock”." }
        if n == "@" || n == "HEAD" { return "“\(n)” is reserved by git." }
        if n.split(separator: "/").contains(where: { $0.hasPrefix(".") }) { return "No part of a branch name can start with “.”." }
        if n.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) { return "Branch names can't contain control characters." }
        return nil
    }
}

/// The branch list for the worktree picker: loads `GET /v1/projects/:id/branches?q=` as the user types.
@MainActor
@Observable
final class BranchPickerModel {
    let projectId: String
    var query = ""
    private(set) var branches: [BranchInfo] = []
    /// Every branch (the unfiltered load): what "Create from" offers.
    private(set) var allBranches: [BranchInfo] = []
    private(set) var defaultBranch: String?
    private(set) var currentHead: String?
    private(set) var loaded = false
    private(set) var problem: String?
    @ObservationIgnored private let api: any DaemonAPI
    @ObservationIgnored private var task: Task<Void, Never>?

    init(projectId: String, api: any DaemonAPI) {
        self.projectId = projectId
        self.api = api
    }

    var hasRemote: Bool { allBranches.contains(where: \.isRemote) }

    func load(debounce: Bool = false) {
        task?.cancel()
        let q = query.trimmingCharacters(in: .whitespaces)
        task = Task { [weak self] in
            if debounce { try? await Task.sleep(for: .milliseconds(120)) }
            guard let self, !Task.isCancelled else { return }
            do {
                let r = try await self.api.listBranches(projectId: self.projectId, query: q.isEmpty ? nil : q, title: nil)
                guard !Task.isCancelled else { return }
                guard q == self.query.trimmingCharacters(in: .whitespaces) else { return }
                self.branches = q.isEmpty ? Self.emptyOrder(r) : r.branches
                if q.isEmpty { self.allBranches = Self.emptyOrder(r) }
                if q.isEmpty || self.defaultBranch == nil {
                    self.defaultBranch = r.defaultBranch
                    self.currentHead = r.currentHead
                }
                self.problem = nil
            } catch {
                self.problem = ErrorText.humanize(error).sentence
            }
            self.loaded = true
        }
    }

    /// With an empty field: the default branch and the current HEAD first, then the daemon's order (recent first).
    static func emptyOrder(_ r: ListBranchesResponse) -> [BranchInfo] {
        var pinned: [String] = []
        for n in [r.defaultBranch, r.currentHead].compactMap({ $0 }) where !pinned.contains(n) { pinned.append(n) }
        let top = pinned.compactMap { name in r.branches.first { $0.name == name } }
        return top + r.branches.filter { b in !top.contains { $0.name == b.name } }
    }

    /// Whether the typed name is an existing branch (local name, or a remote's local name).
    func exactMatch(_ name: String) -> BranchInfo? {
        branches.first { $0.name == name || $0.localName == name }
    }
}

/// New Worktree Thread: one branch combobox. Type to filter local then remote branches; pick one to create the
/// worktree on it, or "+ Create new branch …" then choose what to create it from.
struct NewWorktreeSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var projectId: String
    @State private var picker: BranchPickerModel?
    /// The row picked by hand; nil: the best match, or before typing the first free branch.
    @State private var picked: Int?
    @State private var creating: String?
    @State private var busy = false
    @State private var error: String?
    @FocusState private var fieldFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 14, weight: .semibold)).foregroundStyle(Color.ccxAccentDefault)
                    .frame(width: 30, height: 30).background(Circle().fill(Color.ccxAccentDefault.opacity(0.14)))
                VStack(alignment: .leading, spacing: 1) {
                    Text(creating == nil ? "New Worktree Thread" : "Create “\(creating!)” from…").font(.system(size: 15, weight: .semibold))
                    Text(creating == nil ? "\(CodingAgent.name(model.newThreadAgent(projectId))) works in its own folder on this branch; your project folder stays as it is."
                                         : "The new branch starts at the commit you pick.")
                        .font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            if creating == nil { AgentSwitch(projectId: projectId, alignment: .leading) }
            if let picker {
                if let name = creating {
                    BaseStep(picker: picker, branch: name, busy: busy) { base, fetch in
                        create(.new(name: name, base: base, fetch: fetch))
                    } back: {
                        creating = nil
                        DispatchQueue.main.async { fieldFocused = true }
                    }
                } else {
                    branchStep(picker)
                }
            }
            if let error {
                Text(error).font(.system(size: 12)).foregroundStyle(Color.ccxStatusNeedsInputFg).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(20)
        .onAppear {
            let p = BranchPickerModel(projectId: projectId, api: model.api)
            picker = p
            p.load()
            fieldFocused = true
        }
        .onChange(of: model.automationBranchQuery) {
            if let q = model.automationBranchQuery { picker?.query = q; model.automationBranchQuery = nil }
        }
        .onChange(of: model.automationBranchCreate) {
            if let picker, case .create(let name, nil)? = Self.rows(picker).last { creating = name }
        }
    }

    @ViewBuilder
    private func branchStep(_ picker: BranchPickerModel) -> some View {
        @Bindable var picker = picker
        let rows = Self.rows(picker)
        let highlighted = picked ?? (picker.query.isEmpty ? Self.firstFree(rows) : 0)
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                TextField("Pick a branch or type a new name", text: $picker.query)
                    .textFieldStyle(.plain)
                    .font(.system(size: 13, design: .monospaced))
                    .focused($fieldFocused)
                    .onChange(of: picker.query) { picked = nil; picker.load(debounce: true) }
                    .onKeyPress(.downArrow) { picked = min(highlighted + 1, max(rows.count - 1, 0)); return .handled }
                    .onKeyPress(.upArrow) { picked = max(highlighted - 1, 0); return .handled }
                    .onKeyPress(.escape) { dismiss(); return .handled }
                    .onSubmit { if rows.indices.contains(highlighted) { choose(rows[highlighted]) } }
                    .accessibilityIdentifier("branch.field")
            }
            .padding(.horizontal, 10).frame(height: 32)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.black.opacity(0.3)))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color.ccxAccentDefault.opacity(0.6)))

            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 1) {
                        ForEach(Array(rows.enumerated()), id: \.element.id) { i, row in
                            BranchRowView(row: row, highlighted: i == highlighted, openThread: { id in
                                dismiss()
                                model.open(.thread(id))
                            }, openWorktree: { path in openIn(path) }) {
                                // A click picks the row; Return, the button or a double click does what the button says.
                                picked = i
                                if Click.count == 2 { choose(row) }
                            }
                            .id(row.id)
                        }
                        if rows.isEmpty {
                            Text(picker.loaded ? (picker.problem ?? "No branches") : "Loading branches…")
                                .font(.system(size: 12)).foregroundStyle(Chrome.textTertiary).padding(10)
                        }
                    }
                    .padding(4)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(height: 250)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.white.opacity(0.03)))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color.white.opacity(0.07)))
                .onChange(of: highlighted) { if rows.indices.contains(highlighted) { proxy.scrollTo(rows[highlighted].id) } }
            }
            HStack {
                if busy {
                    CreatingLabel()
                } else {
                    Text("↑↓ to move · Return to pick · Esc to close").font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                }
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(SecondaryButtonStyle())
                let row = rows.indices.contains(highlighted) ? rows[highlighted] : nil
                Button(row?.actionTitle ?? "Open Branch") { if let row { choose(row) } }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(busy || row?.pickable != true)
                    .accessibilityIdentifier("branch.confirm")
            }
        }
    }

    /// Where the list starts: a branch that is already open somewhere is not what New Worktree is about.
    static func firstFree(_ rows: [BranchRow]) -> Int {
        rows.firstIndex { if case .branch(let b, _, _) = $0 { b.checkedOutAt == nil } else { false } } ?? 0
    }

    /// The list rows for the current query: matching branches, then "+ Create new branch" when the name is new.
    static func rows(_ picker: BranchPickerModel) -> [BranchRow] {
        var out = picker.branches.map { BranchRow.branch($0, isDefault: $0.name == picker.defaultBranch, isHead: $0.name == picker.currentHead) }
        let typed = picker.query.trimmingCharacters(in: .whitespaces)
        if !typed.isEmpty, picker.exactMatch(typed) == nil {
            out.append(.create(typed, problem: BranchName.problem(typed)))
        }
        // When nothing else matches, the create row is the one Enter picks.
        return out
    }

    private func choose(_ row: BranchRow) {
        guard !busy else { return }
        switch row {
        case .branch(let b, _, _):
            if let at = b.checkedOutAt {
                if let tid = b.threadID, model.store.thread(tid) != nil {
                    dismiss()
                    model.open(.thread(tid))
                } else if b.external == true {
                    openIn(at)
                }
                return
            }
            create(.existing(b.name))
        case .create(let name, let problem):
            guard problem == nil else { return }
            creating = name
        }
    }

    /// What the request names: nothing for Claude.
    private var agent: String? { model.newThreadAgent(projectId) == CodingAgent.claude ? nil : model.newThreadAgent(projectId) }

    /// A branch checked out in a worktree made outside ccx: open a thread there (ccx never owns that folder).
    private func openIn(_ path: String) {
        guard !busy else { return }
        busy = true
        Task {
            if let t = await model.store.newThread(projectId: projectId, kind: .claude, inWorktree: path, agent: agent) {
                dismiss()
                model.open(.thread(t.id))
            }
            busy = false
        }
    }

    private func create(_ pick: BranchPick) {
        guard !busy else { return }
        busy = true
        error = nil
        Task {
            do {
                let t = try await model.api.createWorktreeThread(projectId: projectId, branch: pick, agent: agent)
                model.store.apply(.threadUpserted(t))
                if let gid = model.pendingWorktreeGroup.removeValue(forKey: projectId) {
                    await model.store.moveThread(t.id, toGroup: gid)
                }
                dismiss()
                model.open(.thread(t.id))
            } catch {
                self.error = ErrorText.unanswered(error, MacStore.newThreadLook) ?? ErrorText.humanize(error).sentence
            }
            busy = false
        }
    }
}

enum BranchRow: Identifiable {
    case branch(BranchInfo, isDefault: Bool, isHead: Bool)
    case create(String, problem: String?)

    var id: String {
        switch self {
        case .branch(let b, _, _): "b:" + b.name
        case .create(let n, _): "c:" + n
        }
    }

    var pickable: Bool {
        switch self {
        case .branch(let b, _, _): b.checkedOutAt == nil || b.external == true || b.threadID != nil
        case .create(_, let problem): problem == nil
        }
    }

    /// What picking it does, on the sheet's button.
    var actionTitle: String {
        switch self {
        case .create: "Create Branch…"
        case .branch(let b, _, _): b.checkedOutAt == nil ? "Open Branch" : b.threadID != nil ? "Go to Thread" : "Open Thread"
        }
    }
}

private struct BranchRowView: View {
    var row: BranchRow
    var highlighted: Bool
    var openThread: (String) -> Void
    var openWorktree: (String) -> Void
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                switch row {
                case .branch(let b, let isDefault, let isHead):
                    Image(systemName: b.isRemote ? "cloud" : "arrow.triangle.branch")
                        .font(.system(size: 10.5)).foregroundStyle(Chrome.textTertiary).frame(width: 14)
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 5) {
                            Text(b.name).font(.system(size: 12.5, design: .monospaced))
                                .foregroundStyle(b.checkedOutAt == nil ? Chrome.textPrimary : Chrome.textTertiary).lineLimit(1)
                            if b.isRemote { Tag(text: "remote") }
                            if isDefault { Tag(text: "default") }
                            if isHead { Tag(text: "current") }
                        }
                        if let at = b.checkedOutAt {
                            HStack(spacing: 4) {
                                Text("open in \(Format.shortPath(at))").lineLimit(1).truncationMode(.middle)
                                if let tid = b.threadID {
                                    Button("Go to Thread") { openThread(tid) }.buttonStyle(.link)
                                } else if b.external == true {
                                    Button("Open Thread in \((at as NSString).lastPathComponent)") { openWorktree(at) }.buttonStyle(.link)
                                }
                            }
                            .font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                        } else if let subject = b.subject {
                            Text(subject).font(.system(size: 11)).foregroundStyle(Chrome.textTertiary).lineLimit(1)
                        }
                    }
                    Spacer(minLength: 4)
                    if let at = b.lastCommitAt {
                        Text(Format.ago(Date(timeIntervalSince1970: Double(at) / 1000)))
                            .font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                    }
                case .create(let name, let problem):
                    Image(systemName: "plus").font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(problem == nil ? Color.ccxAccentDefault : Chrome.textTertiary).frame(width: 14)
                    VStack(alignment: .leading, spacing: 1) {
                        (Text("Create new branch ") + Text("“\(name)”").font(.system(size: 12.5, design: .monospaced)))
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(problem == nil ? Chrome.textPrimary : Chrome.textTertiary)
                        if let problem {
                            Text(problem).font(.system(size: 11)).foregroundStyle(Color.ccxStatusNeedsInputFg)
                        }
                    }
                    Spacer()
                }
            }
            .padding(.horizontal, 8).padding(.vertical, 5)
            .background(RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(highlighted ? Color.ccxAccentDefault.opacity(row.pickable ? 0.28 : 0.10) : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(highlighted ? .isSelected : [])
        .accessibilityIdentifier("branch.row.\(row.id)")
    }
}

/// The fetch and the checkout can take seconds.
private struct CreatingLabel: View {
    var body: some View {
        HStack(spacing: 6) {
            ProgressView().controlSize(.small)
            Text("Creating the thread…").font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
        }
    }
}

private struct Tag: View {
    var text: String
    var body: some View {
        Text(text).font(.system(size: 9.5, weight: .semibold)).foregroundStyle(Chrome.textSecondary)
            .padding(.horizontal, 5).padding(.vertical, 1)
            .background(Capsule().fill(Color.white.opacity(0.08)))
    }
}

/// Second step of "+ Create new branch": what to create it from (default: the repo's default branch), quick chips,
/// and "Fetch latest from origin first".
private struct BaseStep: View {
    var picker: BranchPickerModel
    var branch: String
    var busy: Bool
    var create: (_ base: String?, _ fetch: Bool) -> Void
    var back: () -> Void
    @State private var filter = ""
    @State private var base: String?
    @State private var fetch = true
    @FocusState private var focused: Bool

    var body: some View {
        let candidates = picker.allBranches.filter { filter.isEmpty || $0.name.localizedCaseInsensitiveContains(filter) }
        let chips = chipNames
        VStack(alignment: .leading, spacing: 8) {
            if !chips.isEmpty {
                HStack(spacing: 6) {
                    ForEach(chips, id: \.self) { name in
                        Button { base = name } label: {
                            Text(name == picker.currentHead && !picker.allBranches.contains(where: { $0.name == name }) ? "HEAD" : name)
                                .font(.system(size: 11.5, design: .monospaced))
                                .padding(.horizontal, 9).padding(.vertical, 3)
                                .background(Capsule().fill(base == name ? Color.ccxAccentDefault.opacity(0.4) : Color.white.opacity(0.07)))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                TextField("Filter branches", text: $filter).textFieldStyle(.plain).font(.system(size: 12.5)).focused($focused)
                    .onKeyPress(.escape) { back(); return .handled }
            }
            .padding(.horizontal, 10).frame(height: 28)
            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Color.black.opacity(0.3)))
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 1) {
                    ForEach(candidates, id: \.name) { b in
                        Button { base = b.name } label: {
                            HStack(spacing: 6) {
                                Image(systemName: base == b.name ? "largecircle.fill.circle" : "circle")
                                    .font(.system(size: 11)).foregroundStyle(base == b.name ? Color.ccxAccentDefault : Chrome.textTertiary)
                                Text(b.name).font(.system(size: 12, design: .monospaced)).lineLimit(1)
                                if b.isRemote { Tag(text: "remote") }
                                if b.name == picker.defaultBranch { Tag(text: "default") }
                                Spacer()
                                if let s = b.subject { Text(s).font(.system(size: 11)).foregroundStyle(Chrome.textTertiary).lineLimit(1).frame(maxWidth: 170, alignment: .trailing) }
                            }
                            .padding(.horizontal, 8).padding(.vertical, 4)
                            .background(RoundedRectangle(cornerRadius: 6).fill(base == b.name ? Color.ccxAccentDefault.opacity(0.18) : .clear))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(4)
            }
            .frame(height: 170)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.white.opacity(0.03)))
            if picker.hasRemote {
                Toggle("Fetch latest from origin first", isOn: $fetch).toggleStyle(.checkbox).font(.system(size: 12))
            }
            HStack {
                Button("Back") { back() }.buttonStyle(SecondaryButtonStyle())
                Spacer()
                if busy { CreatingLabel() }
                Button("Create Thread") { create(base, picker.hasRemote && fetch) }
                    .buttonStyle(PrimaryButtonStyle())
                    .keyboardShortcut(.defaultAction)
                    .disabled(busy || base == nil)
                    .accessibilityIdentifier("branch.createFrom")
            }
        }
        .onAppear {
            base = picker.defaultBranch ?? picker.currentHead ?? picker.allBranches.first?.name
            fetch = picker.hasRemote
            focused = true
        }
    }

    private var chipNames: [String] {
        var out: [String] = []
        for n in [picker.defaultBranch, "main", "develop", picker.currentHead].compactMap({ $0 }) where !out.contains(n) {
            if n == picker.currentHead || picker.allBranches.contains(where: { $0.name == n }) { out.append(n) }
        }
        return out
    }
}

/// Rename a worktree folder to match its branch (POST …/move-worktree). Only while nothing runs in the tab.
struct MoveWorktreeSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var threadId: String
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        let t = model.store.thread(threadId)
        let target = t?.branch.map(WorktreeFolder.name(for:)) ?? ""
        let blocker = t.flatMap(WorktreeFolder.busyReason)
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(systemName: "folder.badge.gearshape").font(.system(size: 14, weight: .semibold)).foregroundStyle(Color.ccxAccentDefault)
                    .frame(width: 30, height: 30).background(Circle().fill(Color.ccxAccentDefault.opacity(0.14)))
                Text("Rename the folder to match the branch?").font(.system(size: 15, weight: .semibold))
            }
            if let wt = t?.worktreePath {
                VStack(alignment: .leading, spacing: 4) {
                    Text(Format.shortPath(wt)).font(.system(size: 12, design: .monospaced)).foregroundStyle(Chrome.textSecondary)
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.down").font(.system(size: 10))
                        Text(Format.shortPath(((wt as NSString).deletingLastPathComponent as NSString).appendingPathComponent(target)))
                            .font(.system(size: 12, design: .monospaced))
                    }
                    .foregroundStyle(Chrome.textPrimary)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 8).fill(Color.white.opacity(0.04)))
            }
            Text("Nothing may run in this tab while the folder moves. The conversation continues from the new folder. Tools that remember absolute paths (node_modules, Python virtualenvs, build caches) may need a reinstall afterwards.")
                .font(.system(size: 12)).foregroundStyle(Chrome.textSecondary).fixedSize(horizontal: false, vertical: true)
            if let blocker {
                Label(blocker, systemImage: "pause.circle").font(.system(size: 12)).foregroundStyle(Color.ccxStatusNeedsInputFg)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let error {
                Text(error).font(.system(size: 12)).foregroundStyle(Color.ccxStatusNeedsInputFg).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(SecondaryButtonStyle())
                Button("Rename Folder") { move() }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(busy || blocker != nil || t == nil)
            }
        }
        .padding(20)
    }

    private func move() {
        busy = true
        error = nil
        Task {
            do {
                let r = try await model.api.moveWorktree(threadId: threadId, name: nil)
                model.store.apply(.threadUpserted(r.thread))
                model.store.info(r.moved ? "Moved the folder to \(Format.shortPath(r.to))." : "The folder already has that name.", revealPath: r.to)
                dismiss()
            } catch {
                self.error = ErrorText.unanswered(error, "Look at the thread's folder before you try again.") ?? ErrorText.humanize(error).sentence
            }
            busy = false
        }
    }
}

enum WorktreeFolder {
    /// `feature/login` → `feature-login` (what the daemon names it).
    static func name(for branch: String) -> String {
        let lowered = branch.lowercased().replacingOccurrences(of: "/", with: "-")
        let allowed = lowered.map { c -> Character in (c.isLetter || c.isNumber || c == "." || c == "_" || c == "-") ? c : "-" }
        return String(allowed)
    }

    /// The thread's own worktree whose folder no longer matches its branch.
    static func mismatched(_ t: CcxThread) -> Bool {
        guard t.ownsWorktree == true, let wt = t.worktreePath, let branch = t.branch, !branch.isEmpty else { return false }
        let folder = (wt as NSString).lastPathComponent
        return folder != name(for: branch) && !folder.hasPrefix(name(for: branch) + "-")
    }

    /// Why the folder can't move right now (something runs in the tab), else nil.
    static func busyReason(_ t: CcxThread) -> String? {
        if t.status == .working || t.status == .needsInput { return "\(t.agentName) is working in this tab. Wait until it finishes, or quit it (/exit)." }
        if t.claudeRunning == true || (t.kind != .terminal && t.status == .idle && t.lastExit == nil && t.status != .dormant) {
            return "\(t.agentName) is running in this tab. Quit it (/exit) first, then rename."
        }
        return nil
    }
}
