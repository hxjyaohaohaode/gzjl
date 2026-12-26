// The two cards share an edition. No local storage, uploaded screenshot or
// fabricated payment. Print a fresh PNG from this account's authorised facts.
let inkPaths;
function printInk() {
  return (inkPaths ??= fetch("media/ink.svg")
    .then((r) => r.text())
    .then((xml) => {
      const doc = new DOMParser().parseFromString(xml, "image/svg+xml");
      return Object.fromEntries(
        [...doc.querySelectorAll("symbol")].map((el) => [
          el.id,
          [...el.querySelectorAll("path")].map((p) => [
            new Path2D(p.getAttribute("d")),
            p.getAttribute("fill-rule") || "nonzero",
          ]),
        ]),
      );
    })
    .catch(() => ({})));
}

async function renderPrint(d, stub = false) {
  const [digits] = await Promise.all([
    printInk(),
    document.fonts.ready,
    loadPicture("letter"),
    document.fonts.load("700 44px NS"),
    document.fonts.load("116px Run"),
  ]);
  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  canvas.height = 1440;
  const c = canvas.getContext("2d"),
    navy = "#122858",
    blue = "#1047d9",
    red = "#bd3d15",
    paper = "#fff9e9";
  function text(s, x, y, font, limit, fill = navy, align = "center") {
    c.font = font;
    c.fillStyle = fill;
    c.textAlign = align;
    c.fillText(String(s), x, y, limit);
  }
  function line(x1, y, x2, color = "#172a5c48", dash = []) {
    c.strokeStyle = color;
    c.lineWidth = 2;
    c.setLineDash(dash);
    c.beginPath();
    c.moveTo(x1, y);
    c.lineTo(x2, y);
    c.stroke();
    c.setLineDash([]);
  }
  function year(x, y, scale, color) {
    const numbers = [...String(d.year)];
    if (!numbers.every((n) => digits["n" + n])) {
      text(d.year, x, y, scale * 100 + "px Run", scale * 370, color);
      return;
    }
    c.save();
    c.translate(x, y);
    c.rotate(-0.064);
    c.scale(scale, scale);
    c.translate(-numbers.length * 46, -54);
    c.fillStyle = color;
    for (const n of numbers) {
      for (const [path, rule] of digits["n" + n]) c.fill(path, rule);
      c.translate(92, 0);
    }
    c.restore();
  }
  const name = d.name,
    range = d.first
      ? [d.first, d.last]
          .filter((x, i, a) => a.indexOf(x) === i)
          .map((t) => t.replaceAll("-", "."))
          .join("   —   ")
      : String(d.year);
  const bg = c.createLinearGradient(0, 0, 650, 1440);
  const round = (x, y, w, h, r, fill) => {
    c.beginPath();
    c.roundRect(x, y, w, h, r);
    c.fillStyle = fill;
    c.fill();
  };
  const fitText = (content, x, y, size, width, weight = 600, fill = navy, align = "center") => {
    let s = String(content);
    c.font = weight + " " + size + "px NS";
    while (c.measureText(s).width > width && size > 28) {
      size -= 2;
      c.font = weight + " " + size + "px NS";
    }
    // Numeric amounts are never clipped. The canvas can condense them
    // slightly after reaching the minimum point size.
    if (align !== "right" && c.measureText(s).width > width) {
      const cells = Array.from(s);
      let lo = 0,
        hi = cells.length;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (c.measureText(cells.slice(0, mid).join("") + "…").width <= width) lo = mid;
        else hi = mid;
      }
      s = cells.slice(0, lo).join("") + "…";
    }
    text(s, x, y, c.font, width, fill, align);
  };
  function star(x, y, r, color) {
    c.fillStyle = color;
    c.beginPath();
    c.moveTo(x, y - r);
    c.quadraticCurveTo(x + 0.09 * r, y - 0.08 * r, x + 0.76 * r, y);
    c.quadraticCurveTo(x + 0.09 * r, y + 0.08 * r, x, y + r);
    c.quadraticCurveTo(x - 0.09 * r, y + 0.08 * r, x - 0.76 * r, y);
    c.quadraticCurveTo(x - 0.09 * r, y - 0.08 * r, x, y - r);
    c.fill();
  }
  function stamp(x, y, words) {
    c.save();
    c.translate(x, y);
    c.rotate(-0.115);
    c.strokeStyle = "#d65227";
    c.lineWidth = 5;
    for (const r of [94, 82]) {
      c.beginPath();
      c.arc(0, 0, r, 0, Math.PI * 2);
      c.stroke();
    }
    text("时 序", 0, -38, "700 24px NS", 110, red);
    text(words, 0, 21, "700 43px NS", 154, red);
    line(-64, 36, 64, red);
    text(String(d.year), 0, 65, "25px Run", 88, red);
    c.restore();
  }
  if (stub) {
    bg.addColorStop(0, "#09227a");
    bg.addColorStop(0.48, blue);
    bg.addColorStop(1, "#112f9e");
    c.fillStyle = bg;
    c.fillRect(0, 0, 1080, 1440);
    text("时序   /   " + d.role + "年度账单", 77, 109, "700 39px NS", 690, paper, "left");
    year(877, 89, 0.77, paper);
    c.save();
    c.shadowColor = "#06174760";
    c.shadowBlur = 32;
    c.shadowOffsetY = 18;
    round(58, 172, 964, 1198, 28, paper);
    c.restore();
    const rows = billRows(d);
    const periods = (d.months || []).filter((row) => row.seconds > 0);
    const chart = periods.length > 1 && rows.length <= 5;
    const label = d.org ? "团队工时" : d.rest ? "年度结算" : "个人工时";
    fitText(
      d.org ? (d.memberCount > 1 ? d.memberCount + " 位伙伴的年度工时" : "团队年度工时") : name,
      113,
      290,
      59,
      625,
      700,
      navy,
      "left",
    );
    text(range, 115, 365, "500 34px NS", 637, "#435173", "left");
    stamp(863, 308, "存 根");
    line(111, 435, 969, "#af9e7b", [12, 10]);
    if (!d.rest) {
      const whole = Math.floor(d.total / 3600),
        minutes = Math.floor(d.total / 60) % 60;
      const main = String(whole || minutes || d.total);
      const unit = whole ? "小时" + (minutes ? " " + minutes + " 分" : "") : minutes ? "分钟" : "秒";
      text(label + "合计", 113, 519, "700 33px NS", 360, "#425175", "left");
      const font = Math.min(152, Math.floor(635 / main.length));
      text(main, 111, 668, font + "px Run", 549, blue, "left");
      const end = 111 + Math.min(c.measureText(main).width, 549);
      text(unit, end + 24, 657, "700 47px NS", 941 - end, blue, "left");
    }
    const bottom = chart ? 935 : 1132;
    const start = d.rest ? 462 : 703;
    const spacing = (bottom - start) / Math.max(rows.length, 1);
    rows.forEach(([k, v], i) => {
      const y = start + (i + 0.5) * spacing;
      const size = Math.min(45, Math.floor(spacing * 0.63));
      text(k, 114, y + size * 0.35, "500 " + Math.min(37, size) + "px NS", 260, "#384564", "left");
      fitText(v, 966, y + size * 0.35, size, 575, 700, navy, "right");
      if (i < rows.length - 1) line(114, y + spacing / 2, 966, "#bdaf923f");
    });
    if (chart) {
      const peak = Math.max(...periods.map((row) => row.seconds));
      const through = Number(d.cutoff.slice(5, 7));
      const slot = 854 / through;
      text("每月记录工时", 114, 965, "700 30px NS", 360, navy, "left");
      const best = periods.find((row) => row.seconds === peak);
      text(Number(best.month) + " 月  ·  " + humanTime(peak), 963, 965, "600 29px NS", 447, red, "right");
      for (let i = 0; i < through; i++) {
        const x = 113 + (i + 0.5) * slot;
        const sec = periods.find((row) => +row.month === i + 1)?.seconds || 0;
        const height = sec ? Math.max(6, (111 * sec) / peak) : 3;
        const width = Math.min(49, slot * 0.52);
        round(
          x - width / 2,
          1106 - height,
          width,
          height,
          Math.min(7, height / 2),
          sec === peak ? "#ee602b" : sec ? "#2851d3" : "#d2cbb6",
        );
        text(i + 1, x, 1147, "500 25px NS", slot * 0.72, "#435173");
      }
    }
    line(104, 1190, 976, "#bbae91", [14, 12]);
    for (const x of [58, 1022]) {
      c.fillStyle = bg;
      c.beginPath();
      c.arc(x, 1190, 27, 0, Math.PI * 2);
      c.fill();
    }
    const footer = d.rest ? "年度账单" : d.days + " 天  ·  " + d.count + " 条工作记录";
    text(footer, 113, 1298, "700 37px NS", 552, navy, "left");
    fitText(
      d.org ? "写给 " + name : d.phase === "sealed" ? "全年定稿" : "截至 " + dateText(d.cutoff),
      963,
      1298,
      32,
      341,
      500,
      "#435173",
      "right",
    );
  } else {
    bg.addColorStop(0, "#fff7df");
    bg.addColorStop(0.34, "#ffdfa9");
    bg.addColorStop(0.66, "#fff2d6");
    bg.addColorStop(1, "#fffcf2");
    c.fillStyle = bg;
    c.fillRect(0, 0, 1080, 1440);
    for (let x = -56; x < 1150; x += 94) {
      c.fillStyle = (x + 56) % 188 === 0 ? blue : "#e65527";
      c.beginPath();
      c.moveTo(x, 0);
      c.lineTo(x + 61, 0);
      c.lineTo(x + 44, 16);
      c.lineTo(x - 17, 16);
      c.fill();
    }
    text("时序    /    " + d.role + "年度纪念卡", 66, 101, "700 34px NS", 445, navy, "left");
    text(range, 1015, 101, "500 31px NS", 503, navy, "right");
    year(539, 295, 2.4, blue);
    c.save();
    c.strokeStyle = "#ad621487";
    c.lineWidth = 3;
    c.setLineDash([9, 14]);
    c.lineCap = "round";
    c.beginPath();
    c.moveTo(0, 723);
    c.bezierCurveTo(163, 753, 315, 567, 191, 557);
    c.bezierCurveTo(68, 565, 260, 863, 566, 700);
    c.bezierCurveTo(695, 644, 934, 721, 1090, 520);
    c.stroke();
    c.restore();
    for (const [x, y, k] of [
      [246, 482, 25],
      [900, 642, 27],
      [845, 763, 14],
      [143, 802, 17],
      [94, 624, 12],
      [737, 471, 12],
    ])
      star(x, y, k, "#e89e2b");
    const art = refs.letter.querySelector("img");
    if (art.naturalWidth) {
      const w = 501,
        h = (w * art.naturalHeight) / art.naturalWidth;
      c.save();
      c.translate(525, 658);
      c.rotate(-0.089);
      c.shadowColor = "#391a1340";
      c.shadowBlur = 38;
      c.shadowOffsetY = 21;
      c.drawImage(art, -w / 2, -h / 2, w, h);
      c.restore();
    }
    const title = d.rest
      ? "很高兴遇见你"
      : d.org && d.memberCount > 1
        ? "谢谢你和每一位伙伴"
        : "这一年，辛苦了";
    fitText(name + "，" + title + "。", 540, 996, 58, 946, 700);
    const topic = d.gain?.name || d.project?.name || d.workType || d.subject;
    const act = d.gain
      ? "「" + topic + "」  " + d.gain.from + "% → " + d.gain.to + "%"
      : d.org && d.memberCount > 1
        ? d.memberCount + " 位伙伴，一起留下了 " + d.count + " 条工作记录"
        : topic
          ? "「" + topic + "」"
          : d.count + " 条记录，留住了今年的点点滴滴。";
    fitText(d.rest ? d.voice.reply : act, 540, 1086, 41, 929, 500);
    if (!d.rest) fitText(d.days + " 天   ·   " + humanTime(d.total), 540, 1172, 48, 920, 700, blue);
    line(105, 1228, 455, "#cda96c");
    line(625, 1228, 975, "#cda96c");
    star(540, 1228, 26, "#db873b");
    star(491, 1228, 11, "#db873b");
    star(589, 1228, 11, "#db873b");
    const wish = wishFor(d);
    fitText(wish, 540, 1341, 46, 934, 600, blue);
  }
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(Error("生成纪念卡失败"))), "image/png"),
  );
}

