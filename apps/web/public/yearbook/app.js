let dialCapture = false;
function setupDial(sc) {
  const cv = sc.querySelector(".dial canvas"),
    ct = cv.getContext("2d"),
    w = 452,
    g = ct,
    s = data.hour,
    m = Math.max(1, ...s),
    r = sc.querySelector(".readout"),
    stamp = sc.querySelector(".dialstamp");
  let mark = data.focus,
    last = -1,
    hold = false,
    start = null,
    progress = 0;
  cv.width = cv.height = 904;
  g.scale(2, 2);
  g.translate(226, 226);
  function show() {
    if (last === mark) return;
    last = mark;
    r.innerHTML =
      (s[mark] >= 3600
        ? Math.floor(s[mark] / 3600) + "<small>时</small>"
        : "") +
      (Math.floor((s[mark] % 3600) / 60)
        ? Math.floor((s[mark] % 3600) / 60) + "<small>分</small>"
        : "") +
      (s[mark] < 60 ? s[mark] + "<small>秒</small>" : "");
    stamp.textContent = pad(mark) + ":00 – " + pad((mark + 1) % 24) + ":00";
  }
  function render(t) {
    progress = clamp((t - 130) / 1160);
    const p = cubic(progress);
    show();
    g.clearRect(-226, -226, w, w);
    g.save();
    g.rotate(-Math.PI * (1 - p) * 0.48);
    g.lineCap = "round";
    for (let i = 0; i < 3; i++) {
      g.beginPath();
      g.strokeStyle = "rgba(235,246,255," + [0.21, 0.12, 0.27][i] + ")";
      g.lineWidth = 1;
      g.arc(0, 0, [105, 146, 189][i], 0, 6.29 * p);
      g.stroke();
    }
    for (let i = 0; i < 120; i++) {
      const u = i / 120;
      g.save();
      g.rotate(u * Math.PI * 2);
      g.beginPath();
      g.moveTo(0, -191);
      g.lineTo(0, -(i % 5 ? 194 : 202));
      g.lineWidth = i % 5 ? 1.3 : 2.3;
      g.strokeStyle = i % 5 ? "#e3f4ff77" : "#ffffffeb";
      g.stroke();
      g.restore();
    }
    for (let i = 0; i < 24; i++) {
      let a = (i / 24) * Math.PI * 2;
      g.save();
      g.rotate(a);
      const end =
        110 + (s[i] / m) * 70 * smooth(i * 0.018, 0.53 + i * 0.018, progress);
      g.strokeStyle =
        i === mark
          ? "#ffe177"
          : i === data.focus
            ? "#ffd49b"
            : s[i]
              ? "#efefff"
              : "#ffffff44";
      g.lineWidth = i === mark ? 14 : 9;
      g.globalAlpha = i === mark ? 1 : 0.42 + (s[i] / m) * 0.52;
      if (i === mark) {
        g.shadowBlur = 26;
        g.shadowColor = "#ffd72dad";
      }
      g.beginPath();
      g.moveTo(0, -110);
      g.lineTo(0, -end);
      if (s[i] > 0) g.stroke();
      g.restore();
      if (i % 3 === 0) {
        g.save();
        g.translate(214 * Math.sin(a), -214 * Math.cos(a));
        g.rotate(Math.PI * (1 - p) * 0.48);
        g.font = "18px Run, sans-serif";
        g.fillStyle = "#fffbe9";
        g.textAlign = "center";
        g.textBaseline = "middle";
        g.fillText(pad(i), 0, 0);
        g.restore();
      }
    }
    g.restore();
  }
  function pointer(e, first = false) {
    const b = cv.getBoundingClientRect(),
      x = e.clientX - b.x - b.width / 2,
      y = e.clientY - b.y - b.height / 2,
      dist = Math.hypot(x, y) / b.width;
    if (first && (dist < 0.225 || dist > 0.52)) return;
    const pos =
      ((Math.round((Math.atan2(x, -y) * 12) / Math.PI) % 24) + 24) % 24;
    const gap = (h) => Math.min(Math.abs(h - pos), 24 - Math.abs(h - pos));
    mark =
      s
        .map((v, i) => ({ v, i }))
        .filter((x) => x.v)
        .sort((a, b) => gap(a.i) - gap(b.i))[0]?.i ?? data.focus;
    render(130 + progress * 1160);
    return true;
  }
  cv.onpointerdown = (e) => {
    if (!pointer(e, true)) return;
    hold = dialCapture = true;
    cv.setPointerCapture(e.pointerId);
    start = [e.clientX, e.clientY];
    e.stopPropagation();
  };
  cv.onpointermove = (e) => {
    if (!hold) return;
    pointer(e);
    e.stopPropagation();
  };
  cv.onpointerup = (e) => {
    if (!hold) return;
    hold = dialCapture = false;
    e.stopPropagation();
    const dy = e.clientY - start[1],
      dx = e.clientX - start[0];
    if (Math.abs(dy) > 65 && Math.abs(dy) > 2.35 * Math.abs(dx))
      page(dy < 0 ? 1 : -1);
  };
  cv.onpointercancel = () => {
    hold = dialCapture = false;
  };
  return { render };
}
let releaseControl;
function artStep(n, initial = false) {
  const prev = active,
    position = order.indexOf(n) + 1,
    dir = order.indexOf(prev) < position - 1 ? 1 : -1,
    instant = initial || reduced || !n;
  if (n < 0 || n > 10 || closed) return;
  releaseControl?.();
  releaseControl = null;
  if (motion) {
    motion.pause();
    motion = null;
  }
  subFX.splice(0).forEach((a) => a.cancel());
  dialController = null;
  dialCapture = false;
  const prevScene = tracks.lastElementChild;
  for (let node of [...tracks.children]) if (node !== prevScene) node.remove();
  if (prevScene) {
    prevScene.setAttribute("aria-hidden", "true");
    if (!instant) {
      prevScene.inert = true;
      const a = anim(
        prevScene,
        [
          { opacity: 1, transform: "translate3d(0,0,0)" },
          {
            opacity: 0,
            transform:
              "translate3d(" +
              [0, 0, -12, 22, 0, -15, 35, 8, 16, 0, 0][n] * dir +
              "px," +
              -dir * 54 +
              "px,0) scale(" +
              (n % 2 ? 0.92 : 1.08) +
              ") rotate(" +
              [0, 1, 0, -3, 3, 0, -3, 1, 4, 2, 1][n] * dir +
              "deg)",
          },
        ],
        295,
        0,
        "cubic-bezier(.4,.1,.65,1)",
      );
      if (a) a.onfinish = () => prevScene.remove();
      else prevScene.remove();
    } else prevScene.remove();
  }
  active = n;
  view.dataset.n = n;
  document.body.classList.toggle("open", n > 0);
  size(n);
  const nextScene = order[position];
  if (n && nextScene)
    for (const id of Object.keys(layout[nextScene]))
      if (layoutAt(nextScene, id)) loadPicture(id);
  el("bridge").replaceChildren();
  let fs = [atmosphere(n, instant, dir), ...animateProps(n, prev, instant)];
  const cross = connect(n, prev, dir, instant);
  if (cross) fs.push(cross);
  if (n) {
    const sc = document.createElement("article");
    sc.className = "scene";
    sc.innerHTML = list[n - 1].html;
    tracks.append(sc);
    polish(sc, n, data);
    fs.push(...incoming(sc, n, dir, instant));
    el("sr").textContent =
      "第 " +
      position +
      " 幕，" +
      list[n - 1].title +
      "。" +
      list[n - 1].html.replace(/<[^>]*>/g, " ");
    interactions(sc, n, data);
    if (n === 4) sc.querySelector(".findDay").onclick = browseDays;
    if (n === 8) tearBill(sc, instant);
    if (order[position] === 10 && !reduced) primePaper();
    if (n === 10) {
      const slot = sc.querySelector(".saveHost");
      if (window.YearGlass)
        releaseControl = YearGlass.action(slot, prepareCard);
      else el("save").onclick = prepareCard;
      el("again").onclick = () => artStep(1);
    }
  }
  el("idx").textContent = pad(position);
  all("#meter i").forEach((b, i) => {
    b.className = i + 1 === position ? "now" : i < position ? "seen" : "";
  });
  el("prev").disabled = n <= 1;
  el("next").disabled = n === 10;
  el("hint").style.visibility = n === 10 ? "hidden" : "visible";
  el("hint").firstChild.textContent = wide ? "滚动继续" : "上滑继续";
  let token = ++seq,
    clock = { ms: 0 };
  const render = (ms) => {
    if (token === seq) fs.forEach((f) => f(ms));
  };
  if (instant) {
    render(2600);
    return;
  }
  motion = anime
    .createTimeline({
      autoplay: false,
      onUpdate: () => render(clock.ms),
      onComplete: () => render(2600),
    })
    .add(
      clock,
      { ms: 1980, duration: dir < 0 ? 925 : 1630, ease: "linear" },
      0,
    );
  motion.play();
}
function invite() {
  closed = false;
  entry.reset();
  artStep(0, true);
  entry.mount();
  if (!reduced) {
    anim(
      view,
      [
        { transform: "translate(-50%, -46%) scale(.93)", opacity: 0.25 },
        { transform: "translate(-50%, -50%) scale(1)", opacity: 1 },
      ],
      480,
    );
    Object.keys(layout[0]).forEach((id, i) =>
      anim(
        refs[id].inner,
        [
          {
            transform: "rotate(-14deg) translateY(50px) scale(.6)",
            opacity: 0,
          },
          { transform: "none", opacity: 1 },
        ],
        705,
        55 + i * 98,
      ),
    );
  }
}
let music = el("music"),
  wants = true;
