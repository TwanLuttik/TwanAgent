import BackgroundTasks
import Foundation
import UIKit

/// Owns the app's background time. Everything runs on the main queue.
/// Native deadlines back up every task, so nothing outlives its time if JavaScript stalls.
final class Runtime {
  static let shared = Runtime()
  /// Observed by the generated AppDelegate (plugins/with-captain-alerts.js).
  static let startHost = Notification.Name("TwanAgentStartReactHost")

  private let bundle = Bundle.main.bundleIdentifier ?? ""
  private var refreshId: String { "\(bundle).refresh" }
  private var watchPrefix: String { "\(bundle).watch." }
  private let refreshKey = "TwanAgentAlertsRefresh"

  private var installed = false
  private var refreshRegistered = false
  private var lingerWanted = false
  private var linger: UIBackgroundTaskIdentifier = .invalid
  private var refresh: BGTask?
  private var refreshRound = 0
  private var watch: BGTask?
  private var watchId: String?
  private var ticker: DispatchSourceTimer?
  private var pace = 0.0
  private var headless = false
  private var link: String?
  private var away = false

  var emit: ((String) -> Void)?
  var owner: ObjectIdentifier?

  private var refreshWanted: Bool {
    get { UserDefaults.standard.bool(forKey: refreshKey) }
    set { UserDefaults.standard.set(newValue, forKey: refreshKey) }
  }

  private func permitted(_ id: String) -> Bool {
    (Bundle.main.object(forInfoDictionaryKey: "BGTaskSchedulerPermittedIdentifiers") as? [String])?.contains(id) ?? false
  }

  var canWatch: Bool {
    if #available(iOS 26.0, *) { return permitted(watchPrefix + "*") }
    return false
  }

