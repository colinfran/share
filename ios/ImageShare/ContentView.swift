import PhotosUI
import SwiftUI

struct ContentView: View {
    @StateObject private var coordinator = TransferCoordinator()
    @Environment(\.scenePhase) private var scenePhase
    @State private var email = ""
    @State private var selection: [PhotosPickerItem] = []
    @State private var selectedImages: [SelectedImage] = []
    @State private var selectedReceiver: String?
    @State private var loading = false

    var body: some View {
        NavigationStack {
            Group {
                if coordinator.email == nil {
                    signIn
                } else {
                    sharing
                }
            }
            .padding()
            .navigationTitle("ImageShare")
            .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                guard let link = activity.webpageURL else { return }
                Task { await coordinator.verifyMagicLink(link) }
            }
            .onOpenURL { link in
                Task { await coordinator.verifyMagicLink(link) }
            }
            .task {
                await coordinator.restoreSession()
            }
            .onChange(of: selection) { _, items in
                Task { await loadImages(items) }
            }
            .onChange(of: scenePhase) { _, phase in
                if phase != .active {
                    Task { await coordinator.cancelForBackground() }
                }
            }
        }
    }

    private var signIn: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Send images to your browser")
                .font(.largeTitle.bold())
            Text("Sign in with the same email account you use in the browser.")
                .foregroundStyle(.secondary)
            TextField("Email address", text: $email)
                .textContentType(.emailAddress)
                .keyboardType(.emailAddress)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .textFieldStyle(.roundedBorder)
            Button("Email me a sign-in link") {
                Task { await coordinator.requestMagicLink(email: email) }
            }
            .buttonStyle(.borderedProminent)
            Text(coordinator.status)
                .foregroundStyle(.secondary)
            if let error = coordinator.error {
                Text(error).foregroundStyle(.red)
            }
            Spacer()
        }
        .padding(.top, 30)
    }

    private var sharing: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                VStack(alignment: .leading) {
                    Text("Signed in")
                        .font(.headline)
                    Text(coordinator.email ?? "")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button("Sign out") {
                    Task { await coordinator.signOut() }
                }
            }

            PhotosPicker(
                selection: $selection,
                maxSelectionCount: 10,
                matching: .images
            ) {
                Label("Choose images", systemImage: "photo.on.rectangle.angled")
            }
            .buttonStyle(.bordered)

            if loading {
                ProgressView("Preparing selected images…")
            } else if !selectedImages.isEmpty {
                Text("\(selectedImages.count) image(s) selected")
                    .font(.subheadline)
            }

            Text("Available browsers")
                .font(.headline)
            if coordinator.receivers.isEmpty {
                Text("Open the receiving page in a signed-in browser and keep it visible.")
                    .foregroundStyle(.secondary)
            } else {
                ForEach(coordinator.receivers) { receiver in
                    HStack {
                        VStack(alignment: .leading) {
                            Text(receiver.label)
                            Text(receiver.available ? "Ready" : "Busy")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button("Send") {
                            Task {
                                await coordinator.send(images: selectedImages, to: receiver)
                            }
                        }
                        .disabled(
                            !receiver.available ||
                                selectedImages.isEmpty ||
                                coordinator.status.hasPrefix("Sending") ||
                                loading
                        )
                    }
                    .padding(.vertical, 6)
                }
            }

            Text(coordinator.status)
                .font(.subheadline)
                .accessibilityLiveRegion(.polite)
            if let error = coordinator.error {
                Text(error).font(.footnote).foregroundStyle(.red)
            }
            if coordinator.status.contains("Sending") || coordinator.status.contains("Connecting") {
                Button("Cancel transfer", role: .destructive) {
                    Task { await coordinator.cancelTransfer() }
                }
            }
            Text("Images are sent over an encrypted WebRTC connection. A TURN server may temporarily relay encrypted traffic; image files are not uploaded to the application server.")
                .font(.footnote)
                .foregroundStyle(.secondary)
            Spacer()
        }
        .padding(.top, 12)
    }

    private func loadImages(_ items: [PhotosPickerItem]) async {
        guard !items.isEmpty else {
            selectedImages = []
            return
        }
        loading = true
        defer { loading = false }
        do {
            var loaded: [SelectedImage] = []
            var total = 0
            for item in items {
                guard let data = try await item.loadTransferable(type: Data.self) else {
                    throw SelectionError.unreadable
                }
                guard data.count <= 50 * 1024 * 1024 else {
                    throw SelectionError.tooLarge
                }
                total += data.count
                guard total <= 100 * 1024 * 1024 else {
                    throw SelectionError.batchTooLarge
                }
                let mime = item.supportedContentTypes
                    .compactMap(\.preferredMIMEType)
                    .first(where: { $0.hasPrefix("image/") }) ?? "image/jpeg"
                guard [
                    "image/jpeg", "image/png", "image/gif", "image/webp",
                    "image/heic", "image/heif",
                ].contains(mime) else {
                    throw SelectionError.unsupported
                }
                loaded.append(SelectedImage(data: data, mimeType: mime))
            }
            selectedImages = loaded
            coordinator.clearError()
        } catch {
            selectedImages = []
            coordinator.error = error.localizedDescription
        }
    }
}

private enum SelectionError: LocalizedError {
    case unreadable
    case tooLarge
    case batchTooLarge
    case unsupported

    var errorDescription: String? {
        switch self {
        case .unreadable: "Could not read one of the selected images."
        case .tooLarge: "Each image must be 50 MiB or smaller."
        case .batchTooLarge: "The selected images exceed the 100 MiB batch limit."
        case .unsupported: "Choose JPEG, PNG, GIF, WebP, or HEIC images."
        }
    }
}
