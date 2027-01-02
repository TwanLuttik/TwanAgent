import ActivityKit
import SwiftUI
import WidgetKit

@main
struct CaptainLiveBundle: WidgetBundle {
  var body: some Widget { CaptainLive() }
}

/// What a view needs to know beyond the state.
struct Look {
  let s: Shown
  let stale: Bool
  init(_ c: ActivityViewContext<CaptainActivity>) {
    s = c.state
    stale = c.isStale && c.state.ended == 0
  }
  var tone: Color { stale ? Theme.faint : s.tone }
  var label: String { stale ? "Paused" : s.label }
  var status: String { stale ? "Open TwanAgent for the latest" : s.status }
}

struct CaptainLive: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: CaptainActivity.self) { context in
      let look = Look(context)
      LockScreen(look: look)
        .activityBackgroundTint(Theme.canvas)
        .activitySystemActionForegroundColor(Theme.ink)
        .widgetURL(look.s.url)
    } dynamicIsland: { context in
      let look = Look(context)
      return DynamicIsland {
        // One block below the camera keeps the header aligned like the Lock Screen's.
        DynamicIslandExpandedRegion(.bottom) {
          VStack(alignment: .leading, spacing: 11) {
            // A glow would be clipped by the region's edge.
            Header(look: look, size: 40, glow: false)
            HStack(spacing: 10) {
              Tag(look: look).fixedSize()
              Meter(look: look, bare: true)
            }
          }
          .padding(.horizontal, 8)
          .padding(.bottom, 8)
        }
      } compactLeading: {
        Avatar(s: look.s, size: 22).saturation(look.stale ? 0.3 : 1).padding(.leading, 1)
      } compactTrailing: {
        Glance(look: look).padding(.trailing, 1)
      } minimal: {
        Minimal(look: look)
      }
      .widgetURL(look.s.url)
      .keylineTint(look.tone)
    }
  }
}

struct LockScreen: View {
  let look: Look
  var body: some View {
    VStack(alignment: .leading, spacing: 11) {
      Header(look: look, size: 42)
      HStack(spacing: 10) {
        Tag(look: look).fixedSize()
        Meter(look: look, bare: true)
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 15)
    .background(Backdrop(s: look.s).opacity(look.stale ? 0.5 : 1))
    .background(Theme.canvas)
  }
}

struct Header: View {
  let look: Look
  let size: CGFloat
  var glow = true
  var body: some View {
    HStack(spacing: 12) {
      Avatar(s: look.s, size: size, glow: glow && !look.stale).saturation(look.stale ? 0.3 : 1)
      VStack(alignment: .leading, spacing: 2) {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Name(s: look.s).layoutPriority(1)
          if !look.s.project.isEmpty {
            Text(look.s.project).font(.system(size: 13)).foregroundStyle(Theme.ink.opacity(0.55)).lineLimit(1)
          }
        }
        Status(look: look)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      VStack(alignment: .trailing, spacing: 3) {
        Clock(look: look, size: 17)
        Crowd(s: look.s)
      }
    }
  }
}

struct Name: View {
  let s: Shown
  var body: some View {
    Text(s.name)
      .font(.system(size: 16, weight: .semibold))
      .foregroundStyle(Theme.ink)
      .lineLimit(1)
      .contentTransition(.opacity)
  }
}

struct Status: View {
  let look: Look
  var body: some View {
    Text(look.status)
      .font(.system(size: 14))
      .foregroundStyle(look.stale ? Theme.faint : Theme.soft)
      .lineLimit(look.s.over || look.s.phase == "asking" ? 2 : 1)
      .frame(maxWidth: .infinity, alignment: .leading)
      .id(look.status)
      .transition(.push(from: .bottom))
  }
}

struct Tag: View {
  let look: Look
  var body: some View {
    HStack(spacing: 5) {
      if let symbol = look.s.symbol, !look.stale {
        Image(systemName: symbol).font(.system(size: 10, weight: .bold))
      } else {
        Circle().frame(width: 6, height: 6)
      }
      Text(look.label).font(.system(size: 12.5, weight: .semibold)).lineLimit(1).contentTransition(.opacity)
    }
    .foregroundStyle(look.tone)
  }
}

/// System timer text, so it keeps counting while the app is suspended.
struct Clock: View {
  let look: Look
  let size: CGFloat
  var body: some View {
    Group {
      if look.s.over {
        Text(look.s.took).foregroundStyle(Theme.dim)
      } else if look.stale {
        Text(Date(timeIntervalSince1970: look.s.updated), style: .time).foregroundStyle(Theme.faint)
      } else {
        Text(timerInterval: look.s.span, countsDown: false)
          .foregroundStyle(look.s.phase == "asking" ? Theme.dim : Theme.ink)
          .multilineTextAlignment(.trailing)
          .frame(width: size * look.s.clockWidth, alignment: .trailing)
      }
    }
    .font(.system(size: size, weight: .semibold, design: .rounded))
    .monospacedDigit()
    .lineLimit(1)
    .minimumScaleFactor(0.7)
  }
}

struct Crowd: View {
  let s: Shown
  var body: some View {
    if let text = s.crowd {
      HStack(spacing: 4) {
        if s.count > 1 && !s.others.isEmpty {
          HStack(spacing: -3) {
            ForEach(Array(s.others.prefix(3).enumerated()), id: \.offset) { _, c in
              Circle().fill(Color(rgb: c)).frame(width: 8, height: 8).overlay(Circle().stroke(Theme.canvas, lineWidth: 1.5))
            }
          }
        }
        Text(text).font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.dim).lineLimit(1).contentTransition(.numericText())
      }
      .fixedSize()
    }
  }
}

