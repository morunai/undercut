import SwiftUI

/// Advanced alternative to pairing: paste the daemon URL and the Mac's own token (`ccx token` prints it). The URL
/// is `http://<tailscale ip or MagicDNS name>:47800`, or `http://127.0.0.1:47800` from the simulator.
struct ConnectView: View {
    @Environment(AppModel.self) private var model
    @Environment(Router.self) private var router

    @State private var urlText = ""
    @State private var token = ""
    @State private var connecting = false
    @State private var error: String?
    @FocusState private var focus: Field?

    private enum Field { case url, token }

    var body: some View {
        Form {
                Section {
                    TextField("http://100.x.y.z:47800", text: $urlText)
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(CCXFont.monoCode)
                        .focused($focus, equals: .url)
                        .submitLabel(.next)
                        .onSubmit { focus = .token }
                        .accessibilityIdentifier("connect.url")
                } header: {
                    SectionLabel(text: "Daemon URL")
                } footer: {
                    Text("Your Mac's Tailscale address or MagicDNS name, port 47800. Plain http:// is only allowed to Tailscale and loopback addresses.")
                }

                Section {
                    SecureField("Token", text: $token)
                        .textContentType(.password)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(CCXFont.monoCode)
                        .focused($focus, equals: .token)
                        .submitLabel(.go)
                        .onSubmit(connect)
                        .accessibilityIdentifier("connect.token")
                } header: {
                    SectionLabel(text: "Token")
                } footer: {
                    Text("Run `ccx token` on the Mac: it prints the token. Paste it here; it is kept in this iPhone's Keychain only. Pairing with a code is easier and gives this iPhone its own key.")
                }

                if let error {
                    Section {
                        Label(error, systemImage: "exclamationmark.triangle.fill")
                            .font(CCXFont.row)
                            .foregroundStyle(CCXStatus.failed.fg)
                            .accessibilityElement(children: .combine)
                            .accessibilityIdentifier("connect.error")
                    }
                }

                Section {
                    Button(action: connect) {
                        HStack {
                            Spacer()
                            if connecting { ProgressView().padding(.trailing, CCXSpace.s8) }
                            Text(connecting ? "Connecting…" : "Connect").font(CCXFont.bodyStrong)
                            Spacer()
                        }
                    }
                    .disabled(connecting || urlText.isEmpty || token.isEmpty)
                    .accessibilityIdentifier("connect.submit")
                }
            }
        .scrollContentBackground(.hidden)
        .background(Color.ccxSurfaceBase)
        .navigationTitle("Connect with a Token")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            if urlText.isEmpty, let url = model.options.prefillURL { urlText = url }
            if token.isEmpty, let t = model.options.prefillToken { token = t }
        }
    }

    private func connect() {
        guard !connecting else { return }
        connecting = true
        error = nil
        Task {
            do {
                try await model.connect(urlText: urlText, token: token)
                router.path = []
            } catch {
                self.error = error.localizedDescription
            }
            connecting = false
        }
    }
}
