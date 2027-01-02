// Background refresh and continued processing for modules/captain-alerts.
// Info.plist keys and a hook in AppDelegate only: no entitlements.
const { withAppDelegate, withInfoPlist } = require("expo/config-plugins");

// Must match Runtime.swift.
const identifiers = (bundleId) => [`${bundleId}.refresh`, `${bundleId}.watch.*`];
const MODES = ["fetch", "processing"];
const union = (a, b) => [...new Set([...(Array.isArray(a) ? a : []), ...b])];

const MARK = "// captain-alerts";
const ANCHOR = /^([ \t]*)reactNativeFactory = factory\n/m;

// React Native normally starts with the scene. A background launch has none,
// so the module asks for the host alone. A later scene reuses it.
const hook = (i) =>
  [
    "",
    `${MARK}: start JavaScript without a view for background refresh.`,
    `NotificationCenter.default.addObserver(forName: Notification.Name("TwanAgentStartReactHost"), object: nil, queue: .main) { _ in`,
    "  factory.rootViewFactory.initializeReactHost(",
    "    launchOptions: nil,",
    "    bundleConfiguration: factory.bundleConfiguration,",
    "    devMenuConfiguration: factory.devMenuConfiguration ?? RCTDevMenuConfiguration.default()",
    "  )",
    "}",
  ]
    .map((l) => (l ? i + l : l))
    .join("\n") + "\n";

function patchDelegate(src) {
  if (src.includes(MARK)) return src;
  const m = ANCHOR.exec(src);
  if (!m) throw new Error("with-captain-alerts: couldn't find `reactNativeFactory = factory` in AppDelegate.swift");
  const at = m.index + m[0].length;
  return src.slice(0, at) + hook(m[1]) + src.slice(at);
}

function patchPlist(plist, bundleId) {
  if (!bundleId) throw new Error("with-captain-alerts: ios.bundleIdentifier is missing");
  return {
    ...plist,
    BGTaskSchedulerPermittedIdentifiers: union(plist.BGTaskSchedulerPermittedIdentifiers, identifiers(bundleId)),
    UIBackgroundModes: union(plist.UIBackgroundModes, MODES),
  };
}

module.exports = (config) => {
  config = withInfoPlist(config, (c) => {
    c.modResults = patchPlist(c.modResults, c.ios?.bundleIdentifier);
    return c;
  });
  return withAppDelegate(config, (c) => {
    if (c.modResults.language !== "swift") throw new Error("with-captain-alerts: expected a Swift AppDelegate");
    c.modResults.contents = patchDelegate(c.modResults.contents);
    return c;
  });
};
module.exports.patchDelegate = patchDelegate;
module.exports.patchPlist = patchPlist;