// The Action Button owns the sweep and its success state. Only the completed
// pair of PNGs may enter it, and only while the originating view still exists.
function mountSave(host) {
  const snapshot = data;
  let disposed = false,
    dispose,
    prints;
  const current = () => !disposed && !closed && active === 11 && host.isConnected && snapshot === data;
  // Encode after the final scene settles, off the press path. Only closures
  // in this scene retain the blobs. A new edition mounts its own scene.
  const encode = () =>
    (prints ??= Promise.all([
      renderPrint(snapshot),
      snapshot.show.includes(8) && billRows(snapshot).length ? renderPrint(snapshot, true) : null,
    ]));
  const warm = () => {
    if (!current() || prints) return;
    encode().catch(() => {
      prints = null;
    });
  };
  const warmTimer = setTimeout(warm, 1240);
  const prepare = async () => {
    if (!current()) return;
    const button = host.querySelector("button");
    button.dataset.generating = "yes";
    // A warm PNG can be ready before the first paint. Both the export and the
    // live CSS contraction must finish before the SDK may freeze its old frame.
    const merge =
      reduced || document.hidden
        ? null
        : new Promise((resolve) => {
            requestAnimationFrame(() => {
              if (!current()) return resolve();
              const running = button
                .getAnimations({ subtree: true })
                .filter(
                  (a) => a.transitionProperty === "width" || a.transitionProperty === "padding-right",
                );
              resolve(Promise.allSettled(running.map((a) => a.finished)));
            });
          });
    const [[main, stub]] = await Promise.all([encode(), merge]);
    if (current()) return { main, stub, button };
  };
  const reveal = (result, native) => {
    if (!result || !current()) return;
    const { main, stub, button } = result;
    const open = () => {
      delete button.dataset.generating;
      if (current() && !el("preview").open) return showCard(snapshot, main, stub, button, native);
    };
    if (!native && !reduced) {
      // Draw each visible part slightly towards the pressed button. The ring
      // starts at that exact point and reveals the decoded pair behind it.
      const rect = button.getBoundingClientRect();
      const at = performance.now();
      const nodes = all(".eyeline,.inkYear>*,.titleLine,.answer,.cutout,.again", host.closest(".scene"));
      for (const node of nodes) {
        const b = node.getBoundingClientRect(),
          x = rect.x + rect.width / 2 - b.x - b.width / 2,
          y = rect.y + rect.height / 2 - b.y - b.height / 2;
        node.animate(
          [
            { translate: "0 0", composite: "add" },
            {
              translate: (x * 0.045) / fit + "px " + (y * 0.045) / fit + "px",
              offset: 0.34,
              composite: "add",
            },
            { translate: "0 0", composite: "add" },
          ],
          { duration: 545, easing: "cubic-bezier(.36,0,.3,1)" },
        );
      }
      const begin = (t) => {
        if (!current()) return;
        if (t - at < 184 && !document.hidden) requestAnimationFrame(begin);
        else open();
      };
      requestAnimationFrame(begin);
    } else return open();
  };
  function failed() {
    if (!current()) return;
    prints = null;
    delete host.querySelector("button").dataset.generating;
    el("sr").textContent = "生成纪念卡失败，请再试一次。";
    if (pendingEdition) refresh(pendingEdition);
    else if (needsLayout) fitActiveScene();
  }
  if (window.YearGlass) dispose = YearGlass.action(host, prepare, reveal, failed);
  else
    host.querySelector("button").onclick = () => {
      if (!el("save").dataset.generating)
        prepare()
          .then((r) => reveal(r, false))
          .catch(failed);
    };
  return () => {
    disposed = true;
    clearTimeout(warmTimer);
    prints = null;
    dispose?.();
  };
}
function ringReveal(dialog, button) {
  const r = button.getBoundingClientRect(),
    x = r.x + r.width / 2,
    y = r.y + r.height / 2;
  const end = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y)) + 98;
  const ring = document.createElement("canvas");
  ring.className = "saveWave";
  ring.setAttribute("aria-hidden", "true");
  const scale = Math.min(1.5, devicePixelRatio || 1);
  ring.width = Math.ceil(innerWidth * scale);
  ring.height = Math.ceil(innerHeight * scale);
  dialog.append(ring);
  const c = ring.getContext("2d");
  c.scale(scale, scale);
  const start = performance.now(),
    initial = r.height / 2;
  const width = clamp(end * 0.16, 72, 176);
  let raf;
  // One clock for refraction, the bright leading edge and the clipped view.
  // Independent compositor scale animations can lag the clip by a frame.
  function draw(now) {
    const t = clamp((now - start) / 735);
    if (t >= 1 || !dialog.open) {
      stop();
      return;
    }
    const p = 1 - (1 - t) ** 2.36,
      radius = initial + p * (end + width - initial);
    const rim = Math.min(radius * 0.74, width);
    dialog.style.clipPath = `circle(${radius}px at ${x}px ${y}px)`;
    c.clearRect(0, 0, innerWidth, innerHeight);
    const color = c.createRadialGradient(x, y, radius - rim, x, y, radius);
    for (const [offset, hex] of [
      [0, "#584aff00"],
      [0.33, "#00964654"],
      [0.62, "#35ba00af"],
      [0.81, "#8ceb5ad1"],
      [0.926, "#c4ff78ea"],
      [0.963, "#fff"],
      [1, "#bcff7b44"],
    ])
      color.addColorStop(offset, hex);
    c.fillStyle = color;
    c.fillRect(0, 0, innerWidth, innerHeight);
    c.fillStyle = "#fcfaffd4";
    for (let i = 0; i < 74; i++) {
      const a = i * 2.39996,
        s = radius - rim * (0.17 + (0.67 * ((i * 17) % 37)) / 37);
      c.beginPath();
      c.arc(x + Math.cos(a) * s, y + Math.sin(a) * s, 0.5 + (i % 4) * 0.35, 0, 2 * Math.PI);
      c.fill();
    }
    raf = requestAnimationFrame(draw);
  }
  function stop() {
    cancelAnimationFrame(raf);
    dialog.style.clipPath = "";
    ring.remove();
  }
  draw(start);
  return stop;
}
// React Bits Carousel, tilt projection and release dynamics. David Haz (2026),
// see media/lic.react-bits. This deck never loops or advances on its own.
function projectPrint(node, width, angle, travel, depth, camera) {
  // Some 2D browser ports accept rotateY but discard the parent's perspective.
  // Sample the same physical card plane into strips on those ports only.
  const cos = Math.cos(angle),
    sin = Math.sin(angle);
  const at = (x) => {
    const k = camera / (camera + depth + x * sin);
    return [(travel + x * cos) * k, k];
  };
  const [left, l] = at(-width / 2),
    [right, r] = at(width / 2);
  const span = Math.max(0.1, right - left);
  node.style.transform = `translateX(${(left + right) / 2}px) scaleX(${span / width})`;
  const img = node.querySelector("img");
  if (Math.abs(angle) < 0.002 || !img.complete || !img.naturalWidth) {
    node.removeAttribute("data-projection");
    node.style.clipPath = "";
    return;
  }
  const surface = node.querySelector("canvas");
  node.setAttribute("data-projection", "");
  const a = (1 - l) * 50,
    b = (1 - r) * 50;
  node.style.clipPath = `polygon(0 ${a}%,100% ${b}%,100% ${100 - b}%,0 ${100 - a}%)`;
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const W = Math.round(width * dpr),
    H = Math.round(((width * 4) / 3) * dpr);
  if (surface.width !== W || surface.height !== H) {
    surface.width = W;
    surface.height = H;
  }
  const ctx = surface.getContext("2d");
  ctx.clearRect(0, 0, W, H);
  const cols = Math.ceil(W / 3);
  let prev = 0;
  for (let j = 1; j <= cols; j++) {
    const [x, k] = at((j / cols - 0.5) * width);
    const next = ((x - left) * W) / span;
    ctx.drawImage(
      img,
      (img.naturalWidth * (j - 1)) / cols,
      0,
      img.naturalWidth / cols,
      img.naturalHeight,
      prev,
      ((1 - k) * H) / 2,
      next - prev + 0.85,
      H * k,
    );
    prev = next;
  }
}
function carousel(deck, count, initial, select, signal) {
  const slides = all(".cardSlide", deck);
  let pos = initial,
    goal = initial,
    velocity = 0,
    raf = 0,
    then,
    drag,
    wheel;
  const unit = () => deck.clientWidth + Math.min(16, deck.clientWidth * 0.045);
  // Lay the near edge of the tilted print just inside the available viewport.
  // Its far edge must clear the face of the centre print. Solve the perspective
  // for those two constraints, so that neither card ever disappears on a phone.
  let projection,
    flat = false;
  const measure = () => {
    const width = deck.clientWidth,
      span = unit();
    const room = Math.max(18, Math.min(innerWidth / 2 - 6 - width / 2, span - width / 2));
    const outer = width / 2 + room;
    const inner = width / 2 + clamp(room * 0.31, 8, width * 0.18);
    const yaw = (88.5 * Math.PI) / 180;
    const half = width * 0.5;
    const perspective =
      (width * Math.sin(yaw) * inner) / Math.max(1, outer - width * Math.cos(yaw) - inner);
    projection = {
      width,
      span,
      yaw,
      park: outer - half * Math.cos(yaw),
      camera: perspective,
      side: outer - inner,
    };
    deck.style.perspective = perspective + "px";
  };
  const render = () => {
    const { width, span, yaw, park } = projection;
    slides.forEach((node, i) => {
      const d = i - pos,
        sign = Math.sign(d),
        u = Math.min(1, Math.abs(d));
      const angle = -sign * yaw * u;
      const depth = (Math.abs(Math.sin(angle)) * width) / 2;
      const travel = d * span + sign * (park - span) * u * u * u;
      // Tab panels are normally hidden on deselection. Leave the second
      // print parked edge-on, clickable, and out of the keyboard focus order.
      if (node.hidden) node.hidden = false;
      if (node.inert) node.inert = false;
      const adjacent = i !== goal;
      node.toggleAttribute("data-adjacent", adjacent);
      node.setAttribute("aria-hidden", String(adjacent));
      node.tabIndex = adjacent ? -1 : 0;
      if (flat) projectPrint(node, width, angle, travel, depth, projection.camera);
      else node.style.transform = `translate3d(${travel}px,0,${-depth}px) rotateY(${angle}rad)`;
      node.style.zIndex = String(10 - Math.round(u * 2));
      node.style.setProperty("--shade", u * 0.22);
    });
    deck.style.setProperty("--at", clamp(pos));
  };
  const step = (now) => {
    raf = 0;
    let dt = Math.min(0.05, (now - then) / 1000);
    then = now;
    if (reduced) {
      pos = goal;
      velocity = 0;
    } else
      while (dt > 0) {
        const h = Math.min(dt, 1 / 240);
        velocity += (150 * (goal - pos) - 24 * velocity) * h;
        pos += velocity * h;
        dt -= h;
      }
    if (Math.abs(goal - pos) < 0.0004 && Math.abs(velocity) < 0.004) {
      pos = goal;
      velocity = 0;
    } else raf = requestAnimationFrame(step);
    render();
  };
  function stop() {
    cancelAnimationFrame(raf);
    raf = 0;
    clearTimeout(wheel);
  }
  function go(to) {
    stop();
    drag = null;
    goal = clamp(to, 0, count - 1);
    select(goal);
    then = performance.now();
    step(then);
  }
  const on = (event, fn, opts = {}) => deck.addEventListener(event, fn, { ...opts, signal });
  const damp = (v) =>
    v < 0 ? -0.3 * (1 - Math.exp(v / 0.55)) : v > 1 ? 1 + 0.3 * (1 - Math.exp((1 - v) / 0.55)) : v;
  if (count > 1) {
    on("pointerdown", (e) => {
      if (!e.isPrimary || e.button !== 0) return;
      const hit = slides.indexOf(e.target.closest(".cardSlide"));
      stop();
      drag = {
        hit,
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        start: pos,
        from: goal,
        samples: [[e.timeStamp, e.clientX]],
      };
      deck.setPointerCapture(e.pointerId);
    });
    on("pointermove", (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      const dx = drag.x - e.clientX;
      if (!drag.moved && (Math.abs(dx) < 5 || Math.abs(e.clientY - drag.y) > Math.abs(dx))) return;
      drag.moved = true;
      velocity = 0;
      pos = damp(drag.start + dx / unit());
      drag.samples.push([e.timeStamp, e.clientX]);
      if (drag.samples.length > 8) drag.samples.shift();
      if (!reduced) render();
    });
    function end(e) {
      if (!drag || drag.id !== e.pointerId) return;
      const { hit, moved, from, samples } = drag;
      if (e.type !== "pointerup") return go(from);
      if (!moved) return go(hit < 0 ? from : hit);
      const [t, x] = samples.find(([t]) => e.timeStamp - t < 90) || [e.timeStamp, e.clientX];
      const v = clamp(((x - e.clientX) * 1000) / Math.max(16, e.timeStamp - t) / unit(), -12, 12);
      let target = Math.round(pos + v * 0.2);
      if (target === from) {
        if (Math.abs(v) > 0.8) target += Math.sign(v);
        else if (Math.abs(pos - from) > 0.18) target += Math.sign(pos - from);
      }
      velocity = pos >= 0 && pos <= 1 ? v : 0;
      go(target);
    }
    on("pointerup", end);
    on("pointercancel", end);
    on("lostpointercapture", end);
    on(
      "wheel",
      (e) => {
        if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || e.ctrlKey) return;
        e.preventDefault();
        stop();
        velocity = 0;
        pos = clamp(pos + e.deltaX / unit(), -0.15, 1.15);
        if (!reduced) render();
        wheel = setTimeout(() => go(Math.round(pos)), 120);
      },
      { passive: false },
    );
    el("preview").addEventListener(
      "keydown",
      (e) => {
        if (e.target.closest('[role="tablist"]') || e.altKey || e.metaKey || e.ctrlKey) return;
        const jump = { ArrowRight: 1, ArrowLeft: 0, Home: 0, End: 1 }[e.key];
        if (jump !== undefined) {
          e.preventDefault();
          go(jump);
        }
      },
      { signal },
    );
  }
  const layout = () => {
    measure();
    render();
  };
  const resize = new ResizeObserver(layout);
  resize.observe(deck);
  window.addEventListener("resize", layout, { signal });
  signal.addEventListener(
    "abort",
    () => {
      stop();
      resize.disconnect();
    },
    { once: true },
  );
  layout();
  if (count > 1 && slides[1 - initial].getBoundingClientRect().width < projection.side * 0.7) {
    flat = true;
    for (const node of slides) {
      const canvas = document.createElement("canvas");
      canvas.setAttribute("aria-hidden", "true");
      node.append(canvas);
      node.querySelector("img").addEventListener("load", render, { signal, once: true });
    }
    render();
  }
  return go;
}
function showCard(d, main, stub, button, native) {
  const dialog = el("preview"),
    holder = dialog.querySelector(".cardPair"),
    download = dialog.querySelector("a");
  const events = new AbortController();
  const cards = [main, stub].filter(Boolean).map((blob, i) => ({
    url: URL.createObjectURL(blob),
    label: i ? "账单存根" : "年度纪念卡",
    alt: i ? "可保存的年度账单存根" : "可保存的年度纪念卡",
    filename: "时序-" + d.year + (i ? "账单存根" : "纪念卡") + ".png",
  }));
  let picker, reveal, go, activeCard;
  function select(i) {
    if (i === activeCard) return;
    activeCard = i;
    download.href = cards[i].url;
    download.download = cards[i].filename;
    picker?.render(i);
    dialog.dataset.card = String(i);
  }
  dialog.addEventListener(
    "close",
    () => {
      mixChapter(620);
      events.abort();
      reveal?.();
      picker?.dispose();
      holder.replaceChildren();
      for (const card of cards) URL.revokeObjectURL(card.url);
      download.removeAttribute("href");
      if (pendingEdition) refresh(pendingEdition);
      if (needsLayout) fitActiveScene();
      if (active === 11) tracks.lastElementChild?.querySelector("#save")?.focus({ preventScroll: true });
    },
    { once: true },
  );
  dialog.toggleAttribute("data-pair", !!stub);
  dialog.showModal();
  mixChapter(520);
  if (stub && window.YearGlass) picker = YearGlass.passes(holder, cards, (i) => go(i));
  else {
    const deck = document.createElement("div");
    deck.className = "cardDeck";
    const label = document.createElement("div");
    label.className = "passPicker";
    holder.append(deck, label);
    for (const [i, card] of cards.entries()) {
      const slide = document.createElement("div"),
        img = new Image();
      slide.className = "cardSlide";
      img.src = card.url;
      img.alt = card.alt;
      img.draggable = false;
      slide.append(img);
      deck.append(slide);
      if (stub) {
        const tab = document.createElement("button");
        tab.textContent = card.label;
        tab.onclick = () => go(i);
        label.append(tab);
      } else label.textContent = card.label;
    }
  }
  const deck = holder.querySelector(".cardDeck");
  go = carousel(deck, cards.length, 0, select, events.signal);
  select(0);
  if (!native && !reduced) reveal = ringReveal(dialog, button);
  if (native) return Promise.all(all(".cardSlide img", holder).map((img) => img.decode().catch(() => {})));
}
$("#preview .x").onclick = () => el("preview").close();
el("preview").addEventListener("click", (e) => {
  if (e.target === el("preview")) el("preview").close();
});
