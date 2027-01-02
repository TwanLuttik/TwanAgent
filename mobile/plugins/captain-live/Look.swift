import CoreGraphics
import SwiftUI
import UIKit

typealias Shown = CaptainActivity.ContentState

extension Color {
  init(rgb: Int, _ alpha: Double = 1) {
    self.init(.sRGB, red: Double((rgb >> 16) & 255) / 255, green: Double((rgb >> 8) & 255) / 255, blue: Double(rgb & 255) / 255, opacity: alpha)
  }
}

/// Tokens from src/ui/theme.ts.
enum Theme {
  static let canvas = Color(rgb: 0x0a0a0a)
  static let ink = Color(rgb: 0xf5f5f5)
  static let soft = ink.opacity(0.84)
  static let dim = ink.opacity(0.62)
  static let faint = ink.opacity(0.42)
  static let rail = ink.opacity(0.14)
  static let ok = Color(rgb: 0x34c759)
  static let err = Color(rgb: 0xff453a)
  static let warn = Color(rgb: 0xff9f0a)
}

extension Shown {
  var start: Date { Date(timeIntervalSince1970: since) }
  var span: ClosedRange<Date> { start...start.addingTimeInterval(12 * 3600) }
  var url: URL? { URL(string: link) }
  var accent: Color { Color(rgb: mark) }
  var known: Bool { total > 0 }
  var fraction: Double { total > 0 ? min(1, max(0, Double(done) / Double(total))) : 0 }
  var over: Bool { ended > 0 }
  /// Room for the timer in ems, with slack for the 15 minutes before it goes stale.
  var clockWidth: CGFloat { updated - since > 2640 ? 4.3 : 3.2 }

  var tone: Color {
    switch phase {
    case "asking": return Theme.warn
    case "done": return Theme.ok
    case "failed": return Theme.err
    default: return accent
    }
  }

  var symbol: String? {
    switch phase {
    case "asking": return "hand.raised.fill"
    case "done": return "checkmark"
    case "failed": return "exclamationmark"
    default: return nil
    }
  }

  var took: String {
    let s = max(0, Int(ended - since))
    if s < 60 { return "\(s)s" }
    if s < 3600 { return "\(s / 60)m" }
    return "\(s / 3600)h \((s % 3600) / 60)m"
  }

  var crowd: String? {
    if count > 1 { return "\(count) active" }
    if members > 0 && phase == "working" { return members == 1 ? "1 member" : "\(members) members" }
    return nil
  }
}

// MARK: Pixels

private func mix(_ a: (Double, Double, Double), _ b: (Double, Double, Double), _ t: Double) -> (Double, Double, Double) {
  let u = min(1, max(0, t))
  return ((a.0 + (b.0 - a.0) * u).rounded(), (a.1 + (b.1 - a.1) * u).rounded(), (a.2 + (b.2 - a.2) * u).rounded())
}

private func parts(_ c: Int) -> (Double, Double, Double) {
  (Double((c >> 16) & 255), Double((c >> 8) & 255), Double(c & 255))
}

private func image(_ w: Int, _ h: Int, _ px: [UInt8]) -> UIImage? {
  guard let provider = CGDataProvider(data: Data(px) as CFData),
    let cg = CGImage(width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: w * 4, space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue), provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
  else { return nil }
  return UIImage(cgImage: cg)
}

private final class Cache {
  static let shared = Cache()
  let store: NSCache<NSString, UIImage> = {
    let c = NSCache<NSString, UIImage>()
    c.countLimit = 12
    return c
  }()
  func get(_ key: String, _ make: () -> UIImage?) -> UIImage? {
    if let hit = store.object(forKey: key as NSString) { return hit }
    let made = make()
    if let made = made { store.setObject(made, forKey: key as NSString) }
    return made
  }
}

/// Unpacks `packAvatar` and paints it like `captainAvatarInk` in src/lib/avatar.ts.
func avatarImage(_ s: Shown) -> UIImage? {
  guard !s.pixels.isEmpty else { return nil }
  return Cache.shared.get("a\(s.from).\(s.to).\(s.pixels)") {
    var text = s.pixels.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    while text.count % 4 != 0 { text += "=" }
    let n = 32
    guard let data = Data(base64Encoded: text), data.count == n * n * 3 / 8 else { return nil }
    let bytes = [UInt8](data) + [0]
    let from = parts(s.from), to = parts(s.to)
    var px = [UInt8](repeating: 0, count: n * n * 4)
    for i in 0..<(n * n) {
      let bit = i * 3
      let v = (Int(bytes[bit >> 3]) << 8) | Int(bytes[(bit >> 3) + 1])
      let level = (v >> (13 - (bit & 7))) & 7
      guard level >= 1 && level <= 5 else { continue }
      let base = mix(from, to, Double(i % n + i / n) / Double(n * 2 - 2))
      let c: (Double, Double, Double)
      switch level {
      case 3: c = mix(base, (14, 16, 22), 0.72)
      case 4: c = mix(base, (14, 16, 22), 0.42)
      case 5: c = mix(base, (255, 255, 255), 0.88)
      case 2: c = mix(base, (236, 240, 255), 0.5)
      default: c = base
      }
      px[i * 4] = UInt8(c.0); px[i * 4 + 1] = UInt8(c.1); px[i * 4 + 2] = UInt8(c.2); px[i * 4 + 3] = 255
    }
    return image(n, n, px)
  }
}

