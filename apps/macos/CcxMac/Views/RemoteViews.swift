import AppKit
import SwiftUI

extension FocusedValues {
    /// The focused window's model: menus and shortcuts act on that window (this Mac's or another Mac's).
    @Entry var appModel: AppModel?
}

/// Another Mac's window: its own model on that Mac's daemon, made when the window opens and disconnected when it
/// closes (the threads keep running there).
struct RemoteWindow: View {
    let id: String
    @State private var model: AppModel?
    @Environment(\.dismissWindow) private var dismissWindow
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Group {
            if let model, model.remoteRevoked {
                EmptyState(symbol: "person.crop.circle.badge.xmark", title: "\(model.remote?.name ?? "That Mac") removed this Mac",
                           text: "Its key was revoked there (Settings › Devices). Pair again to keep working on its threads.") {
                    HStack(spacing: 8) {
                        Button("Pair Again…") { openWindow(id: "connect") }.buttonStyle(PrimaryButtonStyle())
                        Button("Forget This Mac") { RemoteMacs.shared.remove(id); dismissWindow() }
                            .buttonStyle(SecondaryButtonStyle())
                    }
                }
                .frame(minWidth: 520, minHeight: 360)
                .preferredColorScheme(.dark)
            } else if let model {
                MainView()
                    .environment(model)
                    // A new model (paired again) is a new view: its onAppear starts it.
                    .id(ObjectIdentifier(model))
                    .navigationTitle(model.remote?.name ?? "Another Mac")
            } else {
                EmptyState(symbol: "desktopcomputer.trianglebadge.exclamationmark", title: "This Mac isn't paired anymore",
                           text: "Pair with it again to work on its threads from here.") {
                    Button("Connect to Another Mac…") { openWindow(id: "connect"); dismissWindow() }
                        .buttonStyle(PrimaryButtonStyle())
                }
                .frame(minWidth: 520, minHeight: 360)
                .preferredColorScheme(.dark)
            }
        }
        .onAppear {
            if model == nil, let mac = RemoteMacs.shared.mac(id) { model = AppModel.remote(mac) }
        }
        // Paired again (a new key) or forgotten: a new connection, or none.
        .onChange(of: RemoteMacs.shared.mac(id)?.endpoint) { _, endpoint in
            model?.stop()
            model = endpoint != nil ? RemoteMacs.shared.mac(id).map(AppModel.remote) : nil
        }
        .onDisappear { model?.stop() }
    }
}

/// Pair this Mac with another one (Connect to Another Mac…): paste the link that Pair Device… copies there, or type
/// its code and address. The other Mac shows Allow / Don't Allow; on Allow this Mac's key is saved and its window
/// opens.
struct ConnectRemoteView: View {
    @State private var flow = PairingFlow(api: LivePairingAPI())
    @State private var link = ""
    @State private var code = ""
    @State private var address = ""
    @State private var problem: String?
    @State private var savedId: String?
    @Environment(\.openWindow) private var openWindow
    @Environment(\.dismissWindow) private var dismissWindow

    private var deviceName: String { Host.current().localizedName ?? "Mac" }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Image(systemName: "desktopcomputer.and.arrow.down")
                    .font(.system(size: 15, weight: .semibold)).foregroundStyle(Color.ccxAccentDefault)
                    .frame(width: 30, height: 30).background(Circle().fill(Color.ccxAccentDefault.opacity(0.14)))
                VStack(alignment: .leading, spacing: 1) {
                    Text("Connect to Another Mac").font(.system(size: 15, weight: .semibold))
                    Text("Work on its Claude sessions and terminals from here, over Tailscale.")
                        .font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary)
                }
            }
            switch flow.phase {
            case .start, .failed:
                form
            case .claiming(let host):
                progress("Reaching \(host)…")
            case .waiting(let w):
                progress(w.reconnecting ? "Reconnecting to \(w.macName)…" : "On \(w.macName), click **Allow** for “\(w.deviceName)”.")
                Button("Cancel") { flow.reset() }.buttonStyle(SecondaryButtonStyle())
            case .paired:
                progress("Paired. Opening…")
            }
        }
        .padding(20)
        .frame(width: 460)
        .preferredColorScheme(.dark)
        .onChange(of: flow.phase) { _, phase in
            if case .paired(let endpoint) = phase { finish(endpoint) }
        }
    }

    @ViewBuilder private var form: some View {
        if case .failed(let failure) = flow.phase {
            VStack(alignment: .leading, spacing: 2) {
                Text(failure.title).font(.system(size: 12, weight: .semibold))
                Text(failure.message).font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.ccxStatusNeedsInputTint, in: .rect(cornerRadius: 8))
        }
        Text("On the other Mac, choose **Pair Device…** (⇧⌘P) and **Copy Link for Another Mac**, then paste it here.")
            .font(.system(size: 12)).foregroundStyle(Chrome.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        TextField("ccx-pair:v1:…", text: $link)
            .textFieldStyle(.roundedBorder)
            .accessibilityIdentifier("connect.link")
        DisclosureGroup("Or type the code and address") {
            VStack(alignment: .leading, spacing: 8) {
                TextField("Code (XXXX-XXXX)", text: $code).textFieldStyle(.roundedBorder)
                TextField("Address (its Tailscale name or 100.x address)", text: $address).textFieldStyle(.roundedBorder)
            }
            .padding(.top, 6)
        }
        .font(.system(size: 12))
        if let problem {
            Text(problem).font(.system(size: 11.5)).foregroundStyle(Color.ccxStatusNeedsInputFg)
        }
        HStack {
            Text("This Mac shows there as “\(deviceName)”.").font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
            Spacer()
            Button("Connect") { connect() }
                .keyboardShortcut(.defaultAction)
                .buttonStyle(PrimaryButtonStyle())
                .disabled(link.trimmingCharacters(in: .whitespaces).isEmpty && (code.isEmpty || address.isEmpty))
        }
    }

    private func progress(_ text: LocalizedStringKey) -> some View {
        HStack(spacing: 10) {
            ProgressView().controlSize(.small)
            Text(text).font(.system(size: 12.5)).fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 8)
    }

    private func connect() {
        problem = nil
        let pasted = link.trimmingCharacters(in: .whitespacesAndNewlines)
        let target: PairingTarget
        if !pasted.isEmpty {
            do {
                target = PairingTarget(payload: try PairingQR.decode(pasted))
            } catch {
                problem = "That isn't a pairing link. On the other Mac, use Copy Link for Another Mac in Pair Device…"
                return
            }
        } else {
            target = PairingTarget.manual(code: code, address: address)
        }
        flow.onApproved = { [flow] endpoint in
            // The pairing fingerprint identifies that Mac (its token's hash), the same at every pairing.
            let fingerprint: String? = if case .waiting(let w) = flow.phase { w.fingerprint } else { nil }
            let id = fingerprint.map { "mac-\($0)" } ?? endpoint.deviceId ?? UUID().uuidString
            try RemoteMacs.shared.save(RemoteMac(id: id, name: endpoint.macName ?? "Another Mac", endpoint: endpoint))
            savedId = id
        }
        flow.start(target, deviceName: deviceName)
    }

    private func finish(_ endpoint: DaemonEndpoint) {
        guard let id = savedId ?? RemoteMacs.shared.all.first(where: { $0.endpoint == endpoint })?.id else { return }
        openWindow(id: "remote", value: id)
        flow.reset()
        link = ""
        code = ""
        dismissWindow(id: "connect")
    }
}

