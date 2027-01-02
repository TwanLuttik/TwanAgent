// Expo app config. No EAS, no over-the-air updates, and no capability that
// needs an explicit App ID, so a wildcard development profile can sign it.
// MOBILE_VARIANT=dev (set by `npm run dev:ios`) makes a second app that installs
// beside the release one. The scripts always set it, so it can't leak between builds.
const dev = process.env.MOBILE_VARIANT === "dev";
const baseId = process.env.MOBILE_BUNDLE_ID || "app.twanagent.mobile";
const bundleId = dev ? `${baseId}.dev` : baseId;
const name = dev ? "TwanAgent Dev" : "TwanAgent";
const camera = "TwanAgent uses the camera to scan the pairing code shown on your computer.";
const microphone = "TwanAgent uses the microphone when you dictate a message to a captain.";
const speech = "TwanAgent turns what you say into text for your message. It doesn't keep the audio.";
const insecure = { NSExceptionAllowsInsecureHTTPLoads: true };

module.exports = {
  expo: {
    name: "TwanAgent",
    slug: "twanagent-mobile",
    scheme: dev ? "twanagent-dev" : "twanagent",
    version: "0.1.0",
    orientation: "portrait",
    icon: dev ? "./assets/icon-dev.png" : "./assets/icon.png",
    userInterfaceStyle: "dark",
    backgroundColor: "#0a0a0a",
    updates: { enabled: false },
    ios: {
      bundleIdentifier: bundleId,
      supportsTablet: false,
      infoPlist: {
        // The Xcode project keeps its name, so build output paths stay the same.
        CFBundleDisplayName: name,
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
      adaptiveIcon: { backgroundColor: dev ? "#d66e14" : "#192032", foregroundImage: "./assets/android-icon-foreground.png" },
      blockedPermissions: [
        "android.permission.SYSTEM_ALERT_WINDOW",
        "android.permission.READ_EXTERNAL_STORAGE",
        "android.permission.WRITE_EXTERNAL_STORAGE",
      ],
      predictiveBackGestureEnabled: false,
    },
    plugins: [
      // The camera never records, but `false` here would strip the microphone string dictation needs.
      ["expo-camera", { cameraPermission: camera, microphonePermission: microphone, recordAudioAndroid: false }],
      ["expo-speech-recognition", { microphonePermission: microphone, speechRecognitionPermission: speech }],
      ...(dev ? [["./plugins/with-android-name.js", name]] : []),
      ["expo-secure-store", { faceIDPermission: false }],
      "./plugins/with-captain-alerts.js",
      "./plugins/with-captain-live.js",
      ["expo-build-properties", { android: { usesCleartextTraffic: true } }],
      ["expo-splash-screen", { image: "./assets/splash-icon.png", imageWidth: 120, backgroundColor: "#0a0a0a" }],
    ],
  },
};
