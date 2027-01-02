// Adds the widget extension that draws the Live Activity. Sources live in
// plugins/captain-live. No App Group and no entitlements: all state travels
// through ActivityKit (modules/captain-alerts/ios/CaptainActivity.swift).
const fs = require("fs");
const path = require("path");
const { withDangerousMod, withInfoPlist, withXcodeProject } = require("expo/config-plugins");

// The name and suffix must match LiveActivities.swift and scripts/common.sh.
const TARGET = "CaptainLive";
const extensionId = (bundleId) => `${bundleId}.live`;

const SOURCES = path.join(__dirname, "captain-live");
const SHARED = path.join(__dirname, "..", "modules", "captain-alerts", "ios", "CaptainActivity.swift");

const sources = () => [...fs.readdirSync(SOURCES).filter((f) => f.endsWith(".swift")).sort().map((f) => path.join(SOURCES, f)), SHARED];

const xml = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function infoPlist({ name, version, build }) {
  const str = (k, v) => `  <key>${k}</key>\n  <string>${xml(v)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${[
  str("CFBundleDevelopmentRegion", "$(DEVELOPMENT_LANGUAGE)"),
  str("CFBundleDisplayName", name),
  str("CFBundleExecutable", "$(EXECUTABLE_NAME)"),
  str("CFBundleIdentifier", "$(PRODUCT_BUNDLE_IDENTIFIER)"),
  str("CFBundleInfoDictionaryVersion", "6.0"),
  str("CFBundleName", "$(PRODUCT_NAME)"),
  str("CFBundlePackageType", "$(PRODUCT_BUNDLE_PACKAGE_TYPE)"),
  str("CFBundleShortVersionString", version),
  str("CFBundleVersion", build),
].join("\n")}
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionPointIdentifier</key>
    <string>com.apple.widgetkit-extension</string>
  </dict>
</dict>
</plist>
`;
}

const bare = (v) => String(v ?? "").replace(/^"|"$/g, "");
const quote = (v) => `"${v}"`;

