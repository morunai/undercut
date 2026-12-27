// swift-tools-version:5.9
// Vendored SwiftTerm v1.21.0 for the ccx macOS app (see VENDORED.md). Trimmed manifest: library target only,
// no Metal shader resource (the CoreGraphics renderer is used; the Metal path stays disabled), no build-info plugin.
import PackageDescription

let package = Package(
    name: "SwiftTerm",
    platforms: [.macOS(.v13)],
    products: [
        .library(name: "SwiftTerm", targets: ["SwiftTerm"]),
    ],
    targets: [
        .target(
            name: "SwiftTerm",
            path: "Sources/SwiftTerm",
            // The emulator is hot code (a `yes` flood through tmux is millions of scroll ops): optimize it even in
            // Debug builds of the app, where unoptimized generics are ~50x slower. The run-time checks for overlapping
            // access took about a tenth of the time to read output.
            swiftSettings: [.unsafeFlags(["-O", "-enforce-exclusivity=unchecked"])]
        ),
    ],
    swiftLanguageVersions: [.v5]
)
