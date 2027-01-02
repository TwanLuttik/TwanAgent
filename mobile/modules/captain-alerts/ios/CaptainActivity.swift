import ActivityKit
import Foundation

/// Shared by the app and the widget extension, which gets a copy at prebuild.
/// Everything shown travels in here: there is no App Group. Mirrors `LiveState` in src/alerts/live.ts.
struct CaptainActivity: ActivityAttributes {
  struct ContentState: Codable, Hashable {
    var id: String
    var name: String
    var project: String
    /// working, asking, done, or failed
    var phase: String
    var label: String
    var status: String
    var done: Int
    var total: Int
    var since: Double
    var ended: Double
    var updated: Double
    var count: Int
    var members: Int
    var from: Int
    var to: Int
    var wash: Int
    var wash2: Int
    var mark: Int
    var seed: Int
    var pixels: String
    var others: [Int]
    var link: String
  }

  /// A hash of the pairing this belongs to.
  var owner: String
}
