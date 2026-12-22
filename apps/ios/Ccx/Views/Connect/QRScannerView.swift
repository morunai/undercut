@preconcurrency import AVFoundation
import SwiftUI
import UIKit

/// Full-screen camera that reads the Mac's pairing QR code (`ccx-pair:v1:…`). Anything else is ignored with a hint.
struct QRScannerScreen: View {
    @Environment(\.dismiss) private var dismiss
    /// The decoded payload of a ccx pairing code.
    let onPayload: (PairingPayload) -> Void
    let onEnterCode: () -> Void
    /// Simulator / UI tests: "read" this text shortly after opening.
    var simulatedText: String?

    @State private var camera: CameraState = .starting
    @State private var hint: String?
    @State private var done = false

    enum CameraState: Equatable { case starting, running, denied, unavailable }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if camera != .unavailable && camera != .denied {
                CameraPreview(onText: handle, onState: { camera = $0 })
                    .ignoresSafeArea()
            }
            Viewfinder(active: camera == .running)
            VStack(spacing: CCXSpace.s12) {
                HStack {
                    Button { dismiss() } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 17, weight: .semibold))
                            .frame(width: 44, height: 44)
                    }
                    .buttonStyle(.glass)
                    .buttonBorderShape(.circle)
                    .accessibilityLabel("Close")
                    .accessibilityIdentifier("scan.close")
                    Spacer()
                }
                .padding(.horizontal, CCXSpace.s16)
                Spacer()
                VStack(spacing: CCXSpace.s8) {
                    Text(title)
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(Color.ccxTextPrimary)
                        .multilineTextAlignment(.center)
                    Text(subtitle)
                        .font(CCXFont.row)
                        .foregroundStyle(Color.ccxTextSecondary)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                    if let hint {
                        Label(hint, systemImage: "exclamationmark.triangle.fill")
                            .font(CCXFont.meta)
                            .foregroundStyle(CCXStatus.needsInput.fg)
                            .multilineTextAlignment(.center)
                            .accessibilityIdentifier("scan.hint")
                    }
                }
                .padding(.horizontal, CCXSpace.s24)
                HStack(spacing: CCXSpace.s12) {
                    if camera == .denied {
                        Button("Open Settings") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                        }
                        .buttonStyle(.glassProminent).tint(Color.ccxAccentSolid)
                    }
                    Button {
                        dismiss()
                        onEnterCode()
                    } label: {
                        Label("Enter Code Instead", systemImage: "keyboard")
                    }
                    .buttonStyle(.glass)
                    .accessibilityIdentifier("scan.enterCode")
                }
                .controlSize(.large)
                .padding(.bottom, CCXSpace.s24)
            }
        }
        .preferredColorScheme(.dark)
        .task {
            guard let simulatedText else { return }
            try? await Task.sleep(for: .seconds(1.5))
            handle(simulatedText)
        }
        .accessibilityIdentifier("scan.screen")
    }

    private var title: String {
        switch camera {
        case .denied: "Camera access is off"
        case .unavailable: "No camera here"
        default: "Scan the code on your Mac"
        }
    }

    private var subtitle: String {
        switch camera {
        case .denied: "Allow \(Brand.name) to use the camera in Settings, or enter the 8-character code instead."
        case .unavailable: "This device has no camera. Enter the 8-character code shown next to the QR code instead."
        default: "In \(Brand.name) on your Mac, choose Pair Device…. Hold this iPhone so the QR code fills the frame."
        }
    }

    private func handle(_ text: String) {
        guard !done else { return }
        do {
            let payload = try PairingQR.decode(text)
            done = true
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
            onPayload(payload)
        } catch {
            hint = error.localizedDescription
        }
    }
}

/// Corner brackets around the scan area.
private struct Viewfinder: View {
    let active: Bool

    var body: some View {
        GeometryReader { geo in
            let side = min(geo.size.width - 96, 300)
            let rect = CGRect(x: (geo.size.width - side) / 2, y: geo.size.height * 0.42 - side / 2, width: side, height: side)
            ZStack {
                Path { p in
                    p.addRect(CGRect(origin: .zero, size: geo.size))
                    p.addRoundedRect(in: rect, cornerSize: CGSize(width: 28, height: 28))
                }
                .fill(Color.black.opacity(0.55), style: FillStyle(eoFill: true))
                Brackets()
                    .stroke(Color.white.opacity(active ? 0.95 : 0.45), style: StrokeStyle(lineWidth: 5, lineCap: .round))
                    .frame(width: side, height: side)
                    .position(x: rect.midX, y: rect.midY)
                Image(systemName: "qrcode")
                    .font(.system(size: 64, weight: .light))
                    .foregroundStyle(Color.white.opacity(active ? 0 : 0.18))
                    .position(x: rect.midX, y: rect.midY)
            }
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
    }
}

private struct Brackets: Shape {
    func path(in r: CGRect) -> Path {
        let l: CGFloat = 38, c: CGFloat = 26
        var p = Path()
        for (x, y, dx, dy) in [(r.minX, r.minY, 1.0, 1.0), (r.maxX, r.minY, -1.0, 1.0),
                               (r.minX, r.maxY, 1.0, -1.0), (r.maxX, r.maxY, -1.0, -1.0)] {
            p.move(to: CGPoint(x: x, y: y + dy * (c + l)))
            p.addLine(to: CGPoint(x: x, y: y + dy * c))
            p.addQuadCurve(to: CGPoint(x: x + dx * c, y: y), control: CGPoint(x: x, y: y))
            p.addLine(to: CGPoint(x: x + dx * (c + l), y: y))
        }
        return p
    }
}

/// AVCaptureSession with a QR metadata output.
private struct CameraPreview: UIViewRepresentable {
    let onText: (String) -> Void
    let onState: (QRScannerScreen.CameraState) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onText: onText) }

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        let coordinator = context.coordinator
        Task { @MainActor in
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized: break
            case .notDetermined:
                guard await AVCaptureDevice.requestAccess(for: .video) else { return onState(.denied) }
            default:
                return onState(.denied)
            }
            guard let device = AVCaptureDevice.default(for: .video),
                  let input = try? AVCaptureDeviceInput(device: device) else { return onState(.unavailable) }
            let session = AVCaptureSession()
            let output = AVCaptureMetadataOutput()
            guard session.canAddInput(input), session.canAddOutput(output) else { return onState(.unavailable) }
            session.addInput(input)
            session.addOutput(output)
            output.setMetadataObjectsDelegate(coordinator, queue: .main)
            output.metadataObjectTypes = [.qr]
            view.previewLayer.session = session
            view.previewLayer.videoGravity = .resizeAspectFill
            coordinator.session = session
            DispatchQueue.global(qos: .userInitiated).async { session.startRunning() }
            onState(.running)
        }
        return view
    }

    func updateUIView(_ uiView: PreviewView, context: Context) {}

    static func dismantleUIView(_ uiView: PreviewView, coordinator: Coordinator) {
        let session = coordinator.session
        DispatchQueue.global(qos: .userInitiated).async { session?.stopRunning() }
    }

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }

    final class Coordinator: NSObject, AVCaptureMetadataOutputObjectsDelegate, @unchecked Sendable {
        let onText: (String) -> Void
        var session: AVCaptureSession?
        private var last: String?

        init(onText: @escaping (String) -> Void) { self.onText = onText }

        func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject],
                            from connection: AVCaptureConnection) {
            guard let text = (objects.first as? AVMetadataMachineReadableCodeObject)?.stringValue, text != last else { return }
            last = text
            MainActor.assumeIsolated { onText(text) }
        }
    }
}
