// #stage maps the design coordinate space to the viewport. No transition, drag
// or recoil is applied to it, a scene, a column, or an illustration container.
const imageMass = new WeakMap();
function opticalPoint(img) {
  if (!img.naturalWidth) return { x: 0, y: 0, cover: 0.63 };
  if (imageMass.has(img)) return imageMass.get(img);
  const sample = document.createElement("canvas");
  sample.width = sample.height = 48;
  const c = sample.getContext("2d", { willReadFrequently: true });
  c.drawImage(img, 0, 0, 48, 48);
  const pixels = c.getImageData(0, 0, 48, 48).data;
  let mass = 0,
    x = 0,
    y = 0;
  for (let i = 0; i < 2304; i++) {
    const j = i * 4,
      alpha = pixels[j + 3] / 255;
    // Transparent padding has no weight. Dark ink and saturated edges carry
    // slightly more weight than highlights on the paper and the clock.
    const light = (pixels[j] + pixels[j + 1] * 2 + pixels[j + 2]) / 1020;
    const w = alpha * (1.12 - 0.24 * light);
    x += w * (((i % 48) + 0.5) / 48 - 0.5);
    y += w * ((Math.floor(i / 48) + 0.5) / 48 - 0.5);
    mass += w;
  }
  const point = { x: x / (mass || 1), y: y / (mass || 1), cover: mass / 2304 };
  imageMass.set(img, point);
  return point;
}
const captionSelector =
  ".eyeline,.titleLine,.value>*,.timeLine>*,.progress>*,blockquote,.letterBody>span,.inscription,.answer,.tail>p,.lead .inkYear,.actions>div,.again";
function balance(sc) {
  const left = sc.querySelector(".lead"),
    right = sc.querySelector(".tail");
  if (!left) return;
  const motion = sc.flight;
  motion?.withoutOffsets();
  sc.style.removeProperty("--textRatio");
  sc.style.removeProperty("--baseline");
  const elements = sc.querySelector(".elements");
  elements.style.left = elements.style.top = "";
  // Fit the actual lines, including the loaded font, unit, name and project.
  for (let i = 0; i < 9; i++) {
    const room = wide ? 510 : 366;
    if (
      left.offsetHeight + right.offsetHeight <= room &&
      [left, right].every((col) => col.scrollWidth <= col.clientWidth + 2)
    )
      break;
    sc.style.setProperty("--textRatio", String(1 - 0.046 * (i + 1)));
  }
  const wheel = sc.querySelector(".memoryWheel");
  if (wheel?.firstElementChild)
    wheel.style.setProperty(
      "--wheelZoom",
      String(clamp(wheel.clientWidth / wheel.firstElementChild.offsetWidth, 0.61, 1.87)),
    );
  const box = sc.getBoundingClientRect();
  const area = elements.getBoundingClientRect();
  const center = { x: area.left + area.width / 2, y: area.top + area.height / 2 };
  let weight = 0,
    cx = 0,
    cy = 0;
  for (const e of all(".cutout,.seal,.receipt,.clockShell,.hourScale,.workPaper,.filePaper,.orbits", sc)) {
    const b = e.getBoundingClientRect(),
      pic = e.tagName === "IMG";
    const src = pic ? refs[e.dataset.prop].querySelector("img") : null;
    const point = pic
      ? opticalPoint(src)
      : {
          x: 0,
          y: 0,
          cover: e.matches(".seal")
            ? 0.37
            : e.matches(".receipt,.clockShell,.workPaper,.filePaper")
              ? 0.9
              : 0.14,
        };
    const radians = ((parseFloat(e.style.getPropertyValue("--tilt")) || 0) * Math.PI) / 180;
    const x = pic ? point.x * e.offsetWidth * fit : 0,
      y = pic ? point.y * e.offsetHeight * fit : 0;
    const mass = (e.offsetWidth || b.width / fit) * (e.offsetHeight || b.height / fit) * point.cover;
    cx += (b.x + b.width / 2 + x * Math.cos(radians) - y * Math.sin(radians)) * mass;
    cy += (b.y + b.height / 2 + x * Math.sin(radians) + y * Math.cos(radians)) * mass;
    weight += mass;
  }
  const bound = area.width * 0.047;
  if (weight && !sc.querySelector(".bill")) {
    elements.style.left = clamp(center.x - cx / weight, -bound, bound) / fit + "px";
    elements.style.top = clamp(center.y - cy / weight, -bound, bound) / fit + "px";
  }
  if (wide) {
    // Measure occupied lines rather than the full width of their grid cells.
    const range = document.createRange();
    let areaSum = 0,
      inkY = 0;
    for (const node of all(captionSelector, sc)) {
      range.selectNodeContents(node);
      const bold = parseFloat(getComputedStyle(node).fontWeight) >= 600;
      for (const b of range.getClientRects()) {
        const m = b.width * b.height * (bold ? 1.28 : 1);
        inkY += (b.y + b.height / 2) * m;
        areaSum += m;
      }
    }
    const top = left.getBoundingClientRect().top,
      bottom = right.getBoundingClientRect().bottom;
    const geometric = (top + bottom) / 2;
    const focus = mix(geometric, areaSum ? inkY / areaSum : geometric, 0.52);
    const shift = clamp(
      (box.y + box.height / 2 - focus) / fit,
      Math.max(-35, (box.y - top) / fit + 18),
      Math.min(35, (box.bottom - bottom) / fit - 18),
    );
    sc.style.setProperty("--baseline", shift + "px");
  }
  motion?.measure();
  motion?.restore();
}