private func bayer(_ x: Int, _ y: Int) -> Double {
  var value = 0
  for bit in 0..<3 {
    let a = (x >> bit) & 1, b = (y >> bit) & 1
    value = (value << 2) | ((a ^ b) << 1) | b
  }
  return (Double(value) + 0.5) / 64
}

/// The dithered wash of `ditherField` in src/lib/tint.ts.
func ditherImage(_ s: Shown) -> UIImage? {
  Cache.shared.get("d\(s.seed).\(s.wash).\(s.wash2)") {
    let cols = 200, rows = 40, tile = 384.0
    var r = (UInt32(truncatingIfNeeded: s.seed) &* 0x9e3779b1) ^ 0x85ebca6b
    var ph: [Double] = []
    for _ in 0..<4 {
      r = r &* 1664525 &+ 1013904223
      ph.append(Double(r) / 4294967296 * .pi * 2)
    }
    let a = parts(s.wash), b = parts(s.wash2)
    var px = [UInt8](repeating: 0, count: cols * rows * 4)
    for x in 0..<cols {
      let turn = Double(x) / tile * .pi * 2
      let swell = sin(turn * 2 + ph[0]) * 0.5 + sin(turn * 5 + ph[1]) * 0.3 + sin(turn * 9 + ph[2]) * 0.2
      let reach = 0.68 + swell * 0.26
      let weight = 0.78 + 0.22 * sin(turn * 3 + ph[3])
      let across = Double(x) / Double(cols)
      let c = mix(a, b, min(1, across / 0.7))
      let strength = 0.55 + 0.45 * min(1, across / 0.7)
      for y in 0..<rows {
        let down = Double(y) / Double(rows)
        let ripple = sin(turn * 7 + down * 5 + ph[1]) * 0.06
        let fall = max(0, 1 - down / reach)
        let density = max(0, pow(fall, 1.5) * 0.5 * weight + ripple * fall)
        let gate = bayer(x, y)
        guard density > gate else { continue }
        let alpha = (density > gate + 0.28 ? 1 : 0.66) * strength
        let i = (y * cols + x) * 4
        px[i] = UInt8(c.0 * alpha); px[i + 1] = UInt8(c.1 * alpha); px[i + 2] = UInt8(c.2 * alpha); px[i + 3] = UInt8(alpha * 255)
      }
    }
    return image(cols, rows, px)
  }
}

struct Avatar: View {
  let s: Shown
  let size: CGFloat
  var glow = false

  var body: some View {
    Group {
      if let img = avatarImage(s) {
        Image(uiImage: img).resizable().interpolation(.none)
      } else {
        Circle().fill(RadialGradient(colors: [.white.opacity(0.9), Color(rgb: s.from), Color(rgb: s.to).opacity(0.5)], center: UnitPoint(x: 0.32, y: 0.3), startRadius: 0, endRadius: size * 0.8))
      }
    }
    .frame(width: size, height: size)
    .shadow(color: glow ? Color(rgb: s.wash, 0.55) : .clear, radius: 7, y: 2)
    .accessibilityHidden(true)
  }
}

struct Backdrop: View {
  let s: Shown
  var body: some View {
    ZStack {
      Theme.canvas
      LinearGradient(colors: [Color(rgb: s.wash, 0.3), Color(rgb: s.wash2, 0.18)], startPoint: .topLeading, endPoint: UnitPoint(x: 1, y: 0.4))
        .overlay(alignment: .topTrailing) {
          if let img = ditherImage(s) {
            Image(uiImage: img).resizable().interpolation(.none).frame(width: 400, height: 80).opacity(0.26)
          }
        }
      LinearGradient(stops: [.init(color: .clear, location: 0.15), .init(color: Theme.canvas.opacity(0.92), location: 1)], startPoint: .top, endPoint: .bottom)
    }
    .clipped()
  }
}
