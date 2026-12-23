import SwiftUI

/// While you read one thread: another one needs you, or finished. A tap opens it, a swipe up puts it away; what waits for an
/// answer stays until then, news goes by itself.
struct ThreadNotice: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @GestureState private var drag: CGFloat = 0
    static let newsStays: Duration = .seconds(6)

    var body: some View {
        let open = router.openThreadId
        let others = open == nil ? [] : store.notices.filter { $0.threadId != open && !($0.isWaiting && store.showsNextWaiting) }
        let notice = others.last { $0.isWaiting } ?? others.last
        ZStack {
            if let notice {
                capsule(notice)
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .id(notice.threadId)
                    .task(id: notice) {
                        AccessibilityNotification.Announcement(notice.title).post()
                        guard !notice.isWaiting else { return }
                        try? await Task.sleep(for: Self.newsStays)
                        if !Task.isCancelled { store.dismissNotice(notice.threadId) }
                    }
            }
        }
        .animation(.snappy, value: notice)
        .onChange(of: open) { before, now in
            // The home list has just shown them all.
            if before == nil { store.dismissNotices() } else if let now { store.dismissNotice(now) }
        }
        .background { if let open { ReadsOpenThread(threadId: open) } }
    }

    private func capsule(_ notice: Attention) -> some View {
        Button {
            store.dismissNotice(notice.threadId)
            router.openThread(notice.threadId, projectId: notice.projectId)
        } label: {
            HStack(spacing: CCXSpace.s10) {
                Image(systemName: symbol(notice)).foregroundStyle(color(notice))
                Text(notice.title).font(CCXFont.row.weight(.medium)).foregroundStyle(Color.ccxTextPrimary).lineLimit(1)
                Image(systemName: "chevron.right")
                    .font(.system(size: Metrics.glyphSmall, weight: .semibold))
                    .foregroundStyle(Color.ccxTextTertiary)
            }
            .padding(.horizontal, CCXSpace.s16)
            .frame(minHeight: Metrics.minTap)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .capsule)
        .padding(.horizontal, CCXSpace.s16)
        .offset(y: drag)
        .highPriorityGesture(DragGesture(minimumDistance: 10)
            .updating($drag) { value, offset, _ in offset = min(0, value.translation.height) }
            .onEnded { if $0.translation.height < -20 { store.dismissNotice(notice.threadId) } })
        .accessibilityLabel(notice.title)
        .accessibilityHint("Opens the thread")
        .accessibilityAction(named: "Dismiss") { store.dismissNotice(notice.threadId) }
        .accessibilityIdentifier("notice.\(notice.threadId)")
    }

    private func symbol(_ notice: Attention) -> String {
        switch notice.kind {
        case .permission, .question: CCXStatus.needsInput.symbolName
        case .finished: CCXStatus.done.symbolName
        case .stopped: CCXStatus.failed.symbolName
        }
    }

    private func color(_ notice: Attention) -> Color {
        switch notice.kind {
        case .permission, .question: CCXStatus.needsInput.fg
        case .finished: CCXStatus.done.fg
        case .stopped: CCXStatus.failed.fg
        }
    }
}

/// The chat marks its thread read; its terminal is a look at it too.
private struct ReadsOpenThread: View {
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    let threadId: String

    var body: some View {
        let unread = scenePhase == .active ? store.state.thread(threadId)?.unread?.at : nil
        Color.clear.task(id: unread) { if unread != nil { await store.markRead(threadId) } }
    }
}
