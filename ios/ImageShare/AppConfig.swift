import Foundation

enum AppConfig {
    static let baseURL: URL = {
        let value =
            Bundle.main.object(forInfoDictionaryKey: "IMAGESHARE_API_BASE_URL") as? String
            ?? "https://share.franceschini.email"
        guard let url = URL(string: value) else {
            fatalError("IMAGESHARE_API_BASE_URL must be a valid URL.")
        }
        return url
    }()

    static func endpoint(_ path: String) -> URL {
        URL(string: path, relativeTo: baseURL)!.absoluteURL
    }

    static var signalingURL: URL {
        var components = URLComponents(url: endpoint("/signal"), resolvingAgainstBaseURL: false)!
        components.scheme = baseURL.scheme == "https" ? "wss" : "ws"
        return components.url!
    }
}
