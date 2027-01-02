// Keeps Metro inside mobile/. The desktop app one folder up has its own
// node_modules with another React, which must never reach this bundle.
const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
const root = __dirname + path.sep;
const parentModules = path.resolve(__dirname, "..", "node_modules");
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

config.watchFolders = [];
config.resolver.nodeModulesPaths = [path.join(__dirname, "node_modules")];
const block = config.resolver.blockList;
config.resolver.blockList = [
  ...(Array.isArray(block) ? block : block ? [block] : []),
  new RegExp(`^${escape(parentModules)}[\\\\/].*`),
  new RegExp(`^${escape(path.join(__dirname, "build"))}[\\\\/].*`),
  new RegExp(`^${escape(path.join(__dirname, "src-tauri"))}[\\\\/].*`),
];

const upstream = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, name, platform) => {
  const found = (upstream ?? context.resolveRequest)(context, name, platform);
  // Virtual shim modules have no absolute path.
  if (found.type === "sourceFile" && path.isAbsolute(found.filePath) && !found.filePath.startsWith(root)) {
    throw new Error(`Refusing to bundle "${name}" from outside mobile/: ${found.filePath}`);
  }
  return found;
};

// The demo flag is inlined at transform time, so keep the two variants apart in the cache.
config.cacheVersion = `${config.cacheVersion ?? ""}-demo-${process.env.EXPO_PUBLIC_DEMO === "1" ? 1 : 0}`;

// `npm run dev:ios` reads these lines to confirm that the phone reached Metro.
if (process.env.MOBILE_METRO_LOG === "1") {
  const peer = (req) => (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  const note = (what, req) => console.log(`[metro] ${new Date().toISOString()} ${what} ${peer(req)} via ${req.headers.host}`);
  const watched = new WeakSet();
  config.server.enhanceMiddleware = (middleware) => {
    return (req, res, next) => {
      const server = req.socket.server;
      if (server && !watched.has(server)) {
        watched.add(server);
        server.prependListener("upgrade", (up) => {
          if (up.url && up.url.startsWith("/hot")) note("fast-refresh connected", up);
        });
      }
      if (req.url && /\.bundle\?/.test(req.url) && req.url.includes("runModule=true")) {
        res.on("finish", () => note(`bundle served status=${res.statusCode} to`, req));
      }
      return middleware(req, res, next);
    };
  };
}

module.exports = config;
