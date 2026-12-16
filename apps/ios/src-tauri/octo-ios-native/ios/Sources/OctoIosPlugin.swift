import Foundation
import Network
import Tauri
import UIKit
import UserNotifications
import WebKit

private struct ShareFileArgs: Decodable {
    let name: String
    let contentBase64: String
    let mimeType: String
}

private struct BadgeArgs: Decodable {
    let count: Int
}

private struct BgGraceResponse: Encodable {
    let started: Bool
}

private struct DiscoveredHostPayload: Encodable {
    let name: String
    let hostId: String?
    let hostName: String?
    let urls: [String]
}

public final class OctoIosPlugin: Plugin {
    private let browserQueue = DispatchQueue(label: "com.ndolinschi.octo.ios.bonjour")
    private var browser: NWBrowser?
    private var resolvedHosts: [String: DiscoveredHostPayload] = [:]
    private var resolvers: [String: NWConnection] = [:]
    private var activeEndpoints: [String: NWBrowser.Result] = [:]
    private var retriedResolvers: Set<String> = []
    private var bgTaskId: UIBackgroundTaskIdentifier = .invalid

    @objc public func startDiscovery(_ invoke: Invoke) {
        browserQueue.async { [weak self] in
            guard let self else { return }
            self.stopBrowserLocked()

            let params = NWParameters.tcp
            params.includePeerToPeer = true
            let browser = NWBrowser(for: .bonjourWithTXTRecord(type: "_octo._tcp", domain: "local."), using: params)
            browser.browseResultsChangedHandler = { [weak self, weak browser] results, _ in
                guard let self, let browser, self.browser === browser else { return }
                self.handleBrowseResults(results)
            }
            browser.stateUpdateHandler = { [weak self, weak browser] state in
                guard let self, let browser, self.browser === browser else { return }
                switch state {
                case .failed, .cancelled:
                    self.stopBrowserLocked()
                default:
                    break
                }
            }
            self.browser = browser
            browser.start(queue: self.browserQueue)
            invoke.resolve()
        }
    }

    @objc public func stopDiscovery(_ invoke: Invoke) {
        browserQueue.async { [weak self] in
            self?.stopBrowserLocked()
            invoke.resolve()
        }
    }

    @objc public func shareFile(_ invoke: Invoke) {
        do {
            let args = try invoke.parseArgs(ShareFileArgs.self)
            guard let data = Data(base64Encoded: args.contentBase64) else {
                invoke.reject("Invalid base64 file content")
                return
            }
            let safeName = (args.name as NSString).lastPathComponent
            let cleanName = safeName.isEmpty ? "octo-export.txt" : safeName
            let tempURL = FileManager.default.temporaryDirectory.appendingPathComponent(cleanName)
            try data.write(to: tempURL, options: .atomic)

            DispatchQueue.main.async {
                guard let rootVC = Self.topViewController() else {
                    invoke.reject("No active window root view controller")
                    return
                }
                let activity = UIActivityViewController(activityItems: [tempURL], applicationActivities: nil)
                if let popover = activity.popoverPresentationController {
                    popover.sourceView = rootVC.view
                    popover.sourceRect = CGRect(
                        x: rootVC.view.bounds.midX,
                        y: rootVC.view.bounds.midY,
                        width: 0,
                        height: 0
                    )
                    popover.permittedArrowDirections = []
                }
                activity.completionWithItemsHandler = { _, _, _, _ in
                    try? FileManager.default.removeItem(at: tempURL)
                }
                rootVC.present(activity, animated: true) {
                    invoke.resolve()
                }
            }
        } catch {
            invoke.reject("Failed to share file: \(error.localizedDescription)")
        }
    }

    @objc public func setBadgeCount(_ invoke: Invoke) {
        do {
            let args = try invoke.parseArgs(BadgeArgs.self)
            let count = max(0, args.count)
            UNUserNotificationCenter.current().setBadgeCount(count) { error in
                if let error {
                    invoke.reject(error.localizedDescription)
                } else {
                    invoke.resolve()
                }
            }
        } catch {
            invoke.reject("Invalid badge count arguments")
        }
    }

