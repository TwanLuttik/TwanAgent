import ExpoModulesCore
import UIKit

/// Background task handlers and the notification delegate must be in place before launch ends.
public class CaptainAlertsSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    Notices.shared.install()
    Runtime.shared.install()
    return true
  }

  // Scene events reach these through Expo. Each is safe to receive twice.
  public func applicationDidEnterBackground(_ application: UIApplication) {
    Runtime.shared.enteredBackground()
  }

  public func applicationWillEnterForeground(_ application: UIApplication) {
    Runtime.shared.enteredForeground()
  }

  public func applicationDidBecomeActive(_ application: UIApplication) {
    Runtime.shared.enteredForeground()
  }

  public func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
    Runtime.shared.opened(url)
    return false
  }
}