function status() {
  el("sound").setAttribute("aria-pressed", String(!music.paused));
  el("sound").setAttribute(
    "aria-label",
    music.paused ? "播放音乐" : "关闭音乐",
  );
}
let fadeId;
function play(opening = false) {
  if (!wants || (!opening && !active) || closed || document.hidden) return;
  if (!music.paused) return;
  music.volume = 0.12;
  music
    .play()
    .then(() => {
      status();
      cancelAnimationFrame(fadeId);
      const now = performance.now();
      const fade = (t) => {
        if (music.paused) return;
        const p = clamp((t - now) / 620);
        music.volume = 0.12 + 0.66 * smooth(0, 1, p);
        if (p < 1) fadeId = requestAnimationFrame(fade);
      };
      fadeId = requestAnimationFrame(fade);
    })
    .catch(status);
}
function end() {
  closed = true;
  seq++;
  motion?.pause();
  music.pause();
  music.currentTime = 0;
  status();
  Object.values(idle).forEach((a) => a.cancel());
  entry.reset();
  releaseControl?.();
  rewindPaper();
  gesture = null;
  window.parent.postMessage({ type: "annual:exit" }, location.origin);
}
el("switch").onclick = () => {
  if (!active && data.canSwitch)
    window.parent.postMessage({ type: "annual:scope" }, location.origin);
};
el("close").onclick = end;
el("later").onclick = end;
const entry = glassEntry(el("start"), (ox, oy) => {
  const box = view.getBoundingClientRect();
  window.inviteScale = fit;
  artStep(1);
  setTimeout(() => {
    if (!closed)
      window.parent.postMessage({ type: "annual:reading" }, location.origin);
  }, 840);
  if (pendingEdition) {
    const payload = pendingEdition;
    pendingEdition = null;
    refresh(payload);
  }
  play();
  const x = innerWidth / 2 - box.width / 2,
    y = innerHeight / 2 - box.height / 2;
  anim(
    view,
    [
      { clipPath: "inset(" + y + "px " + x + "px round 30px)" },
      { clipPath: "inset(0px 0px round 0px)" },
    ],
    835,
    0,
    "cubic-bezier(.23,.76,.15,1)",
  );
  const wash = document.createElement("i");
  wash.className = "openWave";
  view.append(wash);
  const z = Math.hypot(innerWidth, innerHeight);
  if (!reduced) {
    wash.style.left = ox + "px";
    wash.style.top = oy + "px";
    const a = wash.animate(
      [
        { opacity: 0.9, transform: "translate(-50%,-50%) scale(.3)" },
        { opacity: 0.22, offset: 0.56 },
        { opacity: 0, transform: "translate(-50%,-50%) scale(" + z / 30 + ")" },
      ],
      { duration: 920, easing: "cubic-bezier(.2,.64,.25,1)" },
    );
    a.finished.then(
      () => wash.remove(),
      () => wash.remove(),
    );
  } else wash.remove();
  view.tabIndex = -1;
  view.focus({ preventScroll: true });
});
el("sound").onclick = () => {
  wants = music.paused;
  if (wants) play();
  else {
    music.pause();
    status();
  }
};
document.addEventListener("visibilitychange", () => {
  if (document.hidden) music.pause();
  else play();
  status();
});
function page(step) {
  if (el("preview").open || el("daybook").open || !active || closed) return;
  if (turning) {
    rewindPaper();
    if (step > 0) artStep(10);
    return;
  }
  const next = order[order.indexOf(active) + step];
  if (next === 10 && !reduced && step > 0) return turnYear();
  if (next) artStep(next);
}
el("next").onclick = el("hint").onclick = () => page(1);
el("prev").onclick = () => page(-1);
let wheelTime = 0,
  wheelStart = 0,
  energy = 0,
  polarity = 0,
  gesture = null;