// Each physical part has a launch vector, signed curvature, angular impulse,
// natural frequency, damping ratio, launch beat and finger response. Actual
// trajectories are solved after layout, in the part's own coordinate space.
const parts = {
  tag: [-47, 14, -7, -2, 26, 0.84, 18, 0.24],
  heading: [-30, 55, 10, -2, 24, 0.79, 51, 0.37],
  number: [8, 87, -13, 3, 26, 0.68, 102, 0.49],
  unit: [25, 46, 7, 3, 29, 0.78, 144, 0.32],
  answer: [-9, 45, -9, -1, 27, 0.79, 163, 0.33],
  body: [17, 32, 7, 1, 25, 0.86, 204, 0.24],
  sign: [-69, 20, 11, -7, 21, 0.72, 301, 0.4],
  action: [5, 45, -6, 2, 26, 0.72, 229, 0.34],
  digit: [-7, 64, 12, -10, 24, 0.69, 49, 0.38],
  clock: [143, 65, -43, 22, 19, 0.7, 5, 0.59],
  plane: [-226, 98, -72, -23, 16, 0.83, 84, 0.83],
  key: [68, 100, 32, 32, 23, 0.56, 120, 0.74],
  glitter: [12, 48, -16, 42, 26, 0.66, 70, 0.68],
  orbit: [13, 24, -13, 18, 19, 0.8, 32, 0.39],
  mark: [0, 20, 0, 0, 30, 0.76, 154, 0.31],
  case: [97, -71, -28, 11, 18, 0.76, 27, 0.57],
  flap: [5, -34, 4, -3, 24, 0.74, 169, 0.44],
  paper: [-19, 97, 14, -11, 19, 0.79, 50, 0.39],
  ink: [-22, 57, -8, 4, 24, 0.84, 173, 0.37],
  clip: [41, -85, -16, 24, 23, 0.64, 221, 0.48],
  pen: [137, 88, -62, 43, 18, 0.71, 141, 0.71],
  lily: [97, 71, -42, 40, 18, 0.73, 213, 0.66],
  check: [89, 80, -16, 24, 23, 0.62, 47, 0.58],
  folder: [116, 63, -38, 15, 21, 0.73, 36, 0.55],
  date: [89, 49, -32, 9, 23, 0.8, 10, 0.47],
  reel: [0, 24, -3, 0, 29, 0.89, 145, 0.19],
  orange: [111, 53, -42, 62, 18, 0.64, 147, 0.76],
  coffee: [60, 86, -24, -14, 21, 0.73, 82, 0.54],
  lamp: [94, -88, 29, 21, 19, 0.65, 62, 0.58],
  links: [111, 69, -48, 39, 19, 0.7, 21, 0.58],
  letter: [174, 76, -72, 29, 17, 0.76, 26, 0.61],
  sprout: [37, 135, -31, -8, 19, 0.67, 19, 0.6],
  stamp: [0, -195, 16, 11, 38, 0.49, 0, 0.62],
  seal: [14, 51, 3, -6, 31, 0.89, 0, 0.18],
  spark: [0, 0, 0, 0, 27, 0.81, 0, 0.12],
  stock: [84, 107, -23, 8, 23, 0.75, 8, 0.54],
  row: [-36, 26, 5, 1, 29, 0.87, 109, 0.24],
  stub: [71, 122, -35, 11, 23, 0.72, 23, 0.67],
  line: [-64, 14, 5, 2, 25, 0.82, 91, 0.29],
  flower: [117, 103, -74, 26, 18, 0.65, 12, 0.69],
};
function narrativeParts(sc, n) {
  const pieces = [];
  const collect = (selector, kind, step = 0) => {
    all(selector, sc).forEach((node, i) => {
      const role = typeof kind === "function" ? kind(node, i) : kind;
      pieces.push({
        node,
        role,
        i,
        lag: step * i,
        base: node.style.transform,
        opacity: node.style.opacity,
        drag: 0,
        velocity: 0,
        angle: 0,
      });
    });
  };
  collect(".eyeline", "tag");
  if (n === 10 || n === 11) {
    for (const line of all(".titleLine", sc)) {
      const phrase = line.textContent;
      line.setAttribute("aria-label", phrase);
      line.replaceChildren(
        ...Array.from(phrase, (c) => {
          const h = document.createElement("span"),
            g = document.createElement("span");
          h.className = "foldSegment";
          h.setAttribute("aria-hidden", "true");
          g.className = "foldGlyph";
          g.textContent = c;
          h.append(g);
          return h;
        }),
      );
    }
    collect(".foldGlyph", "heading", n === 10 ? 7 : 21);
  } else collect(".titleLine", "heading", 42);
  collect(".value>strong,.progress>b,.progress>strong", "number", 69);
  collect(".value>span:not(:has(.percent)),.value .percent,.value .partLabel,.progress>span", "unit", 38);
  collect(".timeLine>span", (e, i) => (i === 1 ? "unit" : "number"), 31);
  collect("blockquote,.letterBody>span", "body", 63);
  collect(".inscription", "sign");
  collect(".answer:not(:has(.statusCount)),.statusCount", "answer", 29);
  collect(".tail>p", "body", 41);
  collect(".actions>.saveHost,.actions>.again", "action", 50);
  collect(".inkYear>*", "digit", 43);
  collect(".cutout", (e) => e.dataset.prop);
  collect(".flight>path,.orbits>path", "orbit", 31);
  collect(".flight g path,.orbits circle", "glitter", 29);
  collect(".clockShell", "case");
  collect(".flipDigit,.timeColon", "flap", 64);
  collect(".hourScale text,.hourMark", "mark", 9);
  collect(".glints path,.cheers path", "glitter", 37);
  collect(".filePaper,.workPaper,.underSheet", "paper", 35);
  collect(".slipName,.slipCount,.progressTrack,.logHeading,.logTotal,.logRule", "ink", 48);
  collect(".paperClip", "clip");
  collect(".memoryWheel [data-reel],.memoryWheel [data-reel-rule]", "reel", 32);
  collect(".seal", "seal");
  collect(".impact i", "spark");
  collect(".receipt", "stock");
  collect(".ticketTitle,.ticketName,.ticketRows>div>*,.ticketEnd", "row", 13);
  collect(".stubMotion", "stub");
  collect(".walletLining,.walletFront", "stub", 34);
  collect("[data-paper-part]", (e) => e.dataset.paperPart, 9);
  return pieces;
}
// Displacement of an underdamped oscillator, with y(0)=1 and y'(0)=-v.
// Its acceleration is -omega²*y - 2*zeta*omega*y'. All quantities are per second.
function springOffset(t, w, z, v = 0) {
  const d = w * Math.sqrt(1 - z * z);
  return Math.exp(-z * w * t) * (Math.cos(d * t) + ((z * w - v) / d) * Math.sin(d * t));
}
const countFormat = new Intl.NumberFormat("zh-CN");
// Choose the speed from the time needed to cover the first 90% of each
// part's path. A longer arc, a larger object and a line of type read at
// different rates even when they share the same beat. The damped tail and
// rotation are still alive after the main travel has finished.
const readingTime = {
  tag: 138,
  heading: 194,
  number: 224,
  unit: 156,
  answer: 182,
  body: 208,
  sign: 260,
  action: 184,
  digit: 198,
  clock: 250,
  plane: 282,
  key: 173,
  glitter: 122,
  orbit: 237,
  mark: 114,
  check: 184,
  folder: 243,
  date: 238,
  case: 248,
  flap: 190,
  paper: 225,
  ink: 174,
  clip: 181,
  pen: 236,
  lily: 227,
  reel: 158,
  orange: 199,
  coffee: 208,
  lamp: 245,
  links: 214,
  letter: 261,
  sprout: 263,
  stamp: 160,
  seal: 112,
  spark: 92,
  stock: 241,
  row: 165,
  stub: 187,
  line: 189,
  flower: 251,
};
function reachTime(z) {
  let lo = 0,
    hi = 5;
  for (let i = 0; i < 12; i++) {
    const t = (lo + hi) / 2;
    if (springOffset(t, 1, z, 0.06) > 0.1) lo = t;
    else hi = t;
  }
  return hi;
}
const restPose = (p) => ({ x: 0, y: 0, r: 0, rx: 0, s: 1, o: p.role === "spark" ? 0 : 1 });
function present(sc, n, back, instant, outgoing = [], origins = new Map()) {
  const pieces = narrativeParts(sc, n);
  const direction = back ? -1 : 1;
  let raf = 0,
    previous = 0,
    started = performance.now(),
    settled = instant,
    dragGoal = 0,
    exiting = false,
    finish,
    exitDirection,
    impact = 0,
    contact = Infinity;
  let readFrom = n === 4 && !instant && window.YearGlass ? Infinity : 0;
  const stampScene = n === 2 && !instant;
  const actions = sc.querySelector(".actions");
  const thumb = sc.querySelector("[data-prop=stamp]"),
    imprint = sc.querySelector(".seal");
  const value = sc.querySelector("[data-count]"),
    goal = Number(value?.dataset.count);
  if (value) {
    value.style.minWidth = value.offsetWidth + "px";
    value.style.textAlign = "right";
  }
  function measure() {
    const rect = sc.getBoundingClientRect(),
      span = rect.width / fit,
      height = rect.height / fit;
    const middleX = rect.x + rect.width / 2,
      middleY = rect.y + rect.height / 2;
    const artWidth = (sc.querySelector(".elements")?.offsetWidth || 350) / 480;
    const artScale = clamp(artWidth, 0.53, 1.27);
    if (thumb && imprint) {
      const image = thumb.getBoundingClientRect(),
        mark = imprint.getBoundingClientRect();
      impact = clamp(
        (mark.top + mark.height * 0.51 - image.bottom) / fit + (image.height * 0.05) / fit,
        18,
        110,
      );
    }
    let nextLine = 0;
    for (const p of pieces) {
      const { node, role, i } = p;
      const [dx, dy, bend, turn, w, z, beat, pull] = parts[role];
      const r = node.getBoundingClientRect();
      const cx = (r.x + r.width / 2 - middleX) / fit,
        cy = (r.y + r.height / 2 - middleY) / fit;
      const nx = (cx / span) * 2,
        ny = (cy / height) * 2;
      const mass = clamp(Math.sqrt(r.width * r.height) / fit / 250, 0, 1.6);
      const art = node.closest(".elements");
      const k = art ? artScale : wide ? 1 : 0.78;
      p.x = (dx + nx * 12) * k * direction;
      p.y = (dy + ny * 11) * k * direction;
      p.bend = bend * k * (1 + 0.24 * nx) * direction;
      p.angle = turn * direction * (1 + 0.18 * ny);
      const isCaption = !!node.closest(".lead,.tail");
      const media = origins.get(p.role);
      const tilt = ((parseFloat(node.style.getPropertyValue("--tilt")) || 0) * Math.PI) / 180;
      // CSS rotates a cutout before applying its local offset. Undo that
      // rotation for the incoming vector measured in screen coordinates.
      if (media && r.width > 0) {
        const dx = (media.x + media.width / 2 - r.x - r.width / 2) / fit;
        const dy = (media.y + media.height / 2 - r.y - r.height / 2) / fit;
        p.x = dx * Math.cos(tilt) + dy * Math.sin(tilt);
        p.y = dy * Math.cos(tilt) - dx * Math.sin(tilt);
        p.match = media.width / r.width;
        p.angle = media.rotation - (tilt * 180) / Math.PI;
        p.bend = clamp(Math.hypot(dx, dy) * 0.24, 24, 103) * (role === "key" ? 1 : -1);
      }
      const path = Math.hypot(p.x, p.y) + Math.abs(p.bend) * 0.79 + Math.abs(p.angle) * 0.34;
      p.z = clamp(z - 0.026 * nx + 0.014 * Math.sin(i + ny), 0.5, 0.94);
      if (role === "date") p.z = 0.83;
      const cadence = readingTime[role] + Math.sqrt(path) * 8.1 + 58 * mass + 19 * Math.abs(ny);
      p.reach = clamp(cadence * (1 + (24 - w) * 0.009) * (back ? 0.93 : 1), 158, 574);
      p.w = (1000 * reachTime(p.z)) / p.reach;
      p.spin = p.w * (1.04 + Math.min(0.26, Math.abs(turn) * 0.004) + 0.07 * ny);
      p.pullSpeed = w * (1 + 0.035 * (i % 4) + 0.05 * Math.abs(ny) - 0.035 * mass);
      p.depth = pull * (1 + mass * 0.19 + ny * 0.12);
      p.box = r;
      p.caption = isCaption;
      let clearAt = 0;
      for (const old of outgoing) {
        const b = old.box;
        if (b.left >= r.right || b.right <= r.left || b.top >= r.bottom || b.bottom <= r.top) continue;
        clearAt = Math.max(clearAt, old.clearAt * (isCaption ? 1 : 0.62));
      }
      const rhythm = (beat + p.lag + 13 * Math.abs(ny) + 6 * mass) * (back ? 0.86 : 1);
      p.delay =
        p.match != null
          ? role === "key"
            ? 71
            : 0
          : Math.max(clearAt, (outgoing.length ? (isCaption ? 104 : 46) : 0) + rhythm);
      p.delay += isCaption && clearAt ? Math.min(rhythm * 0.28, 96) : 0;
      if (n === 4 && isCaption) {
        p.delay = nextLine;
        nextLine += p.reach * 0.64 + 52;
      }
      p.fade = Math.min(235, p.reach * (isCaption ? 0.53 : 0.62));
      p.end = p.delay + Math.min(1450, 7150 / (p.w * p.z));
      p.stampPart = role === "stamp" || role === "seal" || role === "spark";
      p.fan = nx * 11;
      p.size = artScale;
      p.exitX = -(dx * 0.46 + cx * 0.037) * k;
      p.exitY = -(80 + Math.abs(dy) * 0.42 + Math.abs(cy) * 0.076) * k;
      const exitPath = Math.hypot(p.exitX, p.exitY) + Math.abs(p.bend) * 0.45;
      p.duration = clamp(p.reach * 0.56 + exitPath * 0.72 + 54 * mass + Math.abs(ny) * 17, 182, 485);
      p.clearAt = p.duration * (isCaption ? 0.65 : 0.68);
      p.stretch =
        role === "mark" ? 0.68 : role === "glitter" ? 0.94 : role === "number" ? 0.35 : art ? 0.23 : 0.058;
      p.origin = node.matches(".foldGlyph,.flipDigit");
      p.baseAlpha = node.hasAttribute("opacity")
        ? Number(node.getAttribute("opacity"))
        : Number(getComputedStyle(node).opacity);
      if (role === "spark" || role === "stub") p.baseAlpha = 1;
      if (role === "mark") node.style.transformOrigin = "center";
    }
  }
  function clear(p) {
    p.node.style.transform = p.base;
    p.node.style.opacity = p.opacity;
  }
  function strike(p, t, a) {
    const { role, i, size } = p;
    const since = t - contact;
    if (since < -365) {
      if (p.stampPart) a.o = 0;
      return;
    }
    if (role === "stamp") {
      const q = clamp(1 + since / 168),
        lift = 1 - clamp((since + 365) / 197);
      const start = smooth(-365, -205, since);
      if (since < 0) {
        a.y = -209 * size + lift * 54 * size + (209 * size + impact) * q ** 3.3;
        a.x = (1 - q * q) * (29 + 14 * lift) * size;
        a.s = 1.18 + 0.08 * start - 0.26 * q * q;
        a.r = 10 + 6 * start - 18 * q;
        a.o = start;
      } else {
        const u = since / 1000;
        a.x = 9 * size * Math.exp(-21 * u) * Math.sin(79 * u);
        a.y = impact * springOffset(u, 34, 0.52, -14);
        a.r = -2 * springOffset(u, 35, 0.48);
        a.s = 1 + 0.055 * Math.exp(-u * 23) * Math.sin(62 * u);
        a.sy = 1 - 0.15 * Math.exp(-u * 23) * Math.sin(62 * u);
        a.o = 1;
      }
    } else if (role === "seal") {
      a.o = since >= 0 ? 1 : 0;
      a.x = 0;
      a.y = 0;
      a.r = 0;
      a.s = since >= 0 ? 1 + 0.12 * springOffset(since / 1000, 51, 0.52) : 0.92;
    } else if (role === "spark") {
      const time = clamp((since - (i % 3) * 6) / 215),
        side = i % 2 ? 1 : -1;
      const phi = (Math.floor(i / 2) - 2) * 0.47;
      const f = (1 - (1 - time) ** 3) * 75 * size;
      a.x = side * (size * 112 + Math.cos(phi) * f);
      a.y = Math.sin(phi) * (23 + f);
      a.s = (1 - time) * (1 + (i % 3) * 0.27);
      a.r = (side * phi * 180) / Math.PI;
      a.o = since >= 0 ? 1 - time : 0;
    } else if (since >= 0 && since < 225) {
      const wave = since / 1000,
        impulse = Math.exp(-wave * 19) * Math.sin(wave * 84);
      a.y += (4.6 + 9 * p.depth) * impulse;
      a.x += p.fan * 0.35 * impulse;
    }
  }
  function sample(p, elapsed) {
    const time = Math.max(0, elapsed - p.delay) / 1000;
    const u = springOffset(time, p.w, p.z, 0.06 * p.w);
    const spin = springOffset(time, p.spin, Math.min(0.97, p.z + 0.037), 0.05 * p.spin);
    const curve = Math.sin(Math.PI * clamp(u));
    const a = {
      x: p.x * u + p.bend * curve,
      y: p.y * u - p.bend * 0.37 * curve,
      r: p.angle * spin,
      s: p.match != null ? mix(1, p.match, u) : 1 - spin * p.stretch,
      rx: p.origin ? -84 * spin * direction : 0,
      o: p.match != null ? 1 : smooth(0, p.fade, time * 1000),
    };
    if (p.role === "mark" && p.node.matches(".hourMark")) {
      a.s = 1;
      a.sy = 1 - u;
    }
    if (n === 2) strike(p, elapsed, a);
    return a;
  }
  function paint(p, a) {
    const { node, drag } = p;
    const ox = a.x + p.fan * drag * 0.002,
      oy = a.y + drag;
    const rot = a.r + drag * p.fan * 0.005;
    node.style.opacity = String(a.o * p.baseAlpha * Number(node.style.getPropertyValue("--unfold") || 1));
    node.style.transform = `translate3d(${ox.toFixed(2)}px,${oy.toFixed(2)}px,0) rotate(${rot.toFixed(2)}deg) ${a.rx ? "rotateX(" + a.rx + "deg)" : ""} scale(${a.s.toFixed(4)},${(a.sy ?? a.s).toFixed(4)})`;
  }
  function tick(now) {
    raf = 0;
    const delta = Math.max(0, Math.min(54, now - previous)) / 1000;
    previous = now;
    const elapsed = Math.max(0, now - started);
    const entering = !settled && !exiting;
    let run = false;
    for (const p of pieces) {
      if (exiting) {
        const t = clamp(elapsed / p.duration),
          e = t * t * (1.86 - 0.86 * t);
        // Hermite tangent at release preserves the measured velocity even if
        // the finger lets go while this object is still entering the page.
        const tangent = (p.duration / 1000) * t * (1 - t) ** 2;
        const from = p.last;
        const a = {
          x: from.x + p.exitX * exitDirection * e + p.bend * t * t * (1 - t) + p.vx * tangent,
          y: from.y + p.exitY * exitDirection * e + (p.vy + p.velocity) * tangent,
          s: from.s * (1 - p.stretch * 0.6 * e),
          sy: (from.sy ?? from.s) * (1 - p.stretch * 0.58 * e),
          r: from.r - p.angle * e * 0.58 * exitDirection + p.vr * tangent,
          rx: from.rx,
          o: from.o * (1 - smooth(0.055, p.caption ? 0.85 : 0.96, t)),
        };
        paint(p, a);
        run ||= t < 1;
        continue;
      }
      // Independent damped pursuit. Short substeps keep a slow phone stable.
      const target = dragGoal * p.depth;
      if (p.drag !== target || p.velocity) {
        let left = delta;
        while (left > 0) {
          const h = Math.min(0.006, left),
            w = p.pullSpeed * (dragGoal ? 1.37 : 1.12);
          p.velocity += ((target - p.drag) * w * w - 2 * p.z * w * p.velocity) * h;
          p.drag += p.velocity * h;
          left -= h;
        }
        if (Math.abs(p.velocity) < 0.45 && Math.abs(p.drag - target) < 0.04) {
          p.drag = target;
          p.velocity = 0;
        } else run = true;
      }
      // Calendar copy follows the actual final detent of all three drums.
      // The strike is armed only after the counter and every line have landed.
      const time = p.caption ? elapsed - readFrom : elapsed;
      const strikeLive =
        stampScene &&
        (p.stampPart ? elapsed < contact + 490 : elapsed >= contact && elapsed < contact + 225);
      let inFlight = entering && (time < p.end || strikeLive);
      // Stop the left-hand springs once their remaining travel is below a
      // physical pixel. Waiting out an invisible spring tail adds a false pause.
      if (
        stampScene &&
        p.caption &&
        !strikeLive &&
        inFlight &&
        time > p.delay + p.reach &&
        p.last &&
        Math.hypot(p.last.x, p.last.y) * fit < 0.45 &&
        Math.abs(p.last.r) < 0.04 &&
        Math.abs(1 - p.last.s) < 0.002 &&
        Math.hypot(p.vx, p.vy) * fit < 5
      ) {
        p.end = time;
        inFlight = false;
      }
      const pose = inFlight ? sample(p, time) : restPose(p);
      const prior = p.last;
      p.vx = prior && inFlight && delta ? clamp((pose.x - prior.x) / delta, -920, 920) : 0;
      p.vy = prior && inFlight && delta ? clamp((pose.y - prior.y) / delta, -1260, 1260) : 0;
      p.vr = prior && inFlight && delta ? clamp((pose.r - prior.r) / delta, -170, 170) : 0;
      p.last = pose;
      if (inFlight || p.drag) paint(p, pose);
      else if (!p.atRest) clear(p);
      p.atRest = !inFlight && !p.drag;
      run ||= inFlight;
    }
    const number = pieces.find((p) => p.node === value);
    let counting = false;
    if (entering && number) {
      const t = clamp((elapsed - number.delay) / (number.reach + 195 + Math.log10(goal + 1) * 76));
      counting = t < 1;
      run ||= counting;
      const next = countFormat.format(Math.round(goal * (1 - (1 - t) ** 3)));
      if (value.textContent !== next) value.textContent = next;
    }
    if (actions && !exiting)
      actions.inert = entering && pieces.some((p) => p.role === "action" && p.last.o < 0.85);
    if (entering && stampScene) {
      if (
        !Number.isFinite(contact) &&
        !counting &&
        !dragGoal &&
        pieces.every((p) => !p.caption || p.atRest)
      ) {
        contact = elapsed + 1000 + 365;
        sc.dataset.stamp = "waiting";
      }
      if (Number.isFinite(contact)) {
        const phase =
          elapsed < contact - 365
            ? "waiting"
            : elapsed < contact
              ? "descending"
              : elapsed < contact + 225
                ? "impact"
                : "rest";
        if (sc.dataset.stamp !== phase) sc.dataset.stamp = phase;
      }
    }
    if (entering && !run) settled = true;
    if (run) raf = requestAnimationFrame(tick);
    else if (exiting) finish();
  }
  function wake() {
    if (!raf) {
      previous = performance.now();
      raf = requestAnimationFrame(tick);
    }
  }
  function cancel() {
    cancelAnimationFrame(raf);
    raf = 0;
  }
  sc.flight = {
    measure,
    cancel,
    dateLanded() {
      if (exiting || Number.isFinite(readFrom)) return;
      sc.dataset.dateLanded = "true";
      readFrom = performance.now() - started + 1000;
      wake();
    },
    withoutOffsets: () => pieces.forEach(clear),
    restore() {
      if (!exiting) for (const p of pieces) if (p.last && !p.atRest) paint(p, p.last);
    },
    follow(distance) {
      if (reduced || exiting) return;
      dragGoal = distance;
      wake();
    },
    leave(reverse, done) {
      exiting = true;
      exitDirection = reverse ? -1 : 1;
      finish = done;
      started = performance.now();
      wake();
      return pieces.filter((p) => p.last?.o > 0.08).map(({ box, clearAt }) => ({ box, clearAt }));
    },
  };
  measure();
  previous = started = performance.now();
  tick(started);
}
function inviteIn() {
  const parts = [
    [$("#invite .sig"), -18, 0, -12],
    [el("version"), 0, -17, 0],
    [el("later"), 15, -19, 22],
    ...all("#bigYear .yearGlyph").map((digit, i) => [digit, (i - 1.5) * 22, 40, -12 + i * 3]),
    [refs.clock.inner, 23, 86, 23],
    [refs.key.inner, 64, 95, -34],
    ...all("#invite .ask>*").map((text, i) => [text, 0, 27 + 5 * i, 0]),
  ];
  parts.forEach(([node, x, y, r], i) => {
    const box = node.getBoundingClientRect();
    const mass = clamp(Math.sqrt(box.width * box.height) / 150, 0.04, 1.6);
    const distance = Math.hypot(x, y) + Math.abs(r) * 0.6;
    const z = clamp(0.83 + Math.abs(y) * -0.0011 + (i % 3) * 0.028, 0.63, 0.93);
    const reach = 154 + Math.sqrt(distance) * 14 + mass * 62;
    const omega = (1000 * reachTime(z)) / reach;
    const duration = Math.round(7150 / (omega * z));
    const frames = Array.from({ length: 41 }, (_, k) => {
      const t = (k * duration) / 40000;
      const u = k === 40 ? 0 : springOffset(t, omega, z, 0.06 * omega);
      const spin = k === 40 ? 0 : springOffset(t, omega * (1.1 + 0.06 * mass), z);
      return {
        transform: `translate(${x * u}px,${y * u}px) rotate(${r * spin}deg) scale(${1 - 0.16 * spin})`,
        opacity: clamp((t * 1800) / reach),
      };
    });
    anim(node, frames, duration, 17 * i + mass * 16, "linear");
  });
}
// Software fallback for the opening sweep. The travelling band refracts the
// live scene; it never takes an out-of-date copy of animated labels.
function pageWave() {
  const layer = document.createElement("div");
  layer.className = "tide";
  layer.setAttribute("aria-hidden", "true");
  view.append(layer);
  const h = innerHeight,
    band = Math.min(170, 0.23 * h);
  layer.style.height = band + "px";
  const a = anim(
    layer,
    [{ transform: "translateY(-100%)" }, { transform: "translateY(" + h + "px)" }],
    636,
    0,
    "cubic-bezier(.32,.08,.27,1)",
  );
  if (a) a.onfinish = () => layer.remove();
}