    @objc public func beginBackgroundGrace(_ invoke: Invoke) {
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                invoke.resolve(BgGraceResponse(started: false))
                return
            }
            if self.bgTaskId != .invalid {
                UIApplication.shared.endBackgroundTask(self.bgTaskId)
                self.bgTaskId = .invalid
            }
            self.bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "octo-sse-grace") { [weak self] in
                guard let self, self.bgTaskId != .invalid else { return }
                UIApplication.shared.endBackgroundTask(self.bgTaskId)
                self.bgTaskId = .invalid
            }
            invoke.resolve(BgGraceResponse(started: self.bgTaskId != .invalid))
        }
    }

    @objc public func endBackgroundGrace(_ invoke: Invoke) {
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                invoke.resolve()
                return
            }
            if self.bgTaskId != .invalid {
                UIApplication.shared.endBackgroundTask(self.bgTaskId)
                self.bgTaskId = .invalid
            }
            invoke.resolve()
        }
    }

    private func stopBrowserLocked() {
        let oldBrowser = browser
        browser = nil
        oldBrowser?.browseResultsChangedHandler = nil
        oldBrowser?.stateUpdateHandler = nil
        oldBrowser?.cancel()
        for (_, conn) in resolvers {
            conn.stateUpdateHandler = nil
            conn.cancel()
        }
        resolvers.removeAll()
        activeEndpoints.removeAll()
        retriedResolvers.removeAll()
        resolvedHosts.removeAll()
    }

    private func handleBrowseResults(_ results: Set<NWBrowser.Result>) {
        var activeKeys = Set<String>()
        for result in results {
            guard case let .service(name, _, _, _) = result.endpoint else { continue }
            activeKeys.insert(name)
            activeEndpoints[name] = result
            startResolveIfNeeded(name: name, result: result)
        }

        let stale = Set(resolvedHosts.keys).union(activeEndpoints.keys).filter { !activeKeys.contains($0) }
        var changed = false
        for key in stale {
            if resolvedHosts.removeValue(forKey: key) != nil {
                changed = true
            }
            activeEndpoints.removeValue(forKey: key)
            retriedResolvers.remove(key)
            resolvers.removeValue(forKey: key)?.cancel()
        }
        if changed {
            emitDiscovered()
        }
    }

    private func startResolveIfNeeded(name: String, result: NWBrowser.Result) {
        if resolvers[name] != nil || resolvedHosts[name] != nil {
            return
        }
        var hostId: String?
        var hostName: String?
        if case let .bonjour(txt) = result.metadata {
            hostId = txt.dictionary["id"]
            hostName = txt.dictionary["name"] ?? name
        } else {
            hostName = name
        }

        let conn = NWConnection(to: result.endpoint, using: .tcp)
        resolvers[name] = conn
        conn.stateUpdateHandler = { [weak self, weak conn] state in
            guard let self, let conn, self.resolvers[name] === conn else { return }
            switch state {
            case .ready:
                if case let .hostPort(host, port) = conn.currentPath?.remoteEndpoint,
                   let url = Self.httpURL(host: host, port: port.rawValue) {
                    self.resolvedHosts[name] = DiscoveredHostPayload(
                        name: name,
                        hostId: hostId,
                        hostName: hostName,
                        urls: [url]
                    )
                    self.retriedResolvers.remove(name)
                    self.emitDiscovered()
                }
                self.resolvers.removeValue(forKey: name)
                conn.stateUpdateHandler = nil
                conn.cancel()
            case .failed:
                self.resolvers.removeValue(forKey: name)
                conn.stateUpdateHandler = nil
                conn.cancel()
                if self.resolvedHosts[name] == nil,
                   self.activeEndpoints[name] != nil,
                   !self.retriedResolvers.contains(name) {
                    self.retriedResolvers.insert(name)
                    self.browserQueue.asyncAfter(deadline: .now() + 1.5) { [weak self] in
                        guard let self,
                              let latest = self.activeEndpoints[name],
                              self.resolvedHosts[name] == nil
                        else { return }
                        self.startResolveIfNeeded(name: name, result: latest)
                    }
                }
            case .cancelled:
                self.resolvers.removeValue(forKey: name)
                conn.stateUpdateHandler = nil
            default:
                break
            }
        }
        conn.start(queue: browserQueue)
    }

    private func emitDiscovered() {
        let list = Array(resolvedHosts.values).sorted { $0.name < $1.name }
        guard let data = try? JSONEncoder().encode(list),
              let json = String(data: data, encoding: .utf8)
        else { return }
        let payload: JSObject = ["hostsJson": json]
        DispatchQueue.main.async { [weak self] in
            self?.trigger("octo-lan-hosts", data: payload)
        }
    }

    private static func httpURL(host: NWEndpoint.Host, port: UInt16) -> String? {
        switch host {
        case .ipv4(let addr):
            let text = "\(addr)".split(separator: "%").first.map(String.init) ?? "\(addr)"
            return "http://\(text):\(port)"
        case .ipv6(let addr):
            let text = "\(addr)".split(separator: "%").first.map(String.init) ?? "\(addr)"
            if text.hasPrefix("fe80:") {
                return nil
            }
            return "http://[\(text)]:\(port)"
        case .name(let name, _):
            return "http://\(name):\(port)"
        @unknown default:
            return nil
        }
    }

    private static func topViewController() -> UIViewController? {
        let scene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
            ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        var vc = scene?.windows.first { $0.isKeyWindow }?.rootViewController
            ?? scene?.windows.first?.rootViewController
        while let presented = vc?.presentedViewController {
            vc = presented
        }
        return vc
    }
}

@_cdecl("init_plugin_octo_ios")
public func initPlugin() -> Plugin {
    return OctoIosPlugin()
}