/** Adds the extension target to a parsed Xcode project. Safe to run twice. */
function addTarget(project, { bundleId, files }) {
  const objects = project.hash.project.objects;
  const rootId = project.hash.project.rootObject;
  const root = objects.PBXProject[rootId];
  const entries = (isa) => Object.entries(objects[isa] ?? {}).filter(([k]) => !k.endsWith("_comment"));
  const configs = (listId) => objects.XCConfigurationList[listId].buildConfigurations.map((c) => objects.XCBuildConfiguration[c.value]);

  const existing = entries("PBXNativeTarget").find(([, t]) => bare(t.name) === TARGET);
  if (existing) {
    for (const c of configs(existing[1].buildConfigurationList)) c.buildSettings.PRODUCT_BUNDLE_IDENTIFIER = quote(bundleId);
    return;
  }
  const app = entries("PBXNativeTarget").find(([, t]) => bare(t.productType) === "com.apple.product-type.application");
  if (!app) throw new Error("with-captain-live: no app target in the Xcode project");
  const [appId, appTarget] = app;

  const add = (isa, comment, body) => {
    const id = project.generateUuid();
    objects[isa] ??= {};
    objects[isa][id] = { isa, ...body };
    objects[isa][`${id}_comment`] = comment;
    return { value: id, comment };
  };
  const phase = (isa, comment, files = [], more = {}) => add(isa, comment, { buildActionMask: 2147483647, ...more, files, runOnlyForDeploymentPostprocessing: 0 });

  const product = add("PBXFileReference", `${TARGET}.appex`, { explicitFileType: quote("wrapper.app-extension"), includeInIndex: 0, path: `${TARGET}.appex`, sourceTree: "BUILT_PRODUCTS_DIR" });
  objects.PBXGroup[root.productRefGroup].children.push(product);

  const refs = files.map((f) => add("PBXFileReference", f, { lastKnownFileType: "sourcecode.swift", path: f, sourceTree: quote("<group>") }));
  const plist = add("PBXFileReference", "Info.plist", { lastKnownFileType: "text.plist.xml", path: "Info.plist", sourceTree: quote("<group>") });
  objects.PBXGroup[root.mainGroup].children.push(add("PBXGroup", TARGET, { children: [...refs, plist], path: TARGET, sourceTree: quote("<group>") }));

  const built = refs.map((r) => add("PBXBuildFile", `${r.comment} in Sources`, { fileRef: r.value, fileRef_comment: r.comment }));
  const phases = [phase("PBXSourcesBuildPhase", "Sources", built), phase("PBXFrameworksBuildPhase", "Frameworks"), phase("PBXResourcesBuildPhase", "Resources")];

  const list = configs(appTarget.buildConfigurationList).map((c) => {
    const from = c.buildSettings;
    return add("XCBuildConfiguration", bare(c.name), {
      buildSettings: {
        APPLICATION_EXTENSION_API_ONLY: "YES",
        CLANG_ENABLE_MODULES: "YES",
        GENERATE_INFOPLIST_FILE: "NO",
        INFOPLIST_FILE: `${TARGET}/Info.plist`,
        IPHONEOS_DEPLOYMENT_TARGET: from.IPHONEOS_DEPLOYMENT_TARGET ?? "16.4",
        LD_RUNPATH_SEARCH_PATHS: [quote("$(inherited)"), quote("@executable_path/Frameworks"), quote("@executable_path/../../Frameworks")],
        PRODUCT_BUNDLE_IDENTIFIER: quote(bundleId),
        PRODUCT_NAME: quote("$(TARGET_NAME)"),
        SKIP_INSTALL: "YES",
        SWIFT_EMIT_LOC_STRINGS: "NO",
        SWIFT_VERSION: "5.0",
        TARGETED_DEVICE_FAMILY: from.TARGETED_DEVICE_FAMILY ?? "1",
        ...(bare(c.name) === "Debug" ? { SWIFT_OPTIMIZATION_LEVEL: quote("-Onone") } : { SWIFT_COMPILATION_MODE: "wholemodule" }),
      },
      name: c.name,
    });
  });
  const configList = add("XCConfigurationList", `Build configuration list for PBXNativeTarget "${TARGET}"`, { buildConfigurations: list, defaultConfigurationIsVisible: 0, defaultConfigurationName: "Release" });

  const target = add("PBXNativeTarget", TARGET, {
    buildConfigurationList: configList.value,
    buildConfigurationList_comment: configList.comment,
    buildPhases: phases,
    buildRules: [],
    dependencies: [],
    name: TARGET,
    productName: TARGET,
    productReference: product.value,
    productReference_comment: product.comment,
    productType: quote("com.apple.product-type.app-extension"),
  });
  root.targets.push(target);

  const proxy = add("PBXContainerItemProxy", "PBXContainerItemProxy", { containerPortal: rootId, containerPortal_comment: "Project object", proxyType: 1, remoteGlobalIDString: target.value, remoteInfo: TARGET });
  appTarget.dependencies.push(add("PBXTargetDependency", "PBXTargetDependency", { target: target.value, target_comment: TARGET, targetProxy: proxy.value, targetProxy_comment: "PBXContainerItemProxy" }));

  const embedded = add("PBXBuildFile", `${TARGET}.appex in Embed Foundation Extensions`, { fileRef: product.value, fileRef_comment: product.comment, settings: { ATTRIBUTES: ["RemoveHeadersOnCopy"] } });
  const embed = phase("PBXCopyFilesBuildPhase", "Embed Foundation Extensions", [embedded], { dstPath: '""', dstSubfolderSpec: 13, name: quote("Embed Foundation Extensions") });
  // Before the bundling scripts, or Xcode reports a dependency cycle.
  const at = appTarget.buildPhases.findIndex((p) => objects.PBXResourcesBuildPhase?.[p.value]);
  appTarget.buildPhases.splice(at < 0 ? appTarget.buildPhases.length : at + 1, 0, embed);
}

module.exports = (config) => {
  const bundleId = config.ios?.bundleIdentifier;
  if (!bundleId) throw new Error("with-captain-live: ios.bundleIdentifier is missing");
  config = withInfoPlist(config, (c) => {
    c.modResults.NSSupportsLiveActivities = true;
    return c;
  });
  config = withDangerousMod(config, [
    "ios",
    (c) => {
      const dir = path.join(c.modRequest.platformProjectRoot, TARGET);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      for (const f of sources()) fs.copyFileSync(f, path.join(dir, path.basename(f)));
      const name = c.ios?.infoPlist?.CFBundleDisplayName || c.name;
      fs.writeFileSync(path.join(dir, "Info.plist"), infoPlist({ name, version: c.version || "1.0", build: c.ios?.buildNumber || "1" }));
      return c;
    },
  ]);
  return withXcodeProject(config, (c) => {
    addTarget(c.modResults, { bundleId: extensionId(bundleId), files: sources().map((f) => path.basename(f)) });
    return c;
  });
};
module.exports.extensionId = extensionId;
module.exports.addTarget = addTarget;
module.exports.infoPlist = infoPlist;