view.addEventListener(
  "wheel",
  (e) => {
    if (
      !active ||
      el("preview").open ||
      e.ctrlKey ||
      e.target.closest(".settled")
    )
      return;
    e.preventDefault();
    const now = performance.now(),
      dy = e.deltaY * (e.deltaMode === 1 ? 24 : e.deltaMode === 2 ? 300 : 1),
      d = Math.sign(dy);
    if (Math.abs(dy) < 0.4 || Math.abs(e.deltaX) > Math.abs(dy)) return;
    const gap = now - wheelTime;
    wheelTime = now;
    if (gap > 143 || polarity !== d) energy = 0;
    if (
      d === polarity &&
      ((now - wheelStart < 425 && gap < 180) ||
        (energy === Infinity && gap < 122))
    )
      return;
    polarity = d;
    energy += Math.abs(dy);
    if (energy >= 19) {
      energy = Infinity;
      wheelStart = now;
      page(d);
    }
  },
  { passive: false },
);
view.addEventListener("pointerdown", (e) => {
  if (
    !active ||
    !e.isPrimary ||
    e.button !== 0 ||
    e.target.closest("header,footer,.actions,a,.settled") ||
    dialCapture
  )
    return;
  gesture = {
    x: e.clientX,
    y: e.clientY,
    t: performance.now(),
    id: e.pointerId,
  };
  (e.target.closest("button") || view).setPointerCapture(e.pointerId);
});
view.addEventListener("pointermove", (e) => {
  if (!gesture || e.pointerId !== gesture.id) return;
  const dy = e.clientY - gesture.y;
  if (Math.abs(dy) > 7) {
    if (!view.hasPointerCapture(e.pointerId))
      view.setPointerCapture(e.pointerId);
    if (reduced) return;
    el("stage").style.translate =
      "0 " + Math.sign(dy) * Math.min(20, Math.abs(dy) * 0.145) + "px";
    el("stage").style.transition = "none";
  }
});
function dropGesture() {
  gesture = null;
  stage.style.transition = "translate .35s cubic-bezier(.2,.9,.27,1.22)";
  stage.style.translate = "0 0";
}
view.addEventListener("pointerup", (e) => {
  if (!gesture || e.pointerId !== gesture.id) return;
  const dy = e.clientY - gesture.y,
    dx = e.clientX - gesture.x,
    dt = performance.now() - gesture.t;
  dropGesture();
  if (Math.abs(dy) > Math.abs(dx) * 1.15 && Math.abs(dy) > (dt < 300 ? 20 : 34))
    page(dy < 0 ? 1 : -1);
});
view.addEventListener("pointercancel", dropGesture);
document.addEventListener("keydown", (e) => {
  if (
    el("daybook").open ||
    el("preview").open ||
    closed ||
    e.metaKey ||
    e.ctrlKey ||
    e.altKey
  )
    return;
  if (e.key === "Escape") {
    end();
    return;
  }
  if (!active) {
    if (e.key === "Enter" && e.target.tagName !== "BUTTON") entry.commit();
    return;
  }
  if (e.code === "Space" && document.activeElement?.matches("button")) return;
  if (["PageDown", "ArrowDown", "ArrowRight", " "].includes(e.key)) {
    e.preventDefault();
    if (!e.repeat) page(1);
  }
  if (["PageUp", "ArrowUp", "ArrowLeft"].includes(e.key)) {
    e.preventDefault();
    if (!e.repeat) page(-1);
  }
});
let resizeId;
addEventListener("resize", () => {
  clearTimeout(resizeId);
  resizeId = setTimeout(() => {
    if (data && !closed) artStep(active, true);
  }, 96);
});
quiet.addEventListener?.("change", () => {
  reduced = quiet.matches;
  if (reduced && turning) {
    rewindPaper();
    artStep(10, true);
  } else if (data && !closed) artStep(active, true);
});
// 纪念卡从允许公开的文字和无业务数据的物件重新绘制，不读取上一幕 DOM。
async function prepareCard() {
  const b = el("save"),
    current = () =>
      b?.isConnected && active === 10 && !closed && el("save") === b;
  if (!current() || el("preview").open || b.dataset.generating) return;
  b.dataset.generating = "yes";
  try {
    const [blob] = await Promise.all([
      saveCard(),
      new Promise((r) => setTimeout(r, reduced ? 0 : 540)),
    ]);
    if (!current() || !blob) return;
    setTimeout(
      () => {
        if (current() && !el("preview").open) showCard(blob);
      },
      reduced ? 0 : 435,
    );
  } finally {
    delete b.dataset.generating;
  }
}
async function saveCard() {
  await Promise.all(["lily", "plane", "key"].map(loadPicture));
  await document.fonts.load("159px Qing");
  await document.fonts.ready;
  if (closed || active !== 10) return;
  const cv = document.createElement("canvas");
  cv.width = 1080;
  cv.height = 1440;
  const c = cv.getContext("2d");
  let g = c.createLinearGradient(10, 0, 1060, 1340);
  g.addColorStop(0, "#0b1457");
  g.addColorStop(0.62, "#1549fa");
  g.addColorStop(1, "#7acfff");
  c.fillStyle = g;
  c.fillRect(0, 0, 1080, 1440);
  function put(str, x, y, font, color = "#fff8e5") {
    c.fillStyle = color;
    c.font = font;
    c.fillText(str, x, y, 960);
  }
  function cut(n, x, y, w, a) {
    let p = refs[n].querySelector("img"),
      h = (w * p.naturalHeight) / p.naturalWidth;
    c.save();
    c.translate(x, y);
    c.rotate(a);
    c.shadowColor = "#08153738";
    c.shadowBlur = 42;
    c.shadowOffsetY = 24;
    c.drawImage(p, -w / 2, -h / 2, w, h);
    c.restore();
  }
  put("时序     /     年度纪念卡", 72, 106, "700 33px NS");
  put(String(data.year), 57, 488, "510px Run");
  cut("lily", 679, 761, 704, -0.16);
  cut("plane", 220, 758, 387, 0.1);
  cut("key", 864, 1083, 257, 0.07);
  put(data.rest ? "新年快乐" : data.motif[0], 67, 1200, "159px Qing");
  put(
    data.voice.key === "regular" && data.subject
      ? data.motif[2]
      : data.voice.wish,
    80,
    1310,
    "700 43px NS",
  );
  el("preview").querySelector("a").download =
    "时序-" + data.year + "纪念卡.png";
  return new Promise((resolve, reject) =>
    cv.toBlob(
      (value) => (value ? resolve(value) : reject(new Error("无法生成纪念卡"))),
      "image/png",
    ),
  );
}
function showCard(blob) {
  const dlg = el("preview");
  const src = URL.createObjectURL(blob);
  dlg.addEventListener(
    "close",
    () => {
      URL.revokeObjectURL(src);
      dlg.querySelector("a").removeAttribute("href");
      dlg.querySelector("img").removeAttribute("src");
    },
    { once: true },
  );
  dlg.querySelector("img").src = src;
  dlg.querySelector("a").href = src;
  dlg.showModal();
}
$("#preview button").onclick = () => el("preview").close();
el("preview").addEventListener("click", (e) => {
  if (e.target === el("preview")) el("preview").close();
});

