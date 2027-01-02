import { mountAvatar } from "./avatar.js";
import { mountDownloads } from "./downloads.js";

const root = document.documentElement;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const clamp = (x) => Math.min(1, Math.max(0, x));
const seg = (p, a, b) => clamp((p - a) / (b - a));
const ease = (x) => 1 - (1 - x) ** 3;
const vars = (el, o) => { for (const k in o) el.style.setProperty(`--${k}`, o[k].toFixed(4)); };

mountDownloads();
root.classList.add("js");

// Same query as the inline script in index.html.
const motionQuery = matchMedia("(prefers-reduced-motion: no-preference) and (min-height: 560px)");
const wideQuery = matchMedia("(min-width: 901px)");
let motion = false;

const setAvatarLive = mountAvatar($(".core canvas"), [124, 92, 255], 42);

/* Reveals */
const reveal = (el) => { el.classList.add("in"); revealer.unobserve(el); };
const revealer = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) reveal(e.target);
}, { rootMargin: "0px 0px -8% 0px", threshold: 0.05 });
for (const group of $$("[data-stagger]")) {
  [...group.children].forEach((c, i) => { c.setAttribute("data-reveal", ""); c.style.setProperty("--i", i); });
}
for (const el of $$("[data-reveal]")) revealer.observe(el);
// Keyboard focus can land inside something that hasn't faded in yet.
document.addEventListener("focusin", (e) => {
  const el = e.target.closest?.("[data-reveal]");
  if (el) reveal(el);
});

/* Images inside pinned scenes sit off screen until their moment, so fetch them early. */
const loader = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    for (const img of $$("img[loading=lazy]", e.target)) img.loading = "eager";
    loader.unobserve(e.target);
  }
}, { rootMargin: "100% 0px" });
for (const el of $$(".flow, .rail")) loader.observe(el);

/* Word-by-word lighting */
const manifesto = $("[data-words]");
(function split(node) {
  for (const n of [...node.childNodes]) {
    if (n.nodeType !== Node.TEXT_NODE) { split(n); continue; }
    const frag = document.createDocumentFragment();
    for (const s of n.textContent.split(/(\s+)/)) {
      if (!s) continue;
      if (/^\s+$/.test(s)) { frag.append(s); continue; }
      const w = document.createElement("span");
      w.className = "w";
      w.textContent = s;
      frag.append(w);
    }
    n.replaceWith(frag);
  }
})(manifesto);
const words = $$(".w", manifesto);

/* Scenes */
function stepper(el, count, onStep) {
  const items = $$("[data-at]", el);
  let current = -1;
  return (p) => {
    const s = p < 0 ? -1 : Math.min(count - 1, Math.floor(p * count));
    if (s === current) return;
    current = s;
    for (const c of items) {
      const at = Number(c.dataset.at);
      c.classList.toggle("on", at === s);
      c.classList.toggle("past", at < s);
      if (c.tagName === "BUTTON") at === s ? c.setAttribute("aria-current", "step") : c.removeAttribute("aria-current");
    }
    onStep?.(s);
  };
}

const pinned = (r, pin) => clamp(-r.top / Math.max(1, r.height - pin));
const passing = (r, vh) => clamp((vh - r.top) / (vh + r.height));

const opening = $(".opening");
const flow = $(".flow");
const paths = $$(".graph path");
const flowStep = stepper(flow, 4);
const rail = $(".rail");
const track = $(".rail-track");
const macro = $(".macro");
const macroStep = stepper(macro, 7, (s) => macro.classList.toggle("done", s === 6));
const srv = $(".srv");
const marquee = $(".marquee");
const mobile = $(".mobile");

const scene = (el, mode, draw) => ({ el, mode, draw, pin: $(".pin", el), last: -1 });
let railTravel = 0;

