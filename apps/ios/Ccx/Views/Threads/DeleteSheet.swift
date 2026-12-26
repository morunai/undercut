import SwiftUI
import UIKit

/// The delete confirmation (QA Q4): what the daemon's preview says will stop, be removed and be kept, with a switch
/// for the worktree folder and one for the branch where ccx owns them, a note where it doesn't, and a receipt
/// afterwards where a folder was kept. The destructive button is never the default action.
struct DeleteSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let object: ManagedObject
    var onDeleted: (ManagedObject) -> Void = { _ in }

    @State private var phase: Phase = .loading
    @State private var removeFolder = false
    @State private var deleteBranch = false
    @State private var working = false
    @State private var visit = Visit()
    @State private var failure: String?
    @State private var contentHeight: CGFloat = 0
    @State private var buttonsHeight: CGFloat = 0

    /// Read by a removal that outlives the sheet.
    private final class Visit { var isOver = false }

    enum Phase {
        case loading
        case thread(ThreadDeletePreview, DeletePlan, DeleteChoices)
        case project(ProjectDeletePreview, DeletePlan)
        case failed(String)
        case done(DeleteReceipt)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: CCXSpace.s16) {
                    switch phase {
                    case .loading:
                        HStack { Spacer(); ProgressView(); Spacer() }
                            .padding(.vertical, CCXSpace.s32)
                            .accessibilityIdentifier("delete.loading")
                    case .failed(let why):
                        Label(why, systemImage: "exclamationmark.triangle.fill")
                            .font(CCXFont.row)
                            .foregroundStyle(CCXStatus.failed.fg)
                    case .thread(let preview, let plan, let choices):
                        threadBody(preview, plan, choices)
                    case .project(_, let plan):
                        if case .project(let id, _) = object, let job = store.projectJobs[id] {
                            // A large project: the Mac removes it as a job; the receipt follows when it ends.
                            VStack(alignment: .leading, spacing: CCXSpace.s8) {
                                if let f = job.fraction { ProgressView(value: f) } else { ProgressView() }
                                Text(job.progressText).font(CCXFont.meta).foregroundStyle(Color.ccxTextSecondary)
                                    .lineLimit(2)
                            }
                            .accessibilityIdentifier("delete.jobProgress")
                        } else {
                            projectBody(plan)
                        }
                    case .done(let receipt):
                        ReceiptView(receipt: receipt, isProject: isProject)
                    }
                    if let failure {
                        Label(failure, systemImage: "exclamationmark.triangle.fill")
                            .font(CCXFont.meta)
                            .foregroundStyle(CCXStatus.failed.fg)
                            .accessibilityIdentifier("delete.error")
                    }
                }
                .padding(.horizontal, CCXSpace.s20)
                .padding(.top, CCXSpace.s4)
                .padding(.bottom, CCXSpace.s16)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                buttons.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { buttonsHeight = $0 }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .background(Color.ccxSurfaceRaised)
        }
        .presentationDetents(detents)
        .sheetSurface()
        .interactiveDismissDisabled(working && !runsOnTheMac)
        // Opened again during a removal that has now ended: there is nothing left to remove.
        .onChange(of: isGone) { _, gone in if gone, !working, case .project = phase { dismiss() } }
        .task { await load() }
        // Also when the receipt is swiped away.
        .onDisappear {
            visit.isOver = true
            if case .done = phase { onDeleted(object) }
        }
        .accessibilityIdentifier("delete.sheet")
    }

    private var isProject: Bool { if case .project = object { true } else { false } }

    /// A large project's removal is the Mac's job, which can take minutes: nobody has to stay for it.
    private var runsOnTheMac: Bool { if case .project(let id, _) = object { store.projectJobs[id] != nil } else { false } }

    private var isGone: Bool { if case .project(let id, _) = object { store.state.project(id) == nil } else { false } }

    /// As high as what it says, with the title bar.
    private var detents: Set<PresentationDetent> { [.height(max(240, contentHeight + buttonsHeight + 60)), .large] }

    private var title: String {
        switch phase {
        case .thread(_, let plan, _), .project(_, let plan): plan.title
        case .done: isProject ? "Project Removed" : "Deleted"
        default: isProject ? "Remove “\(object.name)”?" : "Delete “\(object.name)”?"
        }
    }

    // MARK: Thread

    @ViewBuilder
    private func threadBody(_ preview: ThreadDeletePreview, _ plan: DeletePlan, _ choices: DeleteChoices) -> some View {
        Text(choices.summary(stops: DeletePlan.stopParts(preview, agent: store.state.thread(preview.threadID)?.agent), removeFolder: removeFolder, deleteBranch: deleteBranch))
            .font(.body)
            .foregroundStyle(Color.ccxTextPrimary)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("delete.summary")

        if choices.folder != nil || choices.branch != nil {
            VStack(spacing: 0) {
                if let folder = choices.folder {
                    toggleRow(folder, isOn: $removeFolder, enabled: true, warn: choices.dirty && removeFolder)
                        .accessibilityIdentifier("delete.toggle.folder")
                }
                if choices.folder != nil && choices.branch != nil {
                    Divider().overlay(Color.ccxBorderSubtle).padding(.leading, CCXSpace.s16)
                }
                if let branch = choices.branch {
                    let enabled = choices.branchEnabled(removeFolder: removeFolder)
                    toggleRow(branch, isOn: Binding(get: { deleteBranch && enabled }, set: { deleteBranch = $0 }),
                              enabled: enabled, warn: false,
                              extraNote: enabled ? nil : "Stays while its worktree folder stays.")
                        .accessibilityIdentifier("delete.toggle.branch")
                }
            }
            .background(Color.ccxFillHover, in: .rect(cornerRadius: CCXRadius.xl, style: .continuous))
        }

        VStack(alignment: .leading, spacing: CCXSpace.s10) {
            ForEach(plan.stops) { line in planLine(line) }
            if let note = choices.folderNote { planLine(.init(tone: .keeps, text: note)) }
            if let note = choices.branchNote { planLine(.init(tone: .keeps, text: note)) }
            ForEach(plan.keeps.filter { line in
                line.text.hasPrefix("The conversation") || line.text.contains("top level") || line.text.hasPrefix("The fork")
            }) { line in planLine(line) }
            planLine(.init(tone: .keeps, text: plan.reassurance))
                .accessibilityIdentifier("delete.reassurance")
        }
    }

    private func toggleRow(_ s: DeleteChoices.Switch, isOn: Binding<Bool>, enabled: Bool, warn: Bool,
                           extraNote: String? = nil) -> some View {
        Toggle(isOn: isOn) {
            VStack(alignment: .leading, spacing: CCXSpace.s2) {
                Text(s.title)
                    .font(CCXFont.row)
                    .foregroundStyle(enabled ? Color.ccxTextPrimary : Color.ccxTextTertiary)
                if let note = extraNote ?? s.note {
                    Text(note)
                        .font(CCXFont.meta)
                        .foregroundStyle(warn ? CCXStatus.failed.fg : Color.ccxTextTertiary)
                        .lineLimit(2)
                        .truncationMode(.middle)
                }
            }
        }
        .tint(warn ? Color.ccxActionDestructiveBg : Color.ccxStatusDoneDot)
        .disabled(!enabled || working)
        .padding(.horizontal, CCXSpace.s16)
        .padding(.vertical, CCXSpace.s12)
    }

    private func planLine(_ line: DeletePlan.Line) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s10) {
            Image(systemName: line.tone == .stops ? "stop.circle" : line.tone == .removes ? "trash" : "checkmark.circle")
                .font(.system(size: 14))
                .foregroundStyle(line.tone == .keeps ? CCXStatus.done.fg : line.tone == .removes ? CCXStatus.failed.fg : Color.ccxTextSecondary)
                .frame(width: 18)
            VStack(alignment: .leading, spacing: CCXSpace.s2) {
                Text(line.text)
                    .font(CCXFont.row)
                    .foregroundStyle(Color.ccxTextSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                if let detail = line.detail {
                    Text(detail)
                        .font(CCXFont.monoId)
                        .foregroundStyle(Color.ccxTextTertiary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }

    // MARK: Project

    @ViewBuilder
    private func projectBody(_ plan: DeletePlan) -> some View {
        VStack(alignment: .leading, spacing: CCXSpace.s10) {
            ForEach(plan.lines) { line in planLine(line) }
            planLine(.init(tone: .keeps, text: plan.reassurance))
                .accessibilityIdentifier("delete.reassurance")
        }
    }

    // MARK: Buttons

    @ViewBuilder private var buttons: some View {
        HStack(spacing: CCXSpace.s12) {
            if case .done = phase {
                Button {
                    dismiss()
                } label: {
                    Text("Done").font(CCXFont.bodyStrong).frame(maxWidth: .infinity)
                }
                .buttonStyle(.primaryAction)
                .keyboardShortcut(.defaultAction)
                .accessibilityIdentifier("delete.done")
            } else if case .failed = phase {
                cancelButton
                Button {
                    phase = .loading
                    Task { await load() }
                } label: {
                    Text("Try Again").font(CCXFont.bodyStrong).frame(maxWidth: .infinity)
                }
                .buttonStyle(.primaryAction)
                .accessibilityIdentifier("delete.retry")
            } else {
                // Side by side when the destructive title fits, else stacked (it is never shortened).
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: CCXSpace.s12) { cancelButton; destructiveButton }
                    VStack(spacing: CCXSpace.s8) { destructiveButton; cancelButton }
                }
            }
        }
        .controlSize(.large)
        .padding(.horizontal, CCXSpace.s20)
        .padding(.top, CCXSpace.s8)
        .padding(.bottom, CCXSpace.s12)
        .background(Color.ccxSurfaceRaised)
    }

    private var cancelButton: some View {
        Button { dismiss() } label: {
            Text(runsOnTheMac ? "Close" : "Cancel").font(CCXFont.bodyStrong).frame(maxWidth: .infinity)
        }
        .buttonStyle(.glass)
        .keyboardShortcut(.cancelAction)
        .disabled(working && !runsOnTheMac)
        .accessibilityIdentifier("delete.cancel")
    }

    /// Bordered red, never `.defaultAction`.
    private var destructiveButton: some View {
        Button(role: .destructive) { perform() } label: {
            HStack(spacing: CCXSpace.s6) {
                if working { ProgressView().controlSize(.small) }
                Text(actionTitle).font(CCXFont.bodyStrong).lineLimit(1).fixedSize()
            }
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(.bordered)
        .tint(Color.ccxActionDestructiveText)
        .disabled(!ready || working || runsOnTheMac)
        .accessibilityIdentifier("delete.confirm")
    }

    private var ready: Bool {
        switch phase {
        case .thread, .project: true
        default: false
        }
    }

    private var actionTitle: String {
        switch phase {
        case .thread(_, _, let choices): choices.actionTitle(removeFolder: removeFolder)
        case .project(_, let plan): plan.actionTitle
        default: isProject ? "Remove Project" : "Delete"
        }
    }

    // MARK: Actions

    private func load() async {
        do {
            switch object {
            case .thread(let id, _):
                let preview = try await store.threadDeletePreview(id)
                let titles = Dictionary(store.state.threads.map { ($0.id, $0.title) }, uniquingKeysWith: { a, _ in a })
                let repo = store.state.thread(id).flatMap { store.state.project($0.projectID)?.repoPath }
                let plan = DeletePlan.thread(preview, repoPath: repo, titles: titles, agent: store.state.thread(id)?.agent)
                let choices = DeleteChoices.from(preview)
                removeFolder = choices.folder?.defaultOn ?? false
                deleteBranch = choices.branch?.defaultOn ?? false
                phase = .thread(preview, plan, choices)
            case .project(let id, _):
                let preview = try await store.projectDeletePreview(id)
                phase = .project(preview, DeletePlan.project(preview, agent: { store.state.thread($0)?.agent }))
            case .group:
                break
            }
        } catch {
            phase = .failed(AppError("Couldn't check what deleting would do", error).message)
        }
    }

    private func perform() {
        working = true
        failure = nil
        Task {
            let outcome: DeleteOutcome
            switch (object, phase) {
            case (.thread(let id, _), .thread(_, _, let choices)):
                let request = choices.request(removeFolder: removeFolder, deleteBranch: deleteBranch)
                outcome = await store.deleteThread(id, request: request)
            case (.project(let id, _), _):
                outcome = await store.deleteProject(id, force: true)
            default:
                working = false
                return
            }
            working = false
            switch outcome {
            case .deleted(let receipt):
                guard !visit.isOver else {
                    // Closed meanwhile: only what stayed on the Mac is still worth a word.
                    if !receipt.keptPaths.isEmpty {
                        store.lastError = AppError(message: "“\(receipt.title)” is removed. Some of its folders stay on your Mac.",
                                                   details: receipt.keptPaths.map(Format.shortPath).joined(separator: "\n"))
                    }
                    return
                }
                phase = .done(receipt)
                // Gone from the list says it all, unless something stayed on the Mac.
                if receipt.keptPaths.isEmpty {
                    AccessibilityNotification.Announcement("Deleted “\(receipt.title)”").post()
                    dismiss()
                }
            case .needsForce(let why), .failed(let why):
                failure = why
                if visit.isOver { store.lastError = AppError(message: why) }
            }
        }
    }
}

/// What happened, with the folders that stay on disk (copyable: the phone can't reveal them in Finder).
private struct ReceiptView: View {
    let receipt: DeleteReceipt
    let isProject: Bool
    @State private var copied: String?

    var body: some View {
        VStack(alignment: .leading, spacing: CCXSpace.s16) {
            Label(isProject ? "Removed “\(receipt.title)” from \(Brand.name)." : "Deleted “\(receipt.title)”.",
                  systemImage: "checkmark.circle.fill")
                .font(.body.weight(.semibold))
                .foregroundStyle(Color.ccxTextPrimary)
                .symbolRenderingMode(.multicolor)
                .accessibilityIdentifier("delete.receipt")
            if !receipt.keptPaths.isEmpty {
                section("Kept on your Mac", paths: receipt.keptPaths, symbol: "folder")
            }
            if !receipt.removedPaths.isEmpty || !receipt.deletedBranches.isEmpty {
                section("Removed", paths: receipt.removedPaths + receipt.deletedBranches.map { "branch \($0)" }, symbol: "trash",
                        copyable: false)
            }
            Text("Kept folders still hold their work; open them on the Mac, or add one back to \(Brand.name) as a project.")
                .font(CCXFont.meta)
                .foregroundStyle(Color.ccxTextTertiary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func section(_ title: String, paths: [String], symbol: String, copyable: Bool = true) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            SectionLabel(text: title).padding(.horizontal, CCXSpace.s16).padding(.vertical, CCXSpace.s8)
            ForEach(paths, id: \.self) { path in
                HStack(spacing: CCXSpace.s10) {
                    Image(systemName: symbol).foregroundStyle(Color.ccxTextTertiary)
                    Text(Format.shortPath(path))
                        .font(CCXFont.monoId)
                        .foregroundStyle(Color.ccxTextPrimary)
                        .lineLimit(2)
                        .truncationMode(.middle)
                    Spacer(minLength: 0)
                    if copyable {
                        Button {
                            UIPasteboard.general.string = path
                            copied = path
                        } label: {
                            Image(systemName: copied == path ? "checkmark" : "doc.on.doc")
                                .frame(width: Metrics.minTap, height: Metrics.minTap)
                                .contentShape(.rect)
                                .padding(-CCXSpace.s12)
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(Color.ccxTextSecondary)
                        .accessibilityLabel(copied == path ? "Copied" : "Copy path")
                    }
                }
                .padding(.horizontal, CCXSpace.s16)
                .padding(.vertical, CCXSpace.s10)
            }
        }
        .padding(.bottom, CCXSpace.s4)
        .background(Color.ccxFillHover, in: .rect(cornerRadius: CCXRadius.xl, style: .continuous))
    }
}
