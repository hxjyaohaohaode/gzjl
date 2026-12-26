// 布局坐标为图像中心。每项分别指定落点、尺寸、旋转、景深、延迟、弧高和回弹。
let data, list, O, order;
const layout = [
  {
    clock: [216, 268, 193, -14, 5, 0, -84, 0.047],
    key: [337, 324, 73, 11, 9, 120, 80, 0.13],
  },
];
const tone = [
  [
    "#fff",
    "#ffd392",
    "radial-gradient(ellipse 90% 48% at 95% 21%,#437fff 0%,transparent 73%),linear-gradient(170deg,#112cd7 0%,#0f45ee 34%,#6cbaff 46%,#fbe0ad 58%,#fff4df 68%,#fffdf5 83%)",
  ],
  [
    "#fffbef",
    "#ffdc70",
    "radial-gradient(ellipse 48% 48% at 76% 81%,#ff9666a8,transparent 100%),radial-gradient(ellipse 75% 53% at 43% 64%,#1662ff,#1836db80 64%,transparent),linear-gradient(164deg,#080f28 5%,#0a1a51 42%,#2933af 75%,#101e57)",
  ],
  [
    "#1d2743",
    "#ff5423",
    "radial-gradient(ellipse 60% 70% at 110% 20%,#ff8f47aa,transparent),radial-gradient(ellipse 65% 46% at 80% 95%,#ffd88b 0%,transparent 91%),linear-gradient(135deg,#fffef4,#fff0d5 60%,#ffc59a)",
  ],
  [
    "#fcf8ed",
    "#ffdf7a",
    "radial-gradient(ellipse 57% 65% at 73% 51%,#182fc4,transparent),radial-gradient(ellipse 50% 41% at 0% 95%,#007ec599,transparent 90%),linear-gradient(135deg,#0d1843 0%,#080e2c 65%,#24227a)",
  ],
  [
    "#341d22",
    "#b43315",
    "radial-gradient(ellipse 60% 65% at 88% 0%,#c8dcf9 0%,transparent 99%),radial-gradient(ellipse 48% 64% at 3% 64%,#ffe982,transparent 95%),linear-gradient(156deg,#f3eddb,#ffedc8 45%,#ffb961 84%,#ff9660)",
  ],
  [
    "#fffaf0",
    "#ffdf83",
    "radial-gradient(ellipse 76% 72% at 76% 78%,#4b9fff 0%,#214dff 42%,transparent 82%),linear-gradient(143deg,#101b69,#0625c0 57%,#6865ff)",
  ],
  [
    "#132447",
    "#1c51ec",
    "radial-gradient(ellipse 44% 80% at 83% 20%,#fff8bd 0%,transparent),linear-gradient(160deg,#fffbf2,#ffeddd 42%,#ffd5b4 80%,#ffbb8a)",
  ],
  [
    "#fcf5e7",
    "#ffb751",
    "radial-gradient(ellipse 70% 68% at 100% 60%,#632ea7aa,transparent),radial-gradient(ellipse 70% 56% at 36% 106%,#2749ff,transparent 100%),linear-gradient(142deg,#101030,#182163 65%,#111952)",
  ],
  [
    "#10334b",
    "#194ae1",
    "radial-gradient(ellipse 65% 58% at 83% 19%,#ffe692,transparent),radial-gradient(ellipse 80% 60% at 24% 100%,#7bdacc80,transparent),linear-gradient(145deg,#e7fbec,#abeddf)",
  ],
  [
    "#fffcee",
    "#ffe086",
    "radial-gradient(ellipse 64% 61% at 89% 33%,#fb775dbb,transparent 85%),radial-gradient(ellipse 70% 53% at 51% 72%,#344afd88,transparent),linear-gradient(141deg,#191244,#291383 55%,#101c63)",
  ],
  [
    "#111e49",
    "#1246ee",
    "radial-gradient(ellipse 45% 66% at 90% 21%,#7ec7ff 0%,transparent 92%),radial-gradient(ellipse 62% 62% at 96% 100%,#faaf44 0%,transparent 85%),linear-gradient(150deg,#caefff 0%,#f9f6df 45%,#fff6cf 77%,#ffd176)",
  ],
];
tone.splice(9, 0, ["#172749", "#154aec", "linear-gradient(143.13deg,#fffcf2,#fff0cd 58%,#ffc586)"]);
const daylight =
  "radial-gradient(ellipse 72% 70% at 72% 46%,#4187ff,transparent 89%),linear-gradient(147deg,#101b55,#164fd4 80%,#292580)";
const $ = (q) => document.querySelector(q),
  all = (q, r = document) => Array.from(r.querySelectorAll(q)),
  el = (id) => document.getElementById(id);