/// Hands the view's window to `found` once it is in one (the model skips notifications while it is key).
struct WindowReader: NSViewRepresentable {
    let found: (NSWindow) -> Void

    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        DispatchQueue.main.async { if let w = view.window { found(w) } }
        return view
    }

    func updateNSView(_ view: NSView, context: Context) {
        DispatchQueue.main.async { if let w = view.window { found(w) } }
    }
}

/// Add Project on another Mac: its folders, through its daemon (`GET /v1/fs/list`). Starts in its home folder; a
/// path can be typed too.
struct RemoteFolderSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var listing: DirListResponse?
    @State private var path = "~"
    @State private var problem: String?
    @State private var showHidden = false
    /// The newest request: the answer of an older one is late.
    @State private var asked: UUID?

    private var loading: Bool { asked != nil }
    private var client: MacDaemonClient? { model.api as? MacDaemonClient }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Add Project on \(model.remote?.name ?? "the Other Mac")").font(.system(size: 15, weight: .semibold))
            Text("Choose a folder on that Mac.")
                .font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary)
            HStack(spacing: 6) {
                Button { if let parent = listing?.parent { load(parent) } } label: { Image(systemName: "chevron.left") }
                    .disabled(listing?.parent == nil)
                    .help("Enclosing Folder")
                TextField("Path", text: $path)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { load(path) }
                    .accessibilityIdentifier("remoteFolder.path")
                Toggle("Hidden", isOn: $showHidden).toggleStyle(.checkbox).font(.system(size: 11.5))
                    .onChange(of: showHidden) { _, _ in load(listing?.path ?? path) }
            }
            List {
                ForEach(listing?.entries ?? [], id: \.name) { entry in
                    let isDir = entry.kind == .dir
                    HStack(spacing: 7) {
                        Image(systemName: isDir ? "folder.fill" : "doc").foregroundStyle(isDir ? Color.ccxAccentDefault : Chrome.textTertiary)
                        Text(entry.name).foregroundStyle(isDir ? Chrome.textPrimary : Chrome.textTertiary)
                        Spacer()
                    }
                    .font(.system(size: 12.5))
                    .contentShape(Rectangle())
                    .onTapGesture(count: 2) { if isDir, let base = listing?.path { load((base as NSString).appendingPathComponent(entry.name)) } }
                }
            }
            .frame(minHeight: 280)
            .overlay { if loading { ProgressView().controlSize(.small) } }
            if listing?.truncated == true {
                Text("Only the first entries are shown: type a path to go deeper.").font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
            }
            if let problem {
                Text(problem).font(.system(size: 11.5)).foregroundStyle(Color.ccxStatusNeedsInputFg)
            }
            HStack {
                Text("Double-click a folder to open it.").font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(SecondaryButtonStyle())
                // What the field says: a path typed there counts without Return.
                Button("Add Project") {
                    load(path) { folder in
                        dismiss()
                        Task { await model.addProject(path: folder) }
                    }
                }
                .keyboardShortcut(.defaultAction)
                .buttonStyle(PrimaryButtonStyle())
                .disabled(loading || path.isEmpty)
            }
        }
        .padding(20)
        .onAppear { load(path) }
    }

    private func load(_ target: String, then: ((String) -> Void)? = nil) {
        guard let client else { return }
        let id = UUID()
        asked = id
        Task {
            do {
                let res = try await client.listFolder(target, hidden: showHidden)
                guard asked == id else { return }
                listing = res
                path = res.path
                problem = nil
                then?(res.path)
            } catch {
                guard asked == id else { return }
                problem = error.localizedDescription
            }
            asked = nil
        }
    }
}
