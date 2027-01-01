// Watches a page the agent is about to capture: what failed, and whether it is still busy.
(() => {
  if (location.protocol !== "http:" && location.protocol !== "https:") return;
  const now = () => performance.now();
  const stringify = JSON.stringify.bind(JSON);
  const errors = [];
  const logged = [];
  const missing = [];
  const pending = new Map();
  let nextId = 0;
  let changed = now();

  const text = (value) => {
    try {
      if (value instanceof Error || (value && typeof value === "object" && typeof value.message === "string")) {
        return `${value.name || "Error"}: ${value.message}`;
      }
      if (value && typeof value === "object") return stringify(value);
      return String(value);
    } catch {
      return "unknown error";
    }
  };
  const keep = (list, value) => {
    const line = String(value).replace(/\s+/g, " ").trim().slice(0, 300);
    if (line && list.length < 8 && !list.includes(line)) list.push(line);
  };
  const where = (url, line) => {
    if (!url) return "";
    const file = String(url).split("?")[0].split("/").pop();
    return file ? ` (${file}${line ? `:${line}` : ""})` : "";
  };

  addEventListener(
    "error",
    (event) => {
      const target = event.target;
      if (target && target !== window && target.tagName) {
        const url = target.currentSrc || target.src || target.href;
        if (url && typeof url === "string" && !url.endsWith("/favicon.ico")) keep(missing, `could not load ${url}`);
        return;
      }
      keep(errors, `${event.error ? text(event.error) : event.message || "script error"}${where(event.filename, event.lineno)}`);
    },
    true,
  );
  addEventListener("unhandledrejection", (event) => {
    keep(errors, `Unhandled rejection: ${text(event.reason)}`);
  });

  const consoleError = console.error;
  console.error = function (...args) {
    try {
      let rest = args;
      let head = "";
      if (typeof args[0] === "string" && /%[sdifoOc]/.test(args[0])) {
        let i = 1;
        head = args[0].replace(/%[sdifoOc]/g, (mark) => {
          if (i >= args.length) return mark;
          const value = args[i++];
          return mark === "%c" ? "" : text(value);
        });
        rest = args.slice(i);
      }
      keep(logged, [head, ...rest.map(text)].join(" "));
    } catch {}
    return consoleError.apply(this, args);
  };

  const begin = () => {
    const id = ++nextId;
    pending.set(id, now());
    return () => {
      if (pending.delete(id)) changed = now();
    };
  };
  const realFetch = window.fetch;
  if (typeof realFetch === "function") {
    window.fetch = function fetch(...args) {
      const done = begin();
      let answer;
      try {
        answer = realFetch.apply(window, args);
      } catch (err) {
        done();
        throw err;
      }
      answer.then((response) => {
        try {
          if (response.status >= 400 && response.url.startsWith(location.origin)) {
            keep(missing, `${response.status} from ${response.url}`);
          }
        } catch {}
        done();
      }, done);
      return answer;
    };
  }
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    const done = begin();
    this.addEventListener("loadend", done, { once: true });
    try {
      return send.apply(this, args);
    } catch (err) {
      done();
      throw err;
    }
  };

  // Style changes are left out: script-driven animation would never look settled.
  const observer = new MutationObserver(() => {
    changed = now();
  });
  observer.observe(document, { childList: true, subtree: true, characterData: true });

  const inView = (el) => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
  };

  const busy = () => {
    const at = now();
    // A request open this long is usually a long poll.
    for (const since of pending.values()) if (at - since < 4000) return "requests";
    if (at - changed < 250) return "changes";
    if (document.fonts && document.fonts.status === "loading") return "fonts";
    for (const img of document.images) {
      if (!img.complete && img.getAttribute("src") && inView(img)) return "images";
    }
    for (const video of document.querySelectorAll("video")) {
      if (video.readyState < 2 && video.networkState === 2 && inView(video)) return "video";
    }
    if (document.getAnimations) {
      for (const run of document.getAnimations()) {
        if (run.playState !== "running" || !run.effect) continue;
        const end = run.effect.getComputedTiming().endTime;
        if (Number.isFinite(end) && end - (run.currentTime || 0) < 2000) return "animation";
      }
    }
    return "";
  };

  const hasContent = () => {
    const body = document.body;
    if (!body) return false;
    if ((body.innerText || "").trim()) return true;
    for (const el of body.querySelectorAll("img, svg, canvas, video, iframe, input, button, embed, object")) {
      if (inView(el)) return true;
    }
    return false;
  };

  Object.defineProperty(window, "__twanagentShot", {
    value: () => {
      let state;
      try {
        const failed = performance.getEntriesByType("resource");
        for (const entry of failed) {
          if (entry.responseStatus >= 400 && entry.name.startsWith(location.origin) && !entry.name.endsWith("/favicon.ico")) {
            keep(missing, `${entry.responseStatus} from ${entry.name}`);
          }
        }
        state = {
          url: location.href,
          type: document.contentType || "",
          ready: document.readyState,
          hidden: document.visibilityState === "hidden",
          busy: busy(),
          content: hasContent(),
          errors,
          logged,
          missing,
        };
      } catch {
        state = { url: location.href, errors, logged, missing };
      }
      return stringify(state);
    },
  });
})();
