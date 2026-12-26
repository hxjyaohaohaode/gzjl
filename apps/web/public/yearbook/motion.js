// 布局坐标为图像中心。每项分别指定落点、尺寸、旋转、景深、延迟、弧高和回弹。
let data, list, O, order;
const layout = [
  {
    clock: [205, 268, 193, -14, 5, 0, -84, 0.047],
    key: [343, 320, 79, 11, 9, 120, 80, 0.13],
    plane: [86, 293, 109, 1, 12, 40, -130, 0.035],
  },
  {
    clock: [[211, 351, 274, -12], [841, 290, 416, 10], 6, 0, 90, 0.055],
    key: [[335, 436, 111, 17], [1016, 461, 154, 15], 15, 115, 115, 0.085],
    plane: [[83, 283, 134, -6], [633, 188, 208, 0], 13, 60, -124, 0.032],
  },
  { stamp: [[348, 387, 76, -9], [974, 90, 123, 1], 9, 240, -85, 0.042] },
  {
    coffee: [[358, 492, 81, 13], [459, 491, 142, 1], 13, 177, 118, 0.039],
    lamp: [[363, 491, 100, 10], [449, 496, 190, 4], 13, 177, 118, 0.039],
  },
  {
    lamp: [[95, 303, 164, -8], [1000, 247, 244, 5], 7, 42, -127, 0.025],
    date: [[242, 284, 194, 7], [778, 294, 327, -9], 9, 25, 85, 0.043],
    orange: [[339, 380, 101, -7], [940, 475, 180, 9], 16, 135, -56, 0.097],
  },
  {
    pen: [[335, 548, 119, -4], [990, 475, 155, -8], 18, 590, -40, 0.024],
    folder: [[228, 571, 186, -2], [810, 507, 242, -4], 16, 351, 180, 0.058],
  },
  { check: [[295, 384, 110, -6], [956, 107, 198, -1], 16, 244, -133, 0.088] },
  { links: [[340, 217, 89, 1], [993, 77, 111, 8], 9, 99, -110, 0.04] },
  { coin: [[338, 162, 114, 12], [1021, 107, 189, 8], 16, 176, 91, 0.07] },
  {
    lily: [[204, 293, 278, -4], [871, 285, 481, 11], 6, 84, -112, 0.034],
    headphones: [
      [317, 345, 132, 16],
      [663, 476, 174, -21],
      12,
      160,
      107,
      0.086,
    ],
  },
  { sprout: [[214, 369, 123, 0], [849, 272, 279, 0], 12, 75, -77, 0.033] },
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
const daylight =
  "radial-gradient(ellipse 72% 70% at 72% 46%,#4187ff,transparent 89%),linear-gradient(147deg,#101b55,#164fd4 80%,#292580)";
const $ = (q) => document.querySelector(q),
  all = (q, r = document) => Array.from(r.querySelectorAll(q)),
  el = (id) => document.getElementById(id);
const stage = el("stage"),
  view = el("report"),
  art = el("art"),
  tracks = el("tracks"),
  bg = [el("toneA"), el("toneB")],
  grain = el("grain"),
  quiet = matchMedia("(prefers-reduced-motion:reduce)");
const pad = (n) => String(n).padStart(2, "0"),
  clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x)),
  mix = (a, b, f) => a + (b - a) * f,
  smooth = (a, b, x) => {
    const u = clamp((x - a) / (b - a));
    return u * u * (3 - 2 * u);
  },
  cubic = (t) => 1 - (1 - t) ** 3;
let active = 0,
  wide = false,
  fit = 1,
  seq = 0,
  bgi = 0,
  motion = null,
  subFX = [],
  closed = false,
  dialController = null,
  grainCode = 0,
  reduced = quiet.matches;
const pictures = Object.fromEntries(
  [
    "clock",
    "key",
    "plane",
    "coffee",
    "lamp",
    "date",
    "orange",
    "folder",
    "check",
    "coin",
    "lily",
    "headphones",
    "stamp",
    "links",
    "sprout",
    "pen",
  ].map((k) => [k, "media/" + k + ".webp"]),
);
const refs = {},
  idle = {},
  cache = {},
  propMotion = {},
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
// React Bits CountUp / Glare Hover，改为共享一只时钟，旧幕可以就地中止。
const makeSpring = (overshoot) => {
  const log = Math.log(clamp(overshoot, 0.001, 0.5)),
    zeta = -log / Math.sqrt(Math.PI * Math.PI + log * log),
    damped = Math.PI / 0.52,
    natural = damped / Math.sqrt(1 - zeta * zeta);
  const raw = (t) =>
      1 -
      Math.exp(-zeta * natural * t) *
        (Math.cos(damped * t) +
          ((zeta * natural) / damped) * Math.sin(damped * t)),
    residual = 1 - raw(1);
  return (t) => (t >= 1 ? 1 : raw(t) + residual * t * t * t);
};
const smootherstep = (t) => t * t * t * (t * (t * 6 - 15) + 10);
const bump = (t, c, h) =>
  Math.abs(t - c) >= h ? 0 : smootherstep(1 - Math.abs(t - c) / h);
