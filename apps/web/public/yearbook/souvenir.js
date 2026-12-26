// Dates use Beijing calendar keys. No dates or account data leave this iframe.
let turning = null;
let lastDay, refreshDay;
function browseDays() {
  const dlg = el("daybook");
  if (dlg.open || active !== 4) return;
  const low = String(data.year) + "-01-01",
    high = data.cutoff;
  const host = dlg.querySelector(".reelHost"),
    quick = dlg.querySelector(".jumpDays"),
    preview = dlg.querySelector(".dayResult");
  const date = lastDay || data.moment.date;
  function render(day) {
    if (!day || day < low || day > data.cutoff) return;
    lastDay = day;
    const row = data.calendar.find((r) => r.date === day);
    const weekday = "日一二三四五六"[new Date(day + "T12:00:00Z").getUTCDay()];
    preview.querySelector("small").textContent =
      day.replaceAll("-", ".") +
      "　星期" +
      weekday +
      (row?.label ? "　·　" + row.label : "");
    preview.querySelector("b").textContent = row
      ? (data.org ? "团队累计 " : "当天共 ") + humanTime(row.seconds)
      : "当天没有工时记录";
    preview.querySelector("p").textContent = data.org
      ? row
        ? "当天所有成员的有效工时合计。"
        : ""
      : row?.detail || "";
    for (const n of quick.children)
      n.setAttribute("aria-pressed", String(n.dataset.date === day));
  }
  quick.replaceChildren();
  dlg.showModal();
  const ctrl = window.YearGlass
    ? YearGlass.date(host, date, low, high, render)
    : null;
  if (!ctrl) {
    const field = document.createElement("input");
    Object.assign(field, { type: "date", min: low, max: high, value: date });
    field.onchange = () => render(field.value);
    host.replaceChildren(field);
  }
  const best = data.calendar.reduce((a, b) => (a.seconds >= b.seconds ? a : b));
  const seen = new Set();
  for (const [label, key] of [
    ["第一天", data.first],
    ["最忙的一天", best.date],
    ["最近一次", data.last],
  ]) {
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const button = document.createElement("button");
    button.textContent = label;
    button.dataset.date = key;
    button.onclick = () => {
      if (ctrl) ctrl.go(key);
      else host.firstChild.value = key;
      render(key);
    };
    quick.append(button);
  }
  render(date);
  refreshDay = () => render(lastDay);
  dlg.querySelector(".x").onclick = () => dlg.close();
  dlg.onclick = (e) => {
    if (e.target === dlg) dlg.close();
  };
  dlg.addEventListener(
    "close",
    () => {
      refreshDay = undefined;
      ctrl?.dispose();
      host.replaceChildren();
      quick.replaceChildren();
    },
    { once: true },
  );
}

let paperPath;
function primePaper() {
  if (!paperPath)
    paperPath = fetch("media/folds.bin")
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .catch(() => null);
  return paperPath;
}
function rewindPaper() {
  if (turning) {
    cancelAnimationFrame(turning.raf);
    turning.layer.remove();
    turning = null;
    tracks.inert = false;
    view.classList.remove("turning");
  }
}