const stage = el("stage"),
  view = el("report"),
  art = el("art"),
  tracks = el("tracks"),
  baseSky = el("toneA"),
  grain = el("grain"),
  quiet = matchMedia("(prefers-reduced-motion:reduce)");
const pad = (n) => String(n).padStart(2, "0"),
  clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x)),
  mix = (a, b, f) => a + (b - a) * f,
  smooth = (a, b, x) => {
    const u = clamp((x - a) / (b - a));
    return u * u * (3 - 2 * u);
  };
let active = 0,
  wide = false,
  fit = 1,
  subFX = [],
  closed = false,
  grainCode = 0,
  reduced = quiet.matches;
const pictures = Object.fromEntries(
  [
    "clock",
    "plane",
    "key",
    "coffee",
    "lamp",
    "date",
    "orange",
    "folder",
    "check",
    "lily",
    "stamp",
    "links",
    "sprout",
    "pen",
    "letter",
  ].map((k) => [k, "media/" + k + ".webp"]),
);
const refs = {},
  imgReady = new Map();
function loadPicture(id) {
  if (!imgReady.has(id)) {
    const img = refs[id].querySelector("img");
    img.src = pictures[id];
    imgReady.set(
      id,
      img.decode().catch(() => {
        imgReady.delete(id);
      }),
    );
  }
  return imgReady.get(id);
}
function paintGrain() {
  let w = Math.min(innerWidth, 512),
    h = Math.min(innerHeight, 512);
  if (w * h === grainCode) return;
  grainCode = w * h;
  grain.width = w;
  grain.height = h;
  let g = grain.getContext("2d"),
    buf = g.createImageData(w, h),
    d = buf.data,
    s = 74;
  for (let j = 0; j < d.length; j += 4) {
    s = (s * 16807) % 2147483647;
    let k = (s % 176) + 40;
    d[j] = d[j + 1] = d[j + 2] = k;
    d[j + 3] = 184;
  }
  g.putImageData(buf, 0, 0);
}
function size(n) {
  let w = view.clientWidth,
    h = view.clientHeight;
  wide = !!n && w / h >= 1.19;
  view.classList.toggle("wide", wide);
  const room = h - (h < 491 && wide ? 78 : w < 762 ? 104 : 125);
  fit = n === 0 ? w / 436 : wide ? Math.min((w - 44) / 1120, room / 600) : Math.min(w / 406, room / 680);
  view.style.setProperty("--fit", fit);
  stage.style.marginTop = "0px";
  if (!n) paintGrain();
}
function attach() {
  Object.entries(pictures).forEach(([id, url]) => {
    const layer = document.createElement("div");
    layer.className = "prop";
    layer.dataset.id = id;
    layer.setAttribute("aria-hidden", "true");
    layer.hidden = true;
    layer.innerHTML = '<div class="sway"><img alt="" draggable="false"></div>';
    const img = layer.querySelector("img");
    img.decoding = "async";
    layer.style.setProperty("--cut", "url(" + url + ")");

    art.appendChild(layer);
    refs[id] = layer;
    refs[id].inner = layer.firstChild;
  });
  for (const id of [...Object.keys(layout[0]), "plane"]) loadPicture(id);
}
// Keep the previous composite intact through a reversal. Each sky removes
// only the back layers it really covered when it reached full opacity.
function atmosphere(n, instant) {
  let [ink, accent, sky] = tone[n];
  if (n === 3 && data.focus >= 7 && data.focus <= 17) sky = daylight;
  view.style.setProperty("--ink", ink);
  view.style.setProperty("--accent", accent);
  if (!n) view.style.setProperty("--halo", "#fff1b34d");
  baseSky.style.zIndex = "-5";
  const previous = all(".tone:not(#toneA)", view);
  if (instant) {
    previous.forEach((n) => n.remove());
    baseSky.style.background = sky;
    return;
  }
  const next = document.createElement("div");
  next.className = "tone";
  next.style.zIndex = "-4";
  next.style.background = sky;
  (previous.at(-1) || baseSky).after(next);
  const cross = next.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration: 475,
    easing: "cubic-bezier(.35,.03,.28,1)",
  });
  cross.onfinish = () => {
    if (!next.isConnected) return;
    baseSky.style.background = sky;
    previous.forEach((n) => n.remove());
    next.remove();
  };
}
function anim(node, frames, duration, delay = 0, easing = "cubic-bezier(.2,.81,.2,1)") {
  if (reduced) return;
  const a = node.animate(frames, {
    delay,
    duration,
    easing,
    fill: "backwards",
  });
  subFX.push(a);
  return a;
}
