import ExpoModulesCore
import Foundation
import UIKit

struct NoticeRecord: Record {
  @Field var id: String = ""
  @Field var captains: [String] = []
  @Field var hostId: String = ""
  @Field var captainId: String = ""
  @Field var name: String = ""
  @Field var kind: String = ""
  @Field var title: String = ""
  @Field var subtitle: String = ""
  @Field var body: String = ""
  @Field var quiet: Bool = false
}

/// What was already announced. Readable while locked, and kept out of backups.
enum SeenFile {
  private static var dir: URL? {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?.appendingPathComponent("captain-alerts", isDirectory: true)
  }
  private static func file(_ name: String) -> URL? { dir?.appendingPathComponent(name) }

  static func read(_ name: String = "seen.json") -> String? {
    guard let file = file(name), let data = try? Data(contentsOf: file) else { return nil }
    return String(data: data, encoding: .utf8)
  }

  static func write(_ text: String, _ name: String = "seen.json") {
    guard var dir = dir, let file = file(name) else { return }
    let protection = FileProtectionType.completeUntilFirstUserAuthentication
    if !FileManager.default.fileExists(atPath: dir.path) {
      try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.protectionKey: protection])
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try? dir.setResourceValues(values)
    }
    try? Data(text.utf8).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }

  static func clear(_ name: String = "seen.json") {
    if let file = file(name) { try? FileManager.default.removeItem(at: file) }
  }
}

public class CaptainAlertsModule: Module {
  private func send(_ event: String) {
    sendEvent("onEvent", ["event": event])
  }

  private func onMain(_ work: @escaping (Runtime) -> Void) {
    DispatchQueue.main.async { work(Runtime.shared) }
  }

  public func definition() -> ModuleDefinition {
    Name("CaptainAlerts")

    Events("onEvent")

    OnDestroy {
      let me = ObjectIdentifier(self)
      DispatchQueue.main.async { Runtime.shared.detach(me) }
    }

    Function("canWatch") { () -> Bool in
      Runtime.shared.canWatch
    }

    // Notifications

    AsyncFunction("permission") { (promise: Promise) in
      Notices.shared.permission { promise.resolve($0) }
    }

    AsyncFunction("request") { (promise: Promise) in
      Notices.shared.request { promise.resolve($0) }
    }

    AsyncFunction("post") { (notice: NoticeRecord, promise: Promise) in
      Notices.shared.post(notice) { promise.resolve($0) }
    }

    AsyncFunction("clear") { (captainId: String, promise: Promise) in
      Notices.shared.clear(captainId) { promise.resolve() }
    }

    Function("clearAll") {
      Notices.shared.clearAll()
    }

    Function("setViewing") { (captainId: String) in
      Notices.shared.setViewing(captainId)
    }

    Function("takeTap") { () -> [String: Any]? in
      Notices.shared.takeTap()
    }

    Function("openSettings") {
      DispatchQueue.main.async {
        if let url = URL(string: UIApplication.openNotificationSettingsURLString) { UIApplication.shared.open(url) }
      }
    }

    // Seen state

    Function("readSeen") { () -> String? in
      SeenFile.read()
    }

    Function("writeSeen") { (text: String) in
      SeenFile.write(text)
    }

    Function("clearSeen") {
      SeenFile.clear()
    }

    // Background time

    AsyncFunction("attach") { () -> Bool in
      Notices.shared.onTap = { [weak self] in self?.send("tap") }
      LiveActivities.shared.onDismiss = { [weak self] in self?.send("liveDismissed") }
      return Runtime.shared.attach(ObjectIdentifier(self)) { [weak self] in self?.send($0) }
    }.runOnQueue(.main)

    AsyncFunction("takeLink") { () -> String? in
      Runtime.shared.takeLink()
    }.runOnQueue(.main)

    AsyncFunction("unlocked") { () -> Bool in
      UIApplication.shared.isProtectedDataAvailable
    }.runOnQueue(.main)

    Function("arm") { (linger: Bool, refresh: Bool) in
      onMain { $0.arm(linger: linger, refresh: refresh) }
    }

    Function("releaseTime") {
      onMain { $0.endLinger() }
    }

    Function("refreshed") { (ok: Bool) in
      onMain { $0.endRefresh(ok) }
    }

    AsyncFunction("watch") { (title: String, subtitle: String, progress: Double) -> Bool in
      Runtime.shared.beginWatch(title: title, subtitle: subtitle, progress: progress)
    }.runOnQueue(.main)

    Function("progress") { (title: String, subtitle: String, progress: Double) in
      onMain { $0.updateWatch(title: title, subtitle: subtitle, progress: progress) }
    }

    Function("unwatch") { (ok: Bool) in
      onMain { $0.endWatch(ok) }
    }

    // Live Activity

    Function("liveScheme") { () -> String? in
      guard LiveActivities.available else { return nil }
      let types = Bundle.main.object(forInfoDictionaryKey: "CFBundleURLTypes") as? [[String: Any]] ?? []
      return types.flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] }.first { $0.hasPrefix("twanagent") }
    }

    Function("liveEnabled") { () -> Bool in
      LiveActivities.shared.enabled
    }

    AsyncFunction("liveAdopt") { (promise: Promise) in
      LiveActivities.shared.adopt { promise.resolve($0) }
    }

    AsyncFunction("liveStart") { (owner: String, json: String, stale: Double, promise: Promise) in
      LiveActivities.shared.start(owner: owner, json: json, stale: stale) { promise.resolve($0) }
    }

    AsyncFunction("liveUpdate") { (json: String, stale: Double, promise: Promise) in
      LiveActivities.shared.update(json: json, stale: stale) { promise.resolve($0) }
    }

    AsyncFunction("liveEnd") { (json: String, linger: Double, promise: Promise) in
      LiveActivities.shared.end(json: json, linger: linger) { promise.resolve() }
    }

    Function("liveSettings") {
      DispatchQueue.main.async {
        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
      }
    }

    Function("readLive") { () -> String? in
      SeenFile.read("live.json")
    }

    Function("writeLive") { (text: String) in
      SeenFile.write(text, "live.json")
    }

    Function("clearLive") {
      SeenFile.clear("live.json")
    }
  }
}