const scenes = [
  scene(opening, pinned, (p) => {
    const a = ease(seg(p, 0, 0.6)), b = seg(p, 0.05, 0.35);
    vars(opening, { a, b, c: seg(p, 0.55, 0.75) });
    opening.classList.toggle("moving", b > 0);
    opening.classList.toggle("settled", a === 1);
  }),
  scene(manifesto, (r, _, vh) => clamp((vh * 0.88 - r.top) / (r.height + vh * 0.3)), (p) => {
    words.forEach((w, i) => w.style.setProperty("--k", (Math.min(4, Math.max(0, p * (words.length + 4) - i)) / 4).toFixed(2)));
  }),
  scene(flow, pinned, (p) => {
    const draw = seg(p, 0.26, 0.42);
    vars(flow, { up: ease(seg(p, 0.2, 0.32)), draw, work: seg(p, 0.4, 0.74), res: ease(seg(p, 0.74, 0.84)) });
    for (const path of paths) path.style.strokeDashoffset = (1 - draw).toFixed(4);
    flowStep(p);
  }),
  scene(rail, pinned, (p) => {
    track.style.transform = wideQuery.matches ? `translate3d(${(-railTravel * seg(p, 0.05, 0.95)).toFixed(1)}px,0,0)` : "";
  }),
  scene(macro, pinned, macroStep),
  scene(srv, (r, _, vh) => clamp((vh - r.top) / (vh * 0.75)), (p) => {
    vars(srv, { p });
    srv.classList.toggle("settled", p === 1);
  }),
  scene(marquee, (r, _, vh) => passing(r, vh), (p) => vars(marquee, { p })),
  scene(mobile, (r, _, vh) => passing(r, vh), (p) => vars(mobile, { p })),
];

function tick() {
  queued = false;
  root.classList.toggle("scrolled", scrollY > 20);
  if (!motion) return;
  const vh = innerHeight;
  // Read every position before writing any style.
  const next = scenes.map((s) => s.mode(s.el.getBoundingClientRect(), s.pin ? s.pin.offsetHeight : vh, vh));
  scenes.forEach((s, i) => {
    if (s.last === next[i]) return;
    s.last = next[i];
    s.draw(next[i]);
  });
}
let queued = false;
const request = () => { if (!queued) { queued = true; requestAnimationFrame(tick); } };

function measure() {
  railTravel = Math.max(0, track.scrollWidth - root.clientWidth);
  for (const s of scenes) s.last = -1;
  syncRail();
  request();
}

/* Step buttons jump to the middle of their step. */
for (const b of $$(".ticks button")) {
  b.addEventListener("click", () => {
    const r = flow.getBoundingClientRect();
    const travel = r.height - $(".pin", flow).offsetHeight;
    scrollTo({ top: scrollY + r.top + travel * ((Number(b.dataset.at) + 0.5) / 4), behavior: "smooth" });
  });
}

/* The rail is a plain sideways scroller whenever it isn't pinned. */
const railButtons = $$("[data-rail]");
function syncRail() {
  const isPinned = motion && wideQuery.matches;
  if (isPinned) track.removeAttribute("tabindex");
  else track.setAttribute("tabindex", "0");
  const max = track.scrollWidth - track.clientWidth;
  railButtons[0].setAttribute("aria-disabled", String(track.scrollLeft < 8));
  railButtons[1].setAttribute("aria-disabled", String(track.scrollLeft > max - 8));
}
for (const b of railButtons) {
  b.addEventListener("click", () => {
    if (b.getAttribute("aria-disabled") === "true") return;
    const step = track.children[1].offsetLeft - track.children[0].offsetLeft;
    const count = Math.max(1, Math.floor((track.clientWidth - 48) / step) - 1);
    track.scrollBy({ left: step * count * Number(b.dataset.rail), behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  });
}
track.addEventListener("scroll", syncRail, { passive: true });

function setMode() {
  motion = motionQuery.matches;
  root.classList.toggle("motion", motion);
  setAvatarLive(motion);
  if (!motion) {
    for (const s of scenes) s.el.removeAttribute("style");
    for (const w of words) w.removeAttribute("style");
    for (const path of paths) path.style.strokeDashoffset = "";
    track.removeAttribute("style");
    opening.classList.remove("moving", "settled");
    flowStep(-1);
    macroStep(-1);
  } else {
    track.scrollLeft = 0;
  }
  measure();
  tick();
}

addEventListener("scroll", request, { passive: true });
addEventListener("resize", measure);
addEventListener("load", measure);
motionQuery.addEventListener("change", setMode);
setMode();
window.scenesReady = true;