  func install() {
    guard !installed else { return }
    installed = true
    if permitted(refreshId) {
      refreshRegistered = BGTaskScheduler.shared.register(forTaskWithIdentifier: refreshId, using: .main) { [weak self] task in
        self?.beginRefresh(task)
      }
    }
    let nc = NotificationCenter.default
    nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in self?.enteredBackground() }
    nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in self?.enteredForeground() }
    nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.enteredForeground() }
  }

  // MARK: JavaScript

  /// Called once JavaScript listens. Returns whether the app is in the background.
  func attach(_ owner: ObjectIdentifier, _ emit: @escaping (String) -> Void) -> Bool {
    // A reloaded runtime knows nothing of the task the old one held.
    endWatch(true)
    endLinger()
    self.owner = owner
    self.emit = emit
    // A normal launch can read as background until its scene connects, so only trust what was seen.
    if UIApplication.shared.applicationState != .background { away = false }
    if refresh != nil && UIApplication.shared.applicationState == .background {
      away = true
      DispatchQueue.main.async { self.emit?("refresh") }
    } else if refresh != nil {
      endRefresh(true)
    }
    updateTicker()
    return away
  }

  func detach(_ owner: ObjectIdentifier) {
    guard self.owner == owner else { return }
    self.owner = nil
    emit = nil
    endLinger()
    endWatch(false)
    updateTicker()
  }

  func opened(_ url: URL) {
    // React Native drops the link that opens a scene on a host started without one.
    if headless { link = url.absoluteString }
  }

  func takeLink() -> String? {
    defer { link = nil; headless = false }
    return link
  }

  // MARK: Leaving and returning

  func arm(linger: Bool, refresh: Bool) {
    lingerWanted = linger
    if refreshWanted != refresh {
      refreshWanted = refresh
      if refresh { schedule() } else if refreshRegistered { BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: refreshId) }
    }
  }

  func enteredBackground() {
    guard !away else { return }
    away = true
    schedule()
    guard let emit = emit else { return }
    if lingerWanted && watchId == nil && linger == .invalid {
      linger = UIApplication.shared.beginBackgroundTask(withName: "captain-alerts") { [weak self] in
        // The orderly stop below should have come first. This must end at once.
        self?.emit?("expiring")
        self?.endLinger()
      }
      // Ask for an orderly stop shortly before iOS does.
      let held = linger
      let left = UIApplication.shared.backgroundTimeRemaining
      let budget = left.isFinite && left < 600 ? max(1, left - 5) : 25
      DispatchQueue.main.asyncAfter(deadline: .now() + budget) { [weak self] in
        if let self = self, held != .invalid, self.linger == held { self.emit?("expiring") }
      }
    }
    updateTicker()
    emit("background")
  }

  func enteredForeground() {
    endLinger()
    guard away else { return }
    away = false
    updateTicker()
    emit?("foreground")
  }

  func endLinger() {
    guard linger != .invalid else { return }
    UIApplication.shared.endBackgroundTask(linger)
    linger = .invalid
    updateTicker()
  }

  // MARK: Refresh

  private func schedule() {
    guard refreshRegistered, refreshWanted else { return }
    let request = BGAppRefreshTaskRequest(identifier: refreshId)
    request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
    try? BGTaskScheduler.shared.submit(request)
  }

  private func beginRefresh(_ task: BGTask) {
    schedule()
    guard refreshWanted else { return task.setTaskCompleted(success: true) }
    endRefresh(false)
    refresh = task
    refreshRound += 1
    let round = refreshRound
    task.expirationHandler = { [weak self] in
      DispatchQueue.main.async {
        guard let self = self, self.refreshRound == round, self.refresh != nil else { return }
        self.emit?("refreshExpired")
        self.endRefresh(false)
      }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 27) { [weak self] in
      guard let self = self, self.refreshRound == round, self.refresh != nil else { return }
      self.emit?("refreshExpired")
      DispatchQueue.main.asyncAfter(deadline: .now() + 1) { if self.refreshRound == round { self.endRefresh(false) } }
    }
    updateTicker()
    if let emit = emit {
      emit("refresh")
    } else {
      // Launched without a scene: start JavaScript with no view. `attach` delivers the event.
      // With a scene already there, JavaScript is on its way.
      if UIApplication.shared.connectedScenes.isEmpty { headless = true }
      away = true
      NotificationCenter.default.post(name: Runtime.startHost, object: nil)
    }
  }

  func endRefresh(_ ok: Bool) {
    guard let task = refresh else { return }
    refresh = nil
    task.setTaskCompleted(success: ok)
    updateTicker()
  }

  // MARK: Continued processing

  func beginWatch(title: String, subtitle: String, progress: Double) -> Bool {
    guard #available(iOS 26.0, *), canWatch, watchId == nil, UIApplication.shared.applicationState == .active else { return false }
    let id = watchPrefix + UUID().uuidString
    let registered = BGTaskScheduler.shared.register(forTaskWithIdentifier: id, using: .main) { [weak self] task in
      guard let self = self, self.watchId == id, let task = task as? BGContinuedProcessingTask else {
        return task.setTaskCompleted(success: true)
      }
      self.watch = task
      task.progress.totalUnitCount = Runtime.scale
      task.progress.completedUnitCount = Runtime.units(progress)
      // Expiry and the user's cancel both arrive here.
      task.expirationHandler = { [weak self] in
        DispatchQueue.main.async {
          guard let self = self, self.watchId == id else { return }
          self.emit?("watchEnded")
          DispatchQueue.main.asyncAfter(deadline: .now() + 1) { if self.watchId == id { self.endWatch(false) } }
        }
      }
      self.updateTicker()
    }
    guard registered else { return false }
    let request = BGContinuedProcessingTaskRequest(identifier: id, title: title, subtitle: subtitle)
    request.strategy = .fail
    watchId = id
    do {
      try BGTaskScheduler.shared.submit(request)
      // Accepted but never started would leave JavaScript believing it runs.
      DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
        guard let self = self, self.watchId == id, self.watch == nil else { return }
        self.emit?("watchEnded")
        self.endWatch(false)
      }
      return true
    } catch {
      watchId = nil
      return false
    }
  }

  private static let scale: Int64 = 100_000

  private static func units(_ p: Double) -> Int64 {
    Int64((min(max(p.isFinite ? p : 0, 0), 0.99) * Double(scale)).rounded())
  }

  func updateWatch(title: String, subtitle: String, progress: Double) {
    guard #available(iOS 26.0, *), let task = watch as? BGContinuedProcessingTask else { return }
    // iOS ends tasks that look stalled, so every update moves a little.
    let now = task.progress.completedUnitCount
    task.progress.completedUnitCount = min(Runtime.scale - 1, max(now + 1, Runtime.units(progress)))
    if task.title != title || task.subtitle != subtitle { task.updateTitle(title, subtitle: subtitle) }
  }

  func endWatch(_ ok: Bool) {
    guard let id = watchId else { return }
    watchId = nil
    if let task = watch {
      watch = nil
      if #available(iOS 26.0, *), ok, let t = task as? BGContinuedProcessingTask {
        t.progress.completedUnitCount = t.progress.totalUnitCount
      }
      task.setTaskCompleted(success: ok)
    } else {
      BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: id)
    }
    updateTicker()
  }

  // MARK: Clock

  /// Drives JavaScript timers while background time is held.
  private func updateTicker() {
    var every = 0.0
    if emit != nil {
      if linger != .invalid || refresh != nil { every = 0.25 } else if watch != nil && away { every = 1 }
    }
    if every == pace { return }
    pace = every
    ticker?.cancel()
    ticker = nil
    if every == 0 { return }
    let t = DispatchSource.makeTimerSource(queue: .main)
    t.schedule(deadline: .now() + every, repeating: every, leeway: .milliseconds(Int(every * 300)))
    t.setEventHandler { [weak self] in self?.emit?("tick") }
    t.resume()
    ticker = t
  }
}