let pendingEdition;
const fields = [];
const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
while (walker.nextNode()) {
  const node = walker.currentNode;
  if (
    !["SCRIPT", "STYLE"].includes(node.parentNode?.nodeName) &&
    node.nodeValue.includes("{{")
  )
    fields.push([node, node.nodeValue]);
}
function refresh(payload) {
  const firstLoad = !data,
    old = active;
  if (
    !payload ||
    !Array.isArray(payload.show) ||
    !payload.show.includes(1) ||
    !payload.show.includes(10)
  )
    return;
  if (!firstLoad && JSON.stringify(data) === JSON.stringify(payload)) return;
  // An already generated privacy card stays available while the live source changes.
  if (!firstLoad && !active && el("start").matches(".dragging,.confirming")) {
    pendingEdition = payload;
    return;
  }
  pendingEdition = null;
  data = payload;
  if (el("daybook").open) {
    if (!data.moment || !data.calendar.length) el("daybook").close();
    else refreshDay?.();
  }
  O = data.org;
  order = data.show;
  list = narrate(data);
  const message = data.voice.invite;
  const vals = {
    first: data.name,
    role: data.role,
    year: data.year,
    entry: O ? "团队年度报告到了" : "你的年度报告到了",
    head: message,
    edition: data.phase === "sealed" ? "全年定稿" : "实时更新",
    expires: data.expiry || "",
    cutoff: data.cutoff.replace(/-/, " 年 ").replace(/-/, " 月 ") + " 日",
  };
  for (const [node, template] of fields)
    node.nodeValue = template.replace(
      /\{\{(\w+)\}\}/g,
      (_, k) => vals[k] || "",
    );
  el("switch").hidden = !data.canSwitch;
  el("switch").textContent = O ? "看个人版" : "看团队版";
  view.setAttribute("aria-label", "时序 " + data.year + data.role + "年度报告");
  el("invite").setAttribute("aria-label", data.role + "年度报告已生成");
  document.title = "时序 · " + data.year + " " + data.role + "年度报告";
  el("length").textContent = pad(order.length);
  el("meter").innerHTML = "<i></i>".repeat(order.length);
  view.classList.toggle("org", O);
  view.classList.toggle("solo", !O);
  if (firstLoad) {
    attach();
    document.body.classList.add("ready");
    invite();
    status();
    el("start").querySelector("input,button")?.focus({ preventScroll: true });
  } else if (!closed) {
    artStep(old === 0 ? 0 : order.includes(old) ? old : order[0], true);
  }
  document.fonts.ready.then(() => {
    if (active === 3) dialController?.render(2440);
  });
}
window.addEventListener("message", (e) => {
  if (
    e.source !== window.parent ||
    window.parent === window ||
    e.origin !== location.origin
  )
    return;
  if (e.data?.type === "annual:render") refresh(e.data.view);
  if (e.data?.type === "annual:hello")
    window.parent.postMessage({ type: "annual:ready" }, location.origin);
});
if (window.parent !== window)
  window.parent.postMessage({ type: "annual:ready" }, location.origin);
