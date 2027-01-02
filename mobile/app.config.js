// Expo app config. No EAS, no over-the-air updates, and no capability that
// needs an explicit App ID, so a wildcard development profile can sign it.
const bundleId = process.env.MOBILE_BUNDLE_ID || "app.twanagent.mobile";
const camera = "TwanAgent uses the camera to scan the pairing code shown on your computer.";
const insecure = { NSExceptionAllowsInsecureHTTPLoads: true };

module.exports = {
  expo: {
    name: "TwanAgent",
    slug: "twanagent-mobile",
    scheme: "twanagent",
    version: "0.1.0",
    orientation: "portrait",
    icon: "./assets/icon.png",
    userInterfaceStyle: "dark",
    backgroundColor: "#0a0a0a",
    updates: { enabled: false },
    ios: {
      bundleIdentifier: bundleId,
      supportsTablet: false,
      infoPlist: {
        NSCameraUsageDescription: camera,
        NSLocalNetworkUsageDescription: "TwanAgent connects to your computer and servers on your local network.",
        // Plain ws:// to Tailscale and the LAN. Every frame is encrypted by the app itself.
        // NSAllowsArbitraryLoads stays off; these scoped exceptions cover the hosts we talk to.
        NSAppTransportSecurity: {
          NSAllowsArbitraryLoads: false,
          NSAllowsLocalNetworking: true,
          NSExceptionDomains: {
            "ts.net": { ...insecure, NSIncludesSubdomains: true },
            local: { ...insecure, NSIncludesSubdomains: true },
            localhost: insecure,
            "100.64.0.0/10": insecure,
            "fd7a:115c:a1e0::/48": insecure,
            "10.0.0.0/8": insecure,
            "172.16.0.0/12": insecure,
            "192.168.0.0/16": insecure,
          },
        },
      },
    },
    android: {
      package: bundleId,
      softwareKeyboardLayoutMode: "resize",
      allowBackup: false,
      adaptiveIcon: { backgroundColor: "#192032", foregroundImage: "./assets/android-icon-foreground.png" },
      blockedPermissions: [
        "android.permission.RECORD_AUDIO",
        "android.permission.SYSTEM_ALERT_WINDOW",
        "android.permission.READ_EXTERNAL_STORAGE",
        "android.permission.WRITE_EXTERNAL_STORAGE",
      ],
      predictiveBackGestureEnabled: false,
    },
    plugins: [
      ["expo-camera", { cameraPermission: camera, microphonePermission: false, recordAudioAndroid: false }],
      ["expo-secure-store", { faceIDPermission: false }],
      ["expo-build-properties", { android: { usesCleartextTraffic: true } }],
      ["expo-splash-screen", { image: "./assets/splash-icon.png", imageWidth: 120, backgroundColor: "#0a0a0a" }],
    ],
  },
};
