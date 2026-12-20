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
            if let model {
                MainView()
                    .environment(model)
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
                Button("Cancel") { flow.reset() }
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
        flow.onApproved = { endpoint in
            let mac = RemoteMac(id: endpoint.deviceId ?? UUID().uuidString, name: endpoint.macName ?? "Another Mac",
                                endpoint: endpoint)
            try RemoteMacs.shared.save(mac)
        }
        flow.start(target, deviceName: deviceName)
    }

    private func finish(_ endpoint: DaemonEndpoint) {
        guard let id = endpoint.deviceId ?? RemoteMacs.shared.all.first(where: { $0.endpoint == endpoint })?.id else { return }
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