// A private, temporary print. It is independent of the shareable PNG.
function printYear() {
  const sheet = document.createElement("canvas");
  sheet.width = 800;
  sheet.height = 1000;
  const c = sheet.getContext("2d", { willReadFrequently: true });
  const write = (text, x, y, font, color = "#15265a") => {
    c.fillStyle = color;
    c.font = font;
    c.fillText(text, x, y, 686);
  };
  const g = c.createLinearGradient(0, 0, 800, 1000);
  g.addColorStop(0, "#fffef6");
  g.addColorStop(0.63, "#fff8e5");
  g.addColorStop(1, "#ffe2ad");
  c.fillStyle = g;
  c.fillRect(0, 0, 800, 1000);
  c.lineWidth = 2;
  c.strokeStyle = "#112d6e44";
  c.strokeRect(26, 26, 748, 948);
  write(
    "时序   /   " + (data.org ? "团队" : "个人") + "年记",
    60,
    100,
    "700 30px NS",
  );
  write("留 给 自 己", 580, 100, "28px NS", "#3e547d");
  write(String(data.year), 50, 406, "370px Run", "#1b4ceb");
  c.save();
  c.translate(630, 375);
  c.rotate(0.2);
  c.fillStyle = "#ff5829";
  c.beginPath();
  c.arc(0, 0, 92, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = "#fff9de";
  c.beginPath();
  for (let i = 0; i < 16; i++) {
    const a = (i * Math.PI) / 8,
      r = i % 2 ? 22 : 65;
    c.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  c.closePath();
  c.fill();
  c.restore();
  const list = data.days
    ? [
        ["有记录的日子", data.days + " 天"],
        ["工作记录", data.count + " 条"],
        [data.org ? "团队合计" : "投入的时间", humanTime(data.total)],
      ]
    : [];
  if (list.length) {
    for (const [i, [k, v]] of list.entries()) {
      const y = 556 + i * 87;
      write(k, 62, y, "500 35px NS", "#435578");
      c.textAlign = "right";
      write(v, 733, y, "700 44px NS");
      c.textAlign = "left";
      c.beginPath();
      c.moveTo(60, y + 25);
      c.lineTo(740, y + 25);
      c.stroke();
    }
  } else write(data.voice.reply, 60, 654, "700 40px NS");
  write(
    data.org ? "这一页，谢谢大家。" : "这一页，辛苦了。",
    62,
    900,
    "83px Qing",
    "#153bb4",
  );
  return sheet;
}
// Texture the physically constrained React Bits mesh with a small z-buffer.
// Only the folding interval uses the rasterizer. The flight uses CSS transforms.
function paperRenderer(texture, image, buffer) {
  if (!buffer) return null;
  const raw = new Int16Array(buffer),
    count = raw[0],
    num = raw[1],
    last = raw[2] - 1;
  if (
    count < 3 ||
    num < 3 ||
    last < 1 ||
    raw.length !== 3 + num + 3 * count * (last + 1)
  )
    return null;
  const triangles = raw.subarray(3, 3 + num),
    poses = raw.subarray(3 + num);
  const uv = new Float32Array(count * 2),
    points = new Float32Array(count * 3);
  const pixels = texture.getContext("2d").getImageData(0, 0, 800, 1000).data;
  const ctx = image.getContext("2d"),
    size = image.width,
    middle = size / 2;
  const depth = new Float32Array(size * size),
    frame = ctx.createImageData(size, size);
  for (let i = 0; i < count; i++) {
    uv[i * 2] = (poses[i * 3] / 32000 + 0.5) * 799;
    uv[i * 2 + 1] = (poses[i * 3 + 1] / 40000 + 0.5) * 999;
  }
  return (p) => {
    const f = p * last,
      part = f % 1,
      left = Math.floor(f) * count * 3,
      right = Math.min(last, Math.floor(f) + 1) * count * 3;
    const r = 0.86 * p * p,
      cs = Math.cos(r),
      sn = Math.sin(r);
    for (let i = 0; i < points.length; i += 3) {
      const x = mix(poses[left + i], poses[right + i], part) / 32000;
      const y = mix(poses[left + i + 1], poses[right + i + 1], part) / 32000;
      const z = mix(poses[left + i + 2], poses[right + i + 2], part) / 32000;
      points[i] = middle + (cs * x + sn * z) * size * 0.625;
      points[i + 1] = middle + y * size * 0.625;
      points[i + 2] = (cs * z - sn * x) * size * 0.625;
    }
    depth.fill(-Infinity);
    frame.data.fill(0);
    for (let j = 0; j < num; j += 3) {
      const a = triangles[j],
        b = triangles[j + 1],
        c = triangles[j + 2];
      const x = points[3 * a],
        y = points[3 * a + 1],
        z = points[3 * a + 2];
      const dx = points[3 * b] - x,
        dy = points[3 * b + 1] - y,
        dz = points[3 * b + 2] - z;
      const ex = points[3 * c] - x,
        ey = points[3 * c + 1] - y,
        ez = points[3 * c + 2] - z;
      const det = dx * ey - dy * ex;
      if (Math.abs(det) < 0.02) continue;
      const nx = dy * ez - dz * ey,
        ny = dz * ex - dx * ez;
      const shade = clamp(
        0.66 +
          (Math.sign(det) * (0.34 * det - 0.28 * nx - 0.32 * ny)) /
            Math.hypot(nx, ny, det),
        0.34,
        1.08,
      );
      const l = Math.max(0, Math.floor(x + Math.min(0, dx, ex))),
        t = Math.max(0, Math.floor(y + Math.min(0, dy, ey)));
      const endX = Math.min(size, Math.ceil(x + Math.max(0, dx, ex))),
        endY = Math.min(size, Math.ceil(y + Math.max(0, dy, ey)));
      const u = uv[a * 2],
        v = uv[a * 2 + 1],
        du = uv[b * 2] - u,
        dv = uv[b * 2 + 1] - v,
        fu = uv[c * 2] - u,
        fv = uv[c * 2 + 1] - v;
      for (let row = t; row < endY; row++) {
        for (let col = l; col < endX; col++) {
          const ax = col + 0.5 - x,
            ay = row + 0.5 - y,
            m = (ax * ey - ay * ex) / det,
            n = (ay * dx - ax * dy) / det;
          if (m < -0.001 || n < -0.001 || m + n > 1.001) continue;
          const at = row * size + col,
            height = z + m * dz + n * ez;
          if (height < depth[at]) continue;
          depth[at] = height;
          const id =
            (((u + m * du + n * fu + 0.5) | 0) +
              ((v + m * dv + n * fv + 0.5) | 0) * 800) *
            4;
          const k = at * 4;
          frame.data[k] = shade * (det > 0 ? pixels[id] : 250);
          frame.data[k + 1] = shade * (det > 0 ? pixels[id + 1] : 240);
          frame.data[k + 2] = shade * (det > 0 ? pixels[id + 2] : 216);
          frame.data[k + 3] = 255;
        }
      }
    }
    ctx.putImageData(frame, 0, 0);
  };
}
function turnYear() {
  if (turning || closed) return;
  const layer = document.createElement("div"),
    paper = printYear();
  const image = document.createElement("canvas");
  // Hold a crisp print while reading, then bound the raster cost during motion.
  image.width = image.height = 1280;
  image.getContext("2d").drawImage(paper, 240, 140, 800, 1000);
  layer.className = "farewell";
  layer.setAttribute("aria-hidden", "true");
  el("sr").textContent =
    "再见，" + data.year + "。" + (data.year + 1) + "，我们继续。";
  layer.append(image);
  view.appendChild(layer);
  const token = (turning = { layer, raf: 0 });
  tracks.inert = true;
  view.classList.add("turning");
  let draw = null,
    path;
  primePaper().then((buffer) => {
    if (turning === token) path = buffer;
  });
  const start = performance.now();
  function step(t) {
    if (closed || token !== turning) return;
    const ms = t - start;
    const enter = cubic(clamp(ms / 365)),
      fold = clamp((ms - 1480) / 850),
      fly = clamp((ms - 2320) / 630);
    layer.style.opacity = String(enter);
    let x = 0,
      y = 64 * (1 - enter),
      angle = -5 * enter,
      scale = 0.8 + 0.2 * enter;
    layer.dataset.phase = fly ? "throw" : fold ? "fold" : "read";
    if (fold) {
      if (!draw && path && !fly) {
        image.width = image.height = innerWidth < 520 ? 384 : 544;
        draw = paperRenderer(paper, image, path);
        if (!draw)
          image
            .getContext("2d")
            .drawImage(
              paper,
              image.width * 0.1875,
              image.width * 0.109375,
              image.width * 0.625,
              image.width * 0.78125,
            );
        path = null;
      }
      if (draw && fly === 0) draw(fold);
      if (!draw) scale *= 1 - 0.71 * fold;
      angle += fold * fold * 26;
      y += 32 * Math.sin(fold * Math.PI);
    }
    if (fly) {
      x = fly * (innerWidth * 0.58 + image.clientWidth * 0.16);
      y = innerHeight * (1.39 * fly * fly - 1.25 * fly);
      angle += fly * 397;
      scale *= 1 - fly * 0.64;
    }
    image.style.transform = `translate3d(${x}px,${y}px,0) rotate(${angle}deg) scale(${scale})`;
    if (fly === 1) {
      rewindPaper();
      artStep(10);
      return;
    }
    token.raf = requestAnimationFrame(step);
  }
  token.raf = requestAnimationFrame(step);
}