// Canvas UI Heatmap Reveal 的前沿缓动和降温，作用于时间分布和日期条。
function burnFront(x) {
  let e = clamp(x / 0.9);
  return 1.08 - 0.98 * (0.6 * e + 0.4 * e * e * (3 - 2 * e));
}
const revealFade = (x) => 1 - smooth(0.6, 1, x);
const DATE_REEL = {
  row: 36,
  angle: (20 * Math.PI) / 180,
  radius: 3.36,
  drag: 42,
  stagger: 0.07,
  intro: 6,
  omega: 17.5,
  zeta: 1.04,
};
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
  const room = h - (h < 491 && wide ? 72 : w < 762 ? 107 : 123);
  fit =
    n === 0
      ? w / 436
      : wide
        ? Math.min((w - 44) / 1120, room / 600)
        : Math.min(w / 406, room / 680);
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
    layer.innerHTML =
      '<div class="sway"><img alt="" draggable="false">' +
      (id === "date"
        ? '<div class="daytag"><b></b><div class="datewin"><div></div></div></div>'
        : "") +
      "</div>";
    const img = layer.querySelector("img");
    img.decoding = "async";
    layer.style.setProperty("--cut", "url(" + url + ")");

    art.appendChild(layer);
    refs[id] = layer;
    refs[id].inner = layer.firstChild;
  });
  for (const id of Object.keys(layout[0])) loadPicture(id);
}
function layoutAt(n, id) {
  let a = layout[n][id];
  if (!a) return null;
  if (id === "coffee" && (data.focus < 7 || data.focus > 17)) return null;
  if (
    id === "pen" &&
    !(
      data.gain ||
      ["教学", "设计", "资料整理", "学习与研究"].includes(data.subject)
    )
  )
    return null;
  if (
    id === "headphones" &&
    !(data.voice.key === "night" || data.voice.key === "learn")
  )
    return null;
  if (id === "links" && !data.org && !data.overlap) return null;
  if (
    id === "links" &&
    Math.max(data.overlap || 0, data.project?.people || 0) > 99
  )
    a = [[353, 260, 74, 3], a[1], ...a.slice(2)];
  if (
    id === "orange" &&
    ![11, 12, 1, 2].includes(Number(data.moment?.date.slice(5, 7)))
  )
    return null;
  if (id === "lamp" && n === 4 && !(data.focus < 7 || data.focus > 17))
    return null;
  if (id === "lamp" && n === 3 && data.focus >= 7 && data.focus <= 17)
    return null;
  if (n === 4 && id === "date" && data.focus >= 7 && data.focus <= 17)
    a = [[196, 291, 227, -5], [853, 300, 399, 8], 10, 40, 112, 0.043];
  let [x, y, w, r, z, delay, bend, rebound] =
    n === 0 ? a : [...a[wide ? 1 : 0], ...a.slice(2)];
  return { x, y, w, r, z, delay, bend, rebound, alpha: 1, tilt: 0 };
}
function drawProp(id, a) {
  const item = refs[id];
  cache[id] = a;
  item.style.transform =
    "translate3d(" +
    a.x +
    "px," +
    a.y +
    "px,0) translate(-50%,-50%) perspective(1000px) rotate(" +
    a.r +
    "deg) rotateY(" +
    a.tilt +
    "deg) scale(" +
    a.w / item.base +
    ")";
  item.style.opacity = clamp(a.alpha);
  item.style.zIndex = a.z;
}
function animateProps(n, prev, instant) {
  const dir = order.indexOf(n) < order.indexOf(prev) ? -1 : 1,
    intro = prev === 0 && n === 1,
    entering = n === 0;
  let paths = [];
  Object.keys(refs).forEach((id, ord) => {
    const item = refs[id],
      target = layoutAt(n, id),
      last = cache[id];
    if (!last && !target) return;
    if (target) loadPicture(id);
    if (idle[id]) {
      idle[id].cancel();
      delete idle[id];
    }
    if (!target && instant) {
      item.hidden = true;
      delete cache[id];
      return;
    }
    const source = last ? { ...last } : null;
    let to = target;
    if (intro && source) {
      let f = window.inviteScale / fit;
      source.x = (source.x - 218) * f + (wide ? 560 : 204);
      source.y = (source.y - 315.5) * f + (wide ? 300 : 340);
      source.w *= f;
    }
    const D = wide ? 1120 : 408,
      H = wide ? 600 : 680;
    let out = !to,
      fly = id === "plane",
      bend = to ? to.bend : last.bend || 80,
      s = to ? to.rebound : 0.025;
    const dx = target?.x || 0;
    const from = source || {
      ...to,
      x: fly ? -D * 0.11 : dx > D * 0.62 ? D + to.w * 0.4 : dx - bend * 0.9,
      y: fly ? H * 0.8 : to.y + dir * H * (entering ? 0.22 : 0.67),
      r: to.r + (fly ? -20 : bend * 0.39) * dir,
      w: to.w * (entering ? 0.51 : id === "date" ? 0.32 : 0.45),
      alpha: 0,
      tilt: (fly ? 24 : 46) * dir,
    };
    if (out)
      to = {
        ...source,
        x: fly
          ? D * 1.45
          : source.x + (source.x > D * 0.51 ? 1 : -1) * D * 0.58,
        y: source.y - dir * H * (fly ? 0.68 : 0.45),
        w: source.w * (id === "clock" ? 1.45 : 0.44),
        r: source.r + 70 * dir,
        tilt: -45 * dir,
        alpha: 0,
        z: Math.min(source.z, 8),
      };
    item.hidden = false;
    item.style.width = (item.base = Math.max(to.w, from.w)) + "px";
    if (id === "date") {
      const tag = item.querySelector(".daytag");
      tag.style.fontSize = item.base * 0.074 + "px";
      tag.querySelector(".datewin").style.fontSize = item.base * 0.42 + "px";
    }
    const roll = item.querySelector(".datewin div");
    if (roll && target && data.moment) {
      const stamp = new Date(data.moment.date + "T12:00:00Z");
      item.querySelector(".daytag b").textContent =
        stamp.getUTCMonth() + 1 + " 月";
      roll.innerHTML = Array.from(
        { length: 7 },
        (_, i) =>
          "<span>" +
          new Date(+stamp + (i - 6) * 86400000).getUTCDate() +
          "</span>",
      ).join("");
    }
    const start = out ? 0 : Math.max(0, to.delay * (source ? 0.67 : 1)),
      dur = out ? 485 : (source ? 1000 : 1110) + (ord % 3) * 80;
    const spring = makeSpring(s);
    let finished = false;
    function apply(ms) {
      if (finished) return;
      let u = instant ? 1 : clamp((ms - start) / dur),
        v = out ? u * u : spring(u),
        arc = Math.sin(Math.PI * clamp(v));
      const state = {
        ...to,
        x: mix(from.x, to.x, v) + arc * bend * (wide ? 0.8 : 0.55) * dir,
        y: mix(from.y, to.y, v) - arc * (fly ? 78 : 28) * dir,
        w: mix(from.w, to.w, v),
        r:
          mix(from.r, to.r, v) +
          arc * (fly ? 13 : id === "coin" ? 63 : 9) * dir,
        tilt:
          mix(from.tilt, to.tilt, v) + arc * (id === "coin" ? 130 : 16) * dir,
        alpha: mix(
          from.alpha,
          to.alpha,
          out ? smooth(0.15, 0.97, u) : smooth(0, 0.38, u),
        ),
      };
      drawProp(id, state);
      if (roll)
        roll.style.transform =
          "translateY(" +
          ((-100 * 6) / 7) * cubic(clamp((ms - 200) / 840)) +
          "%)";
      if (/coin|check|folder|key|clock/.test(id)) {
        item.style.setProperty("--glare", 0.64 * bump(u, 0.63, 0.31));
        item.style.setProperty(
          "--shine",
          100 * (1 - smooth(0.4, 0.9, u)) + "%",
        );
      }
      if (u >= 1) {
        finished = true;
        if (out) {
          item.hidden = true;
          delete cache[id];
          return;
        }
        if (!reduced && !instant && id !== "date" && id !== "lamp") {
          let amp = 3 + (ord % 4);
          idle[id] = item.inner.animate(
            [
              { transform: "translateY(0)" },
              {
                transform:
                  "translateY(-" +
                  amp +
                  "px) rotate(" +
                  (ord % 2 ? 1 : -1) * 1.4 +
                  "deg)",
                offset: 0.5,
              },
              { transform: "translateY(0)" },
            ],
            {
              duration: 4100 + ord * 174,
              easing: "ease-in-out",
              iterations: Infinity,
            },
          );
        }
      }
    }
    apply(instant ? 2600 : 0);
    paths.push(apply);
  });
  return paths;
}
function atmosphere(n, instant, dir) {
  let [ink, accent, sky] = tone[n],
    a = bg[bgi],
    b = bg[1 - bgi];
  bgi = 1 - bgi;
  if (n === 3 && data.focus >= 7 && data.focus <= 17) sky = daylight;
  view.style.setProperty("--ink", ink);
  view.style.setProperty("--accent", accent);
  if (!n) view.style.setProperty("--halo", "#fff1b34d");
  b.style.background = sky;
  b.style.zIndex = "-4";
  a.style.zIndex = "-5";
  a.style.clipPath = "";
  a.style.opacity = "1";
  b.style.opacity = "1";
  let focus = [
    null,
    [54, 50],
    [61, 56],
    [71, 27],
    [43, 44],
    [65, 66],
    [78, 78],
    [61, 40],
    [51, 72],
    [65, 43],
    [41, 57],
  ][n] || [50, 50];
  let done = false;
  let fx = (ms) => {
    if (done) return;
    let e = instant ? 1 : clamp(ms / 615);
    done = e === 1;
    b.style.clipPath = sweep(Math.max(n, n - dir), e, dir, focus);
    a.style.opacity = 1 - smooth(0.71, 1, e);
  };
  fx(0);
  return fx;
}
function anim(
  node,
  frames,
  duration,
  delay = 0,
  easing = "cubic-bezier(.2,.81,.2,1)",
) {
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
function buildDigit(node) {
  const raw = node.dataset.number;
  node.setAttribute("aria-label", raw);
  node.innerHTML = [...raw]
    .map(
      (t) =>
        '<span class="reel" aria-hidden="true"><i class="ghost">' +
        t +
        '</i><i class="roll">' +
        Array.from(
          { length: 7 },
          (_, i) =>
            '<i style="transform:translateY(' +
            i * 100 +
            '%)">' +
            ((+t - 6 + i + 10) % 10) +
            "</i>",
        ).join("") +
        "</i></span>",
    )
    .join("");
  const start = +node.closest(".piece").dataset.t + 65,
    roll = all(".roll", node);
  return (ms) =>
    roll.forEach((r, i) => {
      const u = clamp((ms - start - i * 70) / 810);
      const p =
        1 -
        (1 + DATE_REEL.omega * u * 0.58) *
          Math.exp(-DATE_REEL.omega * u * 0.58);
      r.style.transform = "translateY(" + -600 * (u === 1 ? 1 : p) + "%)";
    });
}
function incoming(sc, n, dir, instant) {
  let frames = [];
  for (let part of all(".piece", sc)) {
    const delay = +part.dataset.t * (dir < 0 ? 0.25 : 0.77);
    // React Bits FoldText, paper hinge. Fold by character, reverse the
    // hinge on the last wish. Keep the line height and accessible text stable.
    if (!instant && dir > 0) {
      for (const word of all(".mainword,.hope,.thanksHead .ln", part)) {
        if (word.childElementCount) continue;
        const chars=Array.from(word.textContent);
        if (chars.length > 32) continue;
        const sign=word.classList.contains("hope") ? 1:-1;
        word.setAttribute("aria-label",word.textContent);
        word.replaceChildren(...chars.map((char,i)=>{
          const segment=document.createElement("span"),glyph=document.createElement("span");
          segment.className="foldSegment";
          segment.setAttribute("aria-hidden","true");
          glyph.className="foldGlyph";
          glyph.textContent=char;
          segment.append(glyph);
          const crease=document.createElement("span");
          crease.className="crease";
          crease.textContent=char;
          glyph.append(crease);
          const start=delay+i*Math.min(45,680/chars.length);
          anim(glyph,[{opacity:0,transform:"rotateX("+sign*92+"deg)"},{opacity:1,transform:"rotateX(0deg)"}],650,start,"cubic-bezier(.165,.84,.44,1)");
          anim(crease,[{opacity:.55},{opacity:0}],650,start);
          return segment;
        }));
      }
    }
    const angle = [0, 7, 0, -10, 6, 13, -9, 0, -4, 7, 0][n] * dir;
    if (!instant && !(n === 2 && dir > 0 && part.classList.contains("totals")))
      anim(
        part,
        [
          {
            transform:
              "translate3d(0," +
              dir * 50 +
              "px,-105px) rotateX(" +
              angle +
              "deg)",
            opacity: 0,
          },
          { transform: "translate3d(0,0,0) rotateX(0deg)", opacity: 1 },
        ],
        610,
        delay,
      );
    if (!instant)
      all(".ln", part).forEach((l, i) =>
        anim(
          l,
          [
            {
              clipPath: "inset(0 0 102% 0)",
              transform: "translateY(.55em) skew(-4deg)",
            },
            {
              clipPath: "inset(-12% -15% -12% -6%)",
              transform: "translateY(0) skew(0deg)",
            },
          ],
          574,
          delay + 64 * i,
        ),
      );
  }
  for (let d of all(".digits", sc)) {
    if (n === 2 && dir > 0 && !instant) {
      // Only the year total lands like a stamp. Keep the number readable throughout the impact.
      const slab = d.closest(".totals");
      anim(
        slab,
        [
          {
            opacity: 0,
            transform: "scale(2.9) translateY(-16%) rotate(-12deg)",
          },
          {
            opacity: 0.96,
            offset: 0.54,
            transform: "scale(1.57) rotate(-5deg)",
          },
          {
            opacity: 1,
            offset: 0.72,
            transform: "scale(.96,.88) rotate(-1.6deg)",
          },
          {
            opacity: 1,
            offset: 0.84,
            transform: "scale(1.035,1.06) rotate(.65deg)",
          },
          { opacity: 1, transform: "none" },
        ],
        493,
        132,
        "linear",
      );
      anim(
        stage,
        [
          { translate: "0 0" },
          { translate: "1.8px 4px" },
          { translate: "-1.7px -2.5px" },
          { translate: ".65px 1.2px" },
          { translate: "0 0" },
        ],
        204,
        481,
        "linear",
      );
      const press = refs.stamp?.inner;
      if (press)
        anim(
          press,
          [
            { transform: "translateY(-105%) rotate(18deg)" },
            { transform: "translateY(9%) scaleY(.91)", offset: 0.64 },
            { transform: "translateY(-8%)", offset: 0.78 },
            { transform: "none" },
          ],
          514,
          149,
          "linear",
        );
    } else frames.push(buildDigit(d));
  }
  if (!instant)
    all(".month", sc).forEach((r, i) =>
      anim(
        r,
        [
          {
            transform:
              "perspective(480px) translateX(" +
              ((data.months.length - 1) / 2 - i) * 62 +
              "px) rotateY(-76deg) translateZ(-105px) scaleY(.35)",
            opacity: 0,
          },
          {
            transform:
              "perspective(480px) translateX(0px) rotateY(0deg) translateZ(0px) scaleY(1)",
            opacity: 1,
          },
        ],
        810,
        410 + i * Math.min(118, 655 / Math.max(1, data.months.length)),
      ),
    );
  if (!instant)
    all(".slip", sc).forEach((r, i) =>
      anim(
        r,
        [
          {
            transform:
              "translate3d(" +
              (i * 4 - 24) +
              "px," +
              (238 - i * 79) +
              "px,-190px) rotateX(-53deg) rotateZ(" +
              [0.5, -1.1, 1.5][i] +
              "deg)",
            opacity: 0.08,
          },
          {
            transform: "translate3d(0,-9px,0) rotateX(0deg) rotateZ(0deg)",
            opacity: 1,
            offset: 0.74,
          },
          { transform: "none", opacity: 1 },
        ],
        900,
        430 + i * 134,
      ),
    );
  if (!instant)
    all(".status>*", sc).forEach((r, i) =>
      anim(
        r,
        [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }],
        800,
        610 + i * 207,
      ),
    );
  let bars = all(".active-ribbon i,.weekly i", sc);
  let settledBars = false;
  if (bars.length)
    frames.push((ms) => {
      if (settledBars) return;
      const u = clamp((ms - 410) / 1110),
        front = burnFront(u),
        fade = revealFade(u);
      settledBars = u === 1;
      bars.forEach((b, i) => {
        const v = (bars.length - i) / bars.length,
          p = smooth(-0.1, 0.12, v - front + 0.24);
        b.style.opacity = 0.06 + 0.94 * p;
        b.style.transform =
          "scaleY(" +
          (0.09 + 0.91 * p) +
          ") translateY(" +
          (1 - p) * -22 +
          "px)";
        b.style.filter =
          fade > 0
            ? "brightness(" + (1 + fade * bump(v, front - 0.11, 0.18)) + ")"
            : "none";
      });
    });
  if (!instant)
    for (const node of all(".hand", sc))
      anim(
        node,
        [
          { clipPath: "inset(-30% 100% -30% 0)" },
          { clipPath: "inset(-30% -5% -30% 0)" },
        ],
        709,
        923,
      );
  if (n === 3) {
    dialController = setupDial(sc);
    frames.push(dialController.render);
  }
  return frames;
}
