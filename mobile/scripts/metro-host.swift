#if DEBUG
// Added to the generated AppDelegate.swift by `build-ios.sh --debug`.
// Tries every known address of the Mac at once and uses the first that answers,
// so the same build finds Metro over Wi-Fi, USB (Bonjour), or Tailscale.
enum MetroHost {
  static let built = "@HOSTS@"
  static let hostsKey = "TwanAgentMetroHosts"
  static let onlyKey = "TwanAgentMetroOnly"
  static let lastKey = "TwanAgentMetroLast"

  static func list(_ s: String?) -> [String] {
    (s ?? "").split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
  }

  /// Points React Native at a reachable Metro. Returns a URL to show when none answers.
  static func choose(root: String) -> URL? {
    let defaults = UserDefaults.standard
    let env = ProcessInfo.processInfo.environment
    // `npm run dev:ios` passes fresh addresses at launch. Keep them for later launches.
    if let fresh = env["TWANAGENT_METRO_HOSTS"] {
      defaults.set(fresh, forKey: hostsKey)
      defaults.set(env["TWANAGENT_METRO_ONLY"] ?? "", forKey: onlyKey)
    }
    let settings = RCTBundleURLProvider.sharedSettings()
    let only = list(defaults.string(forKey: onlyKey))
    var hosts: [String] = []
    for h in list(defaults.string(forKey: lastKey)) + list(defaults.string(forKey: hostsKey)) + list(built) where !hosts.contains(h) {
      hosts.append(h)
    }
    let candidates = only.isEmpty ? hosts : only
    if let found = first(candidates) {
      defaults.set(found, forKey: lastKey)
      settings.jsLocation = found
      return nil
    }
    guard let guess = candidates.first else { return nil }
    settings.jsLocation = guess
    return RCTBundleURLProvider.jsBundleURL(forBundleRoot: root, packagerHost: guess, enableDev: true, enableMinification: false, inlineSourceMap: false)
  }

  static func first(_ hosts: [String]) -> String? {
    if hosts.isEmpty { return nil }
    let lock = NSLock()
    let done = DispatchSemaphore(value: 0)
    var winner: String?
    var left = hosts.count
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 5
    config.timeoutIntervalForResource = 5
    let session = URLSession(configuration: config)
    defer { session.invalidateAndCancel() }
    for host in hosts {
      guard let url = URL(string: "http://\(host)/status") else {
        lock.lock(); left -= 1; if left == 0 { done.signal() }; lock.unlock()
        continue
      }
      session.dataTask(with: url) { data, _, _ in
        let ok = data.flatMap { String(data: $0, encoding: .utf8) } == "packager-status:running"
        lock.lock()
        left -= 1
        if ok && winner == nil { winner = host; done.signal() } else if left == 0 { done.signal() }
        lock.unlock()
      }.resume()
    }
    _ = done.wait(timeout: .now() + 6)
    lock.lock(); defer { lock.unlock() }
    return winner
  }
}
#endif
