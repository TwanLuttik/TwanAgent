import ActivityKit
import Foundation
import UIKit

private typealias Running = Activity<CaptainActivity>
private typealias Shown = CaptainActivity.ContentState

/// The one Live Activity. Updated locally only; nothing asks for a push token.
/// Calls run one after another, in the order they arrived.
final class LiveActivities {
  static let shared = LiveActivities()
  var onDismiss: (() -> Void)?

  private var current: Running?
  private var watching: Task<Void, Never>?
  private var tail: Task<Void, Never>?
  private let lock = NSLock()

  /// False in a build made without the widget extension.
  static let available: Bool = {
    guard Bundle.main.object(forInfoDictionaryKey: "NSSupportsLiveActivities") as? Bool == true,
      let plugins = Bundle.main.builtInPlugInsURL else { return false }
    return FileManager.default.fileExists(atPath: plugins.appendingPathComponent("CaptainLive.appex").path)
  }()

  var enabled: Bool { LiveActivities.available && ActivityAuthorizationInfo().areActivitiesEnabled }

  private func serial<T>(_ work: @escaping () async -> T, _ done: @escaping (T) -> Void) {
    lock.lock()
    let before = tail
    tail = Task {
      await before?.value
      done(await work())
    }
    lock.unlock()
  }

  private static func alive(_ a: Running) -> Bool {
    a.activityState == .active || a.activityState == .stale
  }

  private static func decode(_ json: String) -> Shown? {
    try? JSONDecoder().decode(Shown.self, from: Data(json.utf8))
  }

  private static func content(_ s: Shown, _ stale: Double) -> ActivityContent<Shown> {
    ActivityContent(state: s, staleDate: stale > 0 ? Date(timeIntervalSince1970: stale / 1000) : nil)
  }

  private func hold(_ a: Running?) {
    watching?.cancel()
    watching = nil
    current = a
    guard let a = a else { return }
    watching = Task { [weak self] in
      for await state in a.activityStateUpdates where state == .dismissed || state == .ended {
        guard !Task.isCancelled else { return }
        self?.serial({
          guard let self = self, self.current?.id == a.id else { return }
          self.current = nil
          self.watching = nil
          self.onDismiss?()
        }, { _ in })
        return
      }
    }
  }

  /// Keeps at most one running activity and clears the rest.
  func adopt(_ done: @escaping (String?) -> Void) {
    serial({ () -> String? in
      let all = Running.activities
      let keep = all.first { $0.id == self.current?.id && LiveActivities.alive($0) } ?? all.first(where: LiveActivities.alive)
      for a in all where a.id != keep?.id { await a.end(nil, dismissalPolicy: .immediate) }
      self.hold(keep)
      guard let a = keep,
        let data = try? JSONEncoder().encode(a.content.state),
        let state = try? JSONSerialization.jsonObject(with: data),
        let out = try? JSONSerialization.data(withJSONObject: ["owner": a.attributes.owner, "state": state]) else { return nil }
      return String(data: out, encoding: .utf8)
    }, done)
  }

  func start(owner: String, json: String, stale: Double, _ done: @escaping (String) -> Void) {
    serial({ () -> String in
      guard self.enabled else { return "off" }
      guard let s = LiveActivities.decode(json) else { return "off" }
      let front = await MainActor.run { UIApplication.shared.applicationState != .background }
      guard front else { return "later" }
      self.hold(nil)
      for a in Running.activities { await a.end(nil, dismissalPolicy: .immediate) }
      do {
        let a = try Running.request(attributes: CaptainActivity(owner: owner), content: LiveActivities.content(s, stale), pushType: nil)
        self.hold(a)
        return "ok"
      } catch let e as ActivityAuthorizationError {
        switch e {
        case .denied, .unsupported, .unentitled, .attributesTooLarge: return "off"
        default: return "later"
        }
      } catch {
        return "later"
      }
    }, done)
  }

  func update(json: String, stale: Double, _ done: @escaping (Bool) -> Void) {
    serial({ () -> Bool in
      guard let a = self.current, LiveActivities.alive(a) else {
        self.hold(nil)
        return false
      }
      if let s = LiveActivities.decode(json) { await a.update(LiveActivities.content(s, stale)) }
      return true
    }, done)
  }

  func end(json: String, linger: Double, _ done: @escaping () -> Void) {
    serial({ () -> Void in
      let mine = self.current?.id
      self.hold(nil)
      let last = linger > 0 ? LiveActivities.decode(json) : nil
      for a in Running.activities {
        if let s = last, a.id == mine {
          await a.end(LiveActivities.content(s, 0), dismissalPolicy: .after(Date(timeIntervalSinceNow: linger / 1000)))
        } else {
          await a.end(nil, dismissalPolicy: .immediate)
        }
      }
    }, { _ in done() })
  }
}
