import Foundation
import UIKit
import UserNotifications

/// Local notifications only. Nothing here registers for remote push.
final class Notices: NSObject, UNUserNotificationCenterDelegate {
  static let shared = Notices()
  private let lock = NSLock()
  private var tapped: [String: String]?
  private var viewing = ""
  var onTap: (() -> Void)?

  private var center: UNUserNotificationCenter { UNUserNotificationCenter.current() }

  func install() {
    center.delegate = self
  }

  private static func name(_ s: UNAuthorizationStatus) -> String {
    switch s {
    case .authorized, .provisional, .ephemeral: return "granted"
    case .notDetermined: return "undetermined"
    default: return "denied"
    }
  }

  func permission(_ done: @escaping (String) -> Void) {
    center.getNotificationSettings { done(Notices.name($0.authorizationStatus)) }
  }

  func request(_ done: @escaping (String) -> Void) {
    center.requestAuthorization(options: [.alert, .sound]) { _, _ in self.permission(done) }
  }

  func post(_ n: NoticeRecord, _ done: @escaping (Bool) -> Void) {
    let content = UNMutableNotificationContent()
    content.title = n.title
    content.subtitle = n.subtitle
    content.body = n.body
    content.threadIdentifier = n.captainId.isEmpty ? "captains" : n.captainId
    content.userInfo = ["hostId": n.hostId, "captainId": n.captainId, "name": n.name, "kind": n.kind, "captains": n.captains]
    if n.quiet {
      content.interruptionLevel = .passive
    } else {
      content.sound = .default
      content.interruptionLevel = .active
    }
    center.add(UNNotificationRequest(identifier: n.id, content: content, trigger: nil)) { done($0 == nil) }
  }

  func clear(_ captainId: String, _ done: @escaping () -> Void) {
    center.getDeliveredNotifications { list in
      let ids = list.filter { ($0.request.content.userInfo["captainId"] as? String) == captainId }.map { $0.request.identifier }
      if !ids.isEmpty { self.center.removeDeliveredNotifications(withIdentifiers: ids) }
      done()
    }
  }

  func clearAll() {
    center.removeAllDeliveredNotifications()
    center.removeAllPendingNotificationRequests()
  }

  func setViewing(_ id: String) {
    lock.lock(); viewing = id; lock.unlock()
  }

  func takeTap() -> [String: String]? {
    lock.lock(); defer { lock.unlock() }
    let t = tapped
    tapped = nil
    return t
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
    let content = notification.request.content
    lock.lock(); let shown = viewing; lock.unlock()
    if !shown.isEmpty && (content.userInfo["captainId"] as? String) == shown {
      completionHandler([])
    } else if content.interruptionLevel == .passive {
      completionHandler([.list])
    } else {
      completionHandler([.banner, .list, .sound])
    }
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
    if response.actionIdentifier == UNNotificationDefaultActionIdentifier {
      let info = response.notification.request.content.userInfo
      let tap = ["hostId": info["hostId"] as? String ?? "", "captainId": info["captainId"] as? String ?? "", "name": info["name"] as? String ?? ""]
      // Held until JavaScript asks, which covers a cold start.
      lock.lock(); tapped = tap; lock.unlock()
      onTap?()
    }
    DispatchQueue.main.async { completionHandler() }
  }
}
