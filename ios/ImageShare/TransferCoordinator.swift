import Combine
import CryptoKit
import Foundation
import UniformTypeIdentifiers
import WebRTC

struct AvailableReceiver: Identifiable, Decodable {
    let clientId: String
    let label: String
    let available: Bool

    var id: String { clientId }
}

struct SelectedImage {
    let data: Data
    let mimeType: String
}

@MainActor
final class TransferCoordinator: NSObject, ObservableObject {
    @Published private(set) var email: String?
    @Published private(set) var receivers: [AvailableReceiver] = []
    @Published private(set) var status = "Sign in to begin."
    @Published private(set) var error: String?

    private let session: URLSession
    private var cookie: String?
    private var socket: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?
    private var heartbeat: Task<Void, Never>?
    private let factory = RTCPeerConnectionFactory()
    private var peer: RTCPeerConnection?
    private var channel: RTCDataChannel?
    private var transferId: String?
    private var receiverId: String?
    private var outgoingImages: [SelectedImage] = []
    private var imageIndex = 0
    private var completedBytes: Int64 = 0
    private var totalBytes: Int64 = 0
    private var lastProgressAt = Date.distantPast

    override init() {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        session = URLSession(configuration: configuration)
        super.init()
    }

    func restoreSession() async {
        guard let saved = SessionCredential.read() else { return }
        cookie = saved
        do {
            let response = try await request("/api/auth/get-session")
            let payload = try JSONSerialization.jsonObject(with: response) as? [String: Any]
            guard
                let user = payload?["user"] as? [String: Any],
                let address = user["email"] as? String
            else {
                await signOutLocally()
                return
            }
            email = address
            await connectSignaling()
        } catch {
            await signOutLocally()
        }
    }

    func requestMagicLink(email: String) async {
        error = nil
        do {
            let body: [String: Any] = [
                "email": email,
                "callbackURL": AppConfig.baseURL.absoluteString,
                "metadata": ["client": "ios"],
            ]
            _ = try await request(
                "/api/auth/sign-in/magic-link",
                method: "POST",
                body: body,
                requiresSession: false
            )
            status = "Check your email and open the sign-in link on this iPhone."
        } catch {
            self.error = error.localizedDescription
        }
    }

