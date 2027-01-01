// Hands browser shortcuts pressed inside a page to the app. The app reads
// them from a navigation it then cancels, so the page gets no other channel.
(() => {
  if (window.top !== window) return;
  const mac = __MAC__;
  const send = (name) => {
    location.href = "twanagent-key://__NONCE__/" + name;
  };
  const plain = {
    l: "address", t: "new-tab", w: "close-tab", r: "reload", f: "find",
    d: "bookmark", ",": "settings", k: "palette", "=": "zoom-in", "+": "zoom-in",
    "-": "zoom-out", "0": "zoom-reset",
  };
  const shifted = { t: "reopen-tab", r: "hard-reload", b: "toggle", "=": "zoom-in", "+": "zoom-in" };
  // These belong to the app. The rest yield to a page that handles them itself.
  const owned = new Set(["address", "new-tab", "close-tab", "reopen-tab", "toggle", "settings"]);
  const nameOf = (e) => {
    if (!e.isTrusted || e.altKey) return "";
    if (mac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) return "";
    const key = (e.key || "").toLowerCase();
    if (mac && !e.shiftKey && key === "[") return "back";
    if (mac && !e.shiftKey && key === "]") return "forward";
    return (e.shiftKey ? shifted : plain)[key] || "";
  };
  const take = (e, name) => {
    e.preventDefault();
    if (!e.repeat || name.startsWith("zoom")) send(name);
  };
  window.addEventListener("keydown", (e) => {
    const name = nameOf(e);
    if (!owned.has(name)) return;
    e.stopImmediatePropagation();
    take(e, name);
  }, true);
  window.addEventListener("keydown", (e) => {
    const name = nameOf(e);
    if (name && !e.defaultPrevented) take(e, name);
  });
})();