/// Steps when a plan is known. Otherwise a fading row of dots, which claims no amount.
struct Meter: View {
  let look: Look
  var bare = false

  var body: some View {
    let s = look.s
    if s.known {
      HStack(spacing: 10) {
        Bar(s: s, tone: look.tone, faded: look.stale)
        Text("\(s.done)/\(s.total)")
          .font(.system(size: 12, weight: .semibold, design: .rounded))
          .monospacedDigit()
          .foregroundStyle(Theme.dim)
          .contentTransition(.numericText())
          .fixedSize()
      }
    } else if s.phase == "working" {
      Dots(s: s, faded: look.stale)
    } else if bare {
      Capsule().fill(look.tone.opacity(s.over ? 0.7 : 0.35)).frame(height: 4)
    }
  }
}

struct Bar: View {
  let s: Shown
  let tone: Color
  let faded: Bool

  var fill: LinearGradient {
    let colors = faded ? [Theme.faint, Theme.faint] : s.phase == "working" ? [Color(rgb: s.wash), Color(rgb: s.mark)] : [tone, tone]
    return LinearGradient(colors: colors, startPoint: .leading, endPoint: .trailing)
  }

  var body: some View {
    if s.total <= 12 {
      HStack(spacing: 4) {
        ForEach(0..<s.total, id: \.self) { i in
          Capsule()
            .fill(Theme.rail)
            .overlay {
              if i < s.done { Capsule().fill(fill) } else if i == s.done && !s.over { Capsule().fill(tone.opacity(0.35)) }
            }
        }
      }
      .frame(height: 5)
    } else {
      GeometryReader { g in
        Capsule().fill(Theme.rail)
          .overlay(alignment: .leading) { Capsule().fill(fill).frame(width: max(5, g.size.width * s.fraction)) }
      }
      .frame(height: 5)
    }
  }
}

struct Dots: View {
  let s: Shown
  let faded: Bool
  var body: some View {
    HStack(spacing: 0) {
      ForEach(0..<24, id: \.self) { i in
        let t = Double(i) / 23
        Circle()
          .fill(faded ? Theme.faint : (i % 2 == 0 ? Color(rgb: s.mark) : Color(rgb: s.wash2)))
          .frame(width: 4, height: 4)
          .opacity(0.12 + 0.75 * pow(1 - t, 1.6))
          .frame(maxWidth: .infinity)
      }
    }
    .frame(height: 5)
    .accessibilityLabel("In progress")
  }
}

struct Ring: View {
  let look: Look
  var width: CGFloat = 3
  var body: some View {
    ZStack {
      Circle().stroke(Theme.ink.opacity(0.18), lineWidth: width)
      Circle()
        .trim(from: 0, to: max(0.06, look.s.fraction))
        .stroke(look.tone, style: StrokeStyle(lineWidth: width, lineCap: .round))
        .rotationEffect(.degrees(-90))
    }
    .padding(width / 2)
  }
}

struct Glyph: View {
  let look: Look
  var size: CGFloat = 20
  var body: some View {
    Image(systemName: look.stale ? "pause.fill" : (look.s.symbol ?? "ellipsis"))
      .font(.system(size: size * 0.5, weight: .bold))
      .foregroundStyle(look.tone)
      .frame(width: size, height: size)
      .background(Circle().fill(look.tone.opacity(0.22)))
  }
}

/// The trailing side of the compact island.
struct Glance: View {
  let look: Look
  var body: some View {
    let s = look.s
    if look.stale || s.symbol != nil {
      Glyph(look: look)
    } else if s.known {
      Ring(look: look, width: 3.5).frame(width: 20, height: 20)
    } else {
      Text(timerInterval: s.span, countsDown: false)
        .font(.system(size: 13, weight: .semibold, design: .rounded))
        .monospacedDigit()
        .foregroundStyle(s.accent)
        .multilineTextAlignment(.trailing)
        .lineLimit(1)
        .minimumScaleFactor(0.7)
        .frame(width: 13 * s.clockWidth, alignment: .trailing)
    }
  }
}

struct Minimal: View {
  let look: Look
  var body: some View {
    if look.stale || look.s.symbol != nil {
      Glyph(look: look, size: 22)
    } else if look.s.known {
      ZStack {
        Ring(look: look, width: 2.5)
        Avatar(s: look.s, size: 14)
      }
      .frame(width: 23, height: 23)
    } else {
      Avatar(s: look.s, size: 22)
    }
  }
}