    func verifyMagicLink(_ link: URL) async {
        guard
            let components = URLComponents(url: link, resolvingAgainstBaseURL: false),
            let token = components.queryItems?.first(where: { $0.name == "token" })?.value,
            !token.isEmpty
        else {
            error = "The sign-in link is missing its verification token."
            return
        }

        do {
            var verifyURL = URLComponents(url: AppConfig.endpoint("/api/auth/magic-link/verify"), resolvingAgainstBaseURL: false)!
            verifyURL.queryItems = [URLQueryItem(name: "token", value: token)]
            var request = URLRequest(url: verifyURL.url!)
            request.setValue("application/json", forHTTPHeaderField: "Accept")
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode)
            else {
                throw TransferError.server("This sign-in link expired or was already used.")
            }

            let cookieValue = try sessionCookie(from: http, responseData: data)
            try SessionCredential.save(cookieValue)
            cookie = cookieValue
            let payload = try JSONSerialization.jsonObject(with: data) as? [String: Any]
            let user = payload?["user"] as? [String: Any]
            email = user?["email"] as? String
            status = "Signed in."
            await connectSignaling()
        } catch {
            self.error = error.localizedDescription
        }
    }

    func signOut() async {
        if cookie != nil {
            _ = try? await request("/api/auth/sign-out", method: "POST")
        }
        await signOutLocally()
    }

    func clearError() {
        error = nil
    }

    func send(images: [SelectedImage], to receiver: AvailableReceiver) async {
        error = nil
        guard !images.isEmpty else {
            error = "Choose at least one image."
            return
        }
        guard images.count <= 10 else {
            error = "Choose no more than 10 images."
            return
        }
        guard images.allSatisfy({ $0.data.count <= 50 * 1024 * 1024 }) else {
            error = "Each image must be 50 MiB or smaller."
            return
        }
        guard images.reduce(Int64(0), { $0 + Int64($1.data.count) }) <= 100 * 1024 * 1024 else {
            error = "The batch must be 100 MiB or smaller."
            return
        }
        guard receivers.contains(where: { $0.id == receiver.id && $0.available }) else {
            error = "That browser is no longer available."
            return
        }

        outgoingImages = images
        imageIndex = 0
        completedBytes = 0
        totalBytes = images.reduce(0) { $0 + Int64($1.data.count) }
        receiverId = receiver.clientId
        let id = UUID().uuidString.lowercased()
        transferId = id
        status = "Waiting for the browser to accept…"
        await sendSignal([
            "type": "transfer.request",
            "transferId": id,
            "targetClientId": receiver.clientId,
            "files": images.map { ["size": $0.data.count, "type": $0.mimeType] },
        ])
    }

    func cancelTransfer() async {
        if let transferId {
            await sendSignal(["type": "transfer.cancel", "transferId": transferId])
        }
        cleanupPeer()
        outgoingImages.removeAll(keepingCapacity: false)
        transferId = nil
        status = "Transfer cancelled."
    }

    func cancelForBackground() async {
        guard transferId != nil else { return }
        await cancelTransfer()
    }

    private func request(
        _ path: String,
        method: String = "GET",
        body: [String: Any]? = nil,
        requiresSession: Bool = true
    ) async throws -> Data {
        var request = URLRequest(url: AppConfig.endpoint(path))
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        if requiresSession, let cookie {
            request.setValue(cookie, forHTTPHeaderField: "Cookie")
        }
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw TransferError.server("The server returned an invalid response.")
        }
        guard (200..<300).contains(http.statusCode) else {
            if http.statusCode == 401 {
                await signOutLocally()
                throw TransferError.server("Your session expired. Sign in again.")
            }
            throw TransferError.server(
                String(data: data, encoding: .utf8) ?? "Request failed (\(http.statusCode))."
            )
        }
        if requiresSession, let refreshed = try? sessionCookie(from: http, responseData: data) {
            cookie = refreshed
            try? SessionCredential.save(refreshed)
        }
        return data
    }

    private func sessionCookie(from response: HTTPURLResponse, responseData: Data) throws -> String {
        if let payload = try? JSONSerialization.jsonObject(with: responseData) as? [String: Any],
           let session = payload["session"] as? [String: Any],
           let token = session["token"] as? String {
            return "better-auth.session_token=\(token)"
        }

        let headerFields = response.allHeaderFields.reduce(into: [String: String]()) { result, item in
            guard let key = item.key as? String, let value = item.value as? String else { return }
            result[key] = value
        }
        guard let setCookie = headerFields.first(where: { $0.key.lowercased() == "set-cookie" })?.value else {
            throw TransferError.server("The server did not return a session credential.")
        }
        let cookies = HTTPCookie.cookies(
            withResponseHeaderFields: ["Set-Cookie": setCookie],
            for: AppConfig.baseURL
        )
        guard let sessionCookie = cookies.first(where: { $0.name.contains("session_token") }) else {
            throw TransferError.server("The server did not return a session cookie.")
        }
        return "\(sessionCookie.name)=\(sessionCookie.value)"
    }

    private func connectSignaling() async {
        guard cookie != nil else { return }
        do {
            let ticketData = try await request("/api/realtime-ticket", method: "POST")
            guard let ticket = (try JSONSerialization.jsonObject(with: ticketData) as? [String: Any])?["ticket"] as? String else {
                throw TransferError.server("Could not create a signaling ticket.")
            }
            let task = session.webSocketTask(with: AppConfig.signalingURL)
            socket = task
            task.resume()
            try await sendSocket(["type": "auth.ticket", "ticket": ticket])
            receiveTask = Task { await receiveMessages() }
            status = "Connecting…"
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func receiveMessages() async {
        guard let socket else { return }
        while !Task.isCancelled {
            do {
                let message = try await socket.receive()
                guard case let .string(text) = message,
                      let data = text.data(using: .utf8),
                      let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
                else { continue }
                await handleSignal(object)
            } catch {
                status = "Disconnected. Reopen the app to reconnect."
                receivers = []
                return
            }
        }
    }

    private func handleSignal(_ message: [String: Any]) async {
        switch message["type"] as? String {
        case "auth.ok":
            await sendSignal(["type": "hello", "role": "ios"])
            startHeartbeat()
        case "hello":
            status = "Ready to send."
        case "presence.snapshot":
            receivers = (message["receivers"] as? [[String: Any]] ?? []).compactMap {
                guard let clientId = $0["clientId"] as? String,
                      let label = $0["label"] as? String
                else { return nil }
                return AvailableReceiver(
                    clientId: clientId,
                    label: label,
                    available: $0["available"] as? Bool ?? false
                )
            }
        case "transfer.requested":
            status = "Waiting for acceptance…"
        case "transfer.accepted":
            status = "Connecting to browser…"
            await createPeerConnection()
        case "rtc.answer":
            guard let description = message["description"] as? [String: Any],
                  let sdp = description["sdp"] as? String
            else { return }
            let answer = RTCSessionDescription(type: .answer, sdp: sdp)
            peer?.setRemoteDescription(answer) { [weak self] error in
                if let error {
                    Task { @MainActor in self?.error = error.localizedDescription }
                }
            }
        case "rtc.ice":
            guard let candidate = message["candidate"] as? [String: Any],
                  let sdp = candidate["candidate"] as? String,
                  let mid = candidate["sdpMid"] as? String,
                  let line = candidate["sdpMLineIndex"] as? Int
            else { return }
            peer?.add(
                RTCIceCandidate(sdp: sdp, sdpMLineIndex: Int32(line), sdpMid: mid)
            )
        case "transfer.progress":
            let sent = message["bytesTransferred"] as? Int64 ?? 0
            let total = message["totalBytes"] as? Int64 ?? totalBytes
            status = "Sending \(formatBytes(sent)) of \(formatBytes(total))…"
        case "transfer.complete":
            cleanupPeer()
            outgoingImages.removeAll(keepingCapacity: false)
            transferId = nil
            status = "All images sent and verified."
        case "transfer.cancelled":
            cleanupPeer()
            outgoingImages.removeAll(keepingCapacity: false)
            transferId = nil
            status = "Transfer cancelled."
        case "error":
            error = message["message"] as? String ?? "Signaling error."
        default:
            break
        }
    }

    private func createPeerConnection() async {
        guard let transferId else { return }
        do {
            let response = try await request("/api/ice-config", method: "POST")
            let entries = try JSONSerialization.jsonObject(with: response) as? [[String: Any]] ?? []
            let iceServers = entries.compactMap { entry -> RTCIceServer? in
                let urls = entry["urls"] as? [String] ?? (entry["urls"] as? String).map { [$0] } ?? []
                guard !urls.isEmpty else { return nil }
                return RTCIceServer(
                    urlStrings: urls,
                    username: entry["username"] as? String ?? "",
                    credential: entry["credential"] as? String ?? ""
                )
            }
            let configuration = RTCConfiguration()
            configuration.iceServers = iceServers
            let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
            guard let connection = factory.peerConnection(
                with: configuration,
                constraints: constraints,
                delegate: self
            ) else {
                throw TransferError.server("Could not create a WebRTC connection.")
            }
            peer = connection
            let dataChannelConfiguration = RTCDataChannelConfiguration()
            dataChannelConfiguration.isOrdered = true
            guard let dataChannel = connection.dataChannel(
                forLabel: "imageshare-images",
                configuration: dataChannelConfiguration
            ) else {
                throw TransferError.server("Could not create an image data channel.")
            }
            channel = dataChannel
            dataChannel.delegate = self
            connection.offer(for: constraints) { [weak self] description, error in
                guard let self, let description, error == nil else {
                    Task { @MainActor in self?.error = error?.localizedDescription ?? "Offer creation failed." }
                    return
                }
                connection.setLocalDescription(description) { error in
                    Task { @MainActor in
                        guard error == nil else {
                            self.error = error?.localizedDescription
                            return
                        }
                        await self.sendSignal([
                            "type": "rtc.offer",
                            "transferId": transferId,
                            "description": ["type": "offer", "sdp": description.sdp],
                        ])
                    }
                }
            }
        } catch {
            self.error = error.localizedDescription
            await cancelTransfer()
        }
    }

    private func sendNextImage() {
        guard let channel, channel.readyState == .open else { return }
        guard imageIndex < outgoingImages.count else {
            _ = sendData(["type": "batch-end"])
            return
        }

        let image = outgoingImages[imageIndex]
        let digest = SHA256.hash(data: image.data)
            .map { String(format: "%02x", $0) }
            .joined()
        guard sendData([
            "type": "file-start",
            "index": imageIndex,
            "size": image.data.count,
            "mime": image.mimeType,
            "sha256": digest,
        ]) else {
            error = "Could not start image transfer."
            return
        }

        Task { @MainActor in
            var offset = 0
            while offset < image.data.count {
                guard let channel = self.channel, channel.readyState == .open else { return }
                while channel.bufferedAmount > 1_048_576 {
                    try? await Task.sleep(for: .milliseconds(20))
                }
                let end = min(offset + 32 * 1024, image.data.count)
                let chunk = image.data.subdata(in: offset..<end)
                guard channel.sendData(RTCDataBuffer(data: chunk, isBinary: true)) else {
                    self.error = "The image data channel stopped accepting data."
                    await self.cancelTransfer()
                    return
                }
                offset = end
                let now = Date()
                if now.timeIntervalSince(self.lastProgressAt) >= 0.25 {
                    self.lastProgressAt = now
                    await self.sendSignal([
                        "type": "transfer.progress",
                        "transferId": self.transferId ?? "",
                        "bytesTransferred": self.completedBytes + Int64(offset),
                        "totalBytes": self.totalBytes,
                    ])
                }
            }
            _ = self.sendData(["type": "file-end"])
        }
    }

    private func handleDataChannel(_ data: Data) {
        guard
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            object["type"] as? String == "file-ack",
            let index = object["index"] as? Int,
            index == imageIndex,
            imageIndex < outgoingImages.count
        else { return }

        completedBytes += Int64(outgoingImages[imageIndex].data.count)
        imageIndex += 1
        sendNextImage()
    }

    private func sendData(_ object: [String: Any]) -> Bool {
        guard let data = try? JSONSerialization.data(withJSONObject: object),
              let channel,
              channel.readyState == .open
        else { return false }
        return channel.sendData(RTCDataBuffer(data: data, isBinary: false))
    }

    private func sendSignal(_ message: [String: Any]) async {
        guard socket != nil else { return }
        do {
            try await sendSocket(message)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func sendSocket(_ message: [String: Any]) async throws {
        guard let data = try? JSONSerialization.data(withJSONObject: message),
              let text = String(data: data, encoding: .utf8),
              let socket
        else { throw TransferError.server("Signaling socket is unavailable.") }
        try await socket.send(.string(text))
    }

    private func startHeartbeat() {
        heartbeat?.cancel()
        heartbeat = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(20))
                guard let self else { return }
                await self.sendSignal(["type": "presence.heartbeat"])
            }
        }
    }

    private func cleanupPeer() {
        channel?.delegate = nil
        channel?.close()
        peer?.close()
        channel = nil
        peer = nil
        receiverId = nil
    }

    private func signOutLocally() async {
        heartbeat?.cancel()
        receiveTask?.cancel()
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        cleanupPeer()
        SessionCredential.delete()
        cookie = nil
        email = nil
        receivers = []
        transferId = nil
        outgoingImages.removeAll(keepingCapacity: false)
        status = "Signed out."
    }

    private func formatBytes(_ bytes: Int64) -> String {
        String(format: "%.1f MiB", Double(bytes) / 1_048_576)
    }
}

extension TransferCoordinator: RTCPeerConnectionDelegate {
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        Task { @MainActor in
            await sendSignal([
                "type": "rtc.ice",
                "transferId": transferId ?? "",
                "candidate": [
                    "candidate": candidate.sdp,
                    "sdpMid": candidate.sdpMid ?? "",
                    "sdpMLineIndex": candidate.sdpMLineIndex,
                ],
            ])
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
        Task { @MainActor in
            if newState == .failed || newState == .disconnected {
                status = "Peer connection lost."
                await cancelTransfer()
            }
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    nonisolated func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
        Task { @MainActor in
            channel = dataChannel
            dataChannel.delegate = self
        }
    }
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didStartReceivingOn transceiver: RTCRtpTransceiver) {}
}

extension TransferCoordinator: RTCDataChannelDelegate {
    nonisolated func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        Task { @MainActor in
            if dataChannel.readyState == .open {
                status = "Sending images…"
                sendNextImage()
            }
        }
    }

    nonisolated func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        guard !buffer.isBinary else { return }
        Task { @MainActor in handleDataChannel(buffer.data) }
    }
}

private enum TransferError: LocalizedError {
    case server(String)

    var errorDescription: String? {
        switch self {
        case .server(let message): message
        }
    }
}
