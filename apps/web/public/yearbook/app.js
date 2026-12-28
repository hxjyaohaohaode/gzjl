let releaseControl, releaseMenu;
function artStep(n, initial = false, underPaper = false) {
  if (closed || !Number.isInteger(n) || (n !== 0 && !order.includes(n))) return;
  const prev = active,
    position = order.indexOf(n) + 1,
    back = order.indexOf(prev) >= position,
    instant = initial || reduced || !n;
  const origins = new Map();
  if (!instant && prev === 0 && n === 1) {
    for (const key of Object.keys(layout[0])) {
      const r = refs[key].querySelector("img").getBoundingClientRect();
      if (r.width > 0)
        origins.set(key, { x: r.x, y: r.y, width: r.width, height: r.height, rotation: layout[0][key][3] });
    }
  }
  let outgoing = [];
  const release = releaseControl;
  releaseControl = null;
  if (prev === 8) release?.();
  const dispose = (node) => {
    node?.flight?.cancel();
    node?.dispose?.();
    node?.remove();
  };
  view.querySelector(".tide")?.remove();
  subFX.splice(0).forEach((a) => a.cancel());
  if (turning && !underPaper) rewindPaper();
  const old = tracks.lastElementChild;
  // A rapid scroll must not cut off an earlier item's tail mid-flight.
  for (const node of [...tracks.children])
    if (node !== old && (instant || underPaper || node.classList.contains("s" + n))) dispose(node);
  if (old) {
    old.inert = true;
    old.setAttribute("aria-hidden", "true");
    if (prev !== 8) old.dispose = release;
    old.style.color = getComputedStyle(view).getPropertyValue("--ink");
    old.style.setProperty("--accent", getComputedStyle(view).getPropertyValue("--accent"));
    if (instant || underPaper || !old.flight) dispose(old);
    else outgoing = old.flight.leave(back, () => dispose(old));
  }
  active = n;
  if (n && !music.paused) mixChapter(780);
  view.dataset.n = n;
  document.body.classList.toggle("open", n > 0);
  size(n);
  fireworks.set(!n);
  atmosphere(n, instant || !prev || underPaper);
  art.hidden = !!n;
  if (!n) {
    for (const [id, [x, y, w, r, z]] of Object.entries(layout[0])) {
      const prop = refs[id];
      prop.hidden = false;
      prop.style.cssText =
        "width:" +
        w +
        "px;left:" +
        x +
        "px;top:" +
        y +
        "px;z-index:" +
        z +
        ";transform:translate(-50%,-50%) rotate(" +
        r +
        "deg)";
    }
  }
  const next = order[position];
  if (next) for (const [, id] of list[next - 1].html.matchAll(/data-prop="(\w+)"/g)) loadPicture(id);
  if (next === 9 || n === 9) {
    loadPicture("lily");
    primePaper();
    warmMesh();
  }
  if (n) {
    const sc = document.createElement("article");
    sc.className = "scene s" + n;
    const chapter = list[n - 1];
    sc.innerHTML = chapter.html;
    tracks.append(sc);
    el("sr").textContent =
      "第 " + position + " 幕，" + chapter.title + "。" + sc.innerText + " " + (chapter.alt || "");
    if (n === 4) {
      const slot = sc.querySelector(".memoryWheel"),
        date = data.moment.date;
      if (window.YearGlass) {
        releaseControl = YearGlass.date(slot, date, instant, () => sc.flight?.dateLanded());
      } else slot.textContent = dateText(date);
    }
    if (n === 8) releaseControl = tearBill(sc, instant || back);
    if (n === 9) paintLetter(sc);
    if (n === 11) {
      paintYear(sc);
      loadPicture("letter");
      const slot = sc.querySelector(".saveHost");
      releaseControl = mountSave(slot);
      sc.querySelector(".again").onclick = () => artStep(1);
    }
    balance(sc);
    present(sc, n, back, instant, outgoing, origins);
    Promise.all([
      document.fonts.ready,
      ...all(".cutout", sc).map((img) => loadPicture(img.dataset.prop)),
    ]).then(() => {
      if (sc.isConnected && tracks.lastElementChild === sc) balance(sc);
    });
  }
  el("idx").textContent = pad(position);
  if (!instant && prev !== n) {
    const dir = back ? -1 : 1;
    anim(
      el("idx"),
      [
        { transform: "translateY(" + dir * 12 + "px)", opacity: 0 },
        { transform: "none", opacity: 1 },
      ],
      302,
    );
    const bar = el("meter").children[position - 1];
    if (bar) anim(bar, [{ scale: ".3 1" }, { scale: "1.13 1.25" }, { scale: "1 1" }], 418);
    if (!prev) {
      all("#header .brand,#header .controls,#hint,#nav button,#length").forEach((node, i) =>
        anim(
          node,
          [
            { translate: "0 " + (i < 2 ? -23 : 22) + "px", opacity: 0 },
            { translate: "0 0", opacity: 1 },
          ],
          425 + i * 29,
          39 * i,
        ),
      );
    }
  }
  all("#meter i").forEach(
    (b, i) => (b.className = i + 1 === position ? "now" : i < position ? "seen" : ""),
  );
  el("prev").disabled = n <= 1;
  el("next").disabled = n === 11;
  el("hint").style.visibility = n === 11 ? "hidden" : "visible";
  el("hint").firstChild.textContent = wide ? "滚动继续" : "上滑继续";
}
function invite() {
  closed = false;
  entry.reset();
  artStep(0, true);
  entry.mount();
  if (!reduced) inviteIn();
}
let music = el("music"),
  wants = true;
function status() {
  el("sound").setAttribute("aria-pressed", String(!music.paused));
  el("sound").setAttribute("aria-label", music.paused ? "播放音乐" : "关闭音乐");
}
// Ease from the actual live level, including when a reader skips ahead mid-fade.
let fadeId;
function mixChapter(duration) {
  cancelAnimationFrame(fadeId);
  if (music.paused) return;
  const target = el("preview").open
    ? 0.36
    : [4, 9, 10].includes(active)
      ? 0.49
      : active === 11 || active <= 1
        ? 0.7
        : 0.62;
  const start = music.volume;
  if (Math.abs(start - target) < 0.001) return;
  const now = performance.now();
  function fade(t) {
    if (music.paused || closed || !wants) return;
    const p = clamp((t - now) / duration);
    music.volume = start + (target - start) * smooth(0, 1, p);
    if (p < 1) fadeId = requestAnimationFrame(fade);
  }
  fadeId = requestAnimationFrame(fade);
}
function play(opening = false) {
  if (!wants || (!opening && !active) || closed || document.hidden || !music.paused) return;
  music.volume = 0.04;
  music
    .play()
    .then(() => {
      status();
      mixChapter(opening ? 1400 : 900);
    })
    .catch(status);
}
function end() {
  if (closed) return;
  closed = true;
  fireworks.set(false);
  music.pause();
  music.currentTime = 0;
  status();
  entry.reset();
  rewindPaper();
  gesture = null;
  const finish = () => {
    releaseControl?.();
    releaseMenu?.();
    window.parent.postMessage({ type: "annual:exit" }, location.origin);
  };
  const scene = tracks.lastElementChild;
  if (reduced || document.hidden) return finish();
  if (scene?.flight) {
    scene.flight.leave(false, finish);
    for (const [i, node] of all("#header .brand,#header .controls,#hint,#nav button,#rail").entries())
      node.animate([{ opacity: 1 }, { opacity: 0, translate: "0 " + (i < 2 ? -18 : 14) + "px" }], {
        duration: 125 + i * 8,
        fill: "forwards",
      });
  } else {
    const nodes = [
      refs.clock.inner,
      refs.key.inner,
      ...all("#bigYear .yearGlyph,#invite .brand,#later,#invite .ask>*"),
    ];
    nodes.forEach((node, i) => {
      const b = node.getBoundingClientRect();
      const x = (innerWidth / 2 - b.x - b.width / 2) * 0.13,
        y = (innerHeight / 2 - b.y - b.height / 2) * 0.16;
      node.animate(
        [{ opacity: 1 }, { opacity: 0, translate: x + "px " + y + "px", scale: String(0.6 + i * 0.017) }],
        { duration: 125 + i * 5, fill: "forwards" },
      );
    });
    setTimeout(finish, 192);
  }
}
function installMenu() {
  if (data.canSwitch && releaseMenu?.update) return releaseMenu.update(data.org);
  releaseMenu?.();
  releaseMenu = null;
  const host = el("version");
  host.replaceChildren();
  if (!data.canSwitch) {
    host.textContent = data.role + "年度报告";
    return;
  }
  const select = () => {
    if (!active && !closed) window.parent.postMessage({ type: "annual:scope" }, location.origin);
  };
  if (window.YearGlass) releaseMenu = YearGlass.scope(host, data.org, select);
  else {
    const button = document.createElement("button");
    button.textContent = data.org ? "看个人版" : "看团队版";
    button.onclick = select;
    host.append(button);
  }
}
el("close").onclick = end;
el("later").onclick = end;
const entry = glassEntry(el("start"), (x, y, native) => {
  if (closed || active) return;
  if (pendingEdition) {
    const payload = pendingEdition;
    pendingEdition = null;
    refresh(payload);
  }
  artStep(1);
  window.parent.postMessage({ type: "annual:reading" }, location.origin);
  play();
  if (!native && !reduced) pageWave();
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
  if (el("preview").open || el("save")?.dataset.generating || !active || closed) return;
  if (turning) {
    rewindPaper();
    if (step > 0) artStep(active === 9 ? 10 : order[order.indexOf(active) + 1]);
    else artStep(9, true);
    return;
  }
  const next = order[order.indexOf(active) + step];
  if (active === 9 && next === 10 && !reduced && step > 0) return turnYear();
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
    if (!active || el("preview").open || e.ctrlKey || closed) return;
    e.preventDefault();
    const now = performance.now(),
      dy = e.deltaY * (e.deltaMode === 1 ? 24 : e.deltaMode === 2 ? 300 : 1),
      d = Math.sign(dy);
    if (Math.abs(dy) < 0.4 || Math.abs(e.deltaX) > Math.abs(dy)) return;
    const gap = now - wheelTime;
    wheelTime = now;
    if (gap > 143 || polarity !== d) energy = 0;
    if (d === polarity && ((now - wheelStart < 425 && gap < 180) || (energy === Infinity && gap < 122)))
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
// During a native page sweep Chromium can hit the document root instead of
// the newly visible stage. Keep that very first swipe, but never capture UI.
document.addEventListener("pointerdown", (e) => {
  if (!view.contains(e.target)) {
    if (e.target !== document.documentElement || el("preview").open) return;
    const rect = el("stage").getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) return;
  }
  if (!active || closed || !e.isPrimary || e.button !== 0 || e.target.closest("header,footer,.actions,a"))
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
  if (Math.abs(dy) > 7 && Math.abs(dy) > Math.abs(e.clientX - gesture.x)) {
    if (!view.hasPointerCapture(e.pointerId)) view.setPointerCapture(e.pointerId);
    if (reduced) return;
    const distance = 110 * Math.tanh(dy / (195 * fit));
    tracks.lastElementChild?.flight?.follow(distance);
  }
});
function dropGesture() {
  gesture = null;
  tracks.lastElementChild?.flight?.follow(0);
  if (pendingEdition && active) refresh(pendingEdition);
}
view.addEventListener("pointerup", (e) => {
  if (!gesture || e.pointerId !== gesture.id) return;
  const dy = e.clientY - gesture.y,
    dx = e.clientX - gesture.x,
    dt = performance.now() - gesture.t;
  dropGesture();
  if (Math.abs(dy) > Math.abs(dx) * 1.15 && Math.abs(dy) > (dt < 300 ? 20 : 34)) page(dy < 0 ? 1 : -1);
});
view.addEventListener("pointercancel", dropGesture);
view.addEventListener("lostpointercapture", (e) => {
  if (e.pointerId === gesture?.id) dropGesture();
});
window.addEventListener("blur", dropGesture);
document.addEventListener("keydown", (e) => {
  if (
    document.querySelector('[role="menu"]') ||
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
let resizeId,
  needsLayout = false;
function fitActiveScene() {
  if (!data || closed) return;
  needsLayout = !!el("save")?.dataset.generating || el("preview").open;
  if (!needsLayout) artStep(active, true);
}
addEventListener("resize", () => {
  clearTimeout(resizeId);
  resizeId = setTimeout(() => {
    fitActiveScene();
  }, 96);
});
quiet.addEventListener?.("change", () => {
  reduced = quiet.matches;
  if (reduced && turning) {
    rewindPaper();
    artStep(10, true);
  } else fitActiveScene();
});
let pendingEdition;
const fields = [];
const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
while (walker.nextNode()) {
  const node = walker.currentNode;
  if (!["SCRIPT", "STYLE"].includes(node.parentNode?.nodeName) && node.nodeValue.includes("{{"))
    fields.push([node, node.nodeValue]);
}
function refresh(payload) {
  // A server from the preceding release may still supply the ten-chapter sequence.
  if (payload?.show?.includes(10) && !payload.show.includes(11))
    payload = {
      ...payload,
      show: payload.show.flatMap((n) => (n === 10 ? (payload.show.includes(9) ? [10, 11] : [11]) : [n])),
    };
  const firstLoad = !data,
    old = active;
  if (!payload || !Array.isArray(payload.show) || !payload.show.includes(1) || !payload.show.includes(11))
    return;
  if (!firstLoad && JSON.stringify(data) === JSON.stringify(payload)) {
    pendingEdition = null;
    return;
  }
  // Queue new records until a drag, transition or export preview finishes.
  if (!firstLoad && !active && el("start").matches(".dragging,.confirming")) {
    pendingEdition = payload;
    return;
  }
  if (turning || gesture || el("preview").open || el("save")?.dataset.generating) {
    pendingEdition = payload;
    return;
  }
  pendingEdition = null;
  data = payload;

  O = data.org;
  order = data.show;
  list = narrate(data);
  const message = greeting(data);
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
    node.nodeValue = template.replace(/\{\{(\w+)\}\}/g, (_, k) => vals[k] || "");
  if (!active) {
    installMenu();
    if (firstLoad) {
      el("bigYear").innerHTML = brushYear(data.year);
      paintYear(el("bigYear"));
    }
  }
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
}
window.addEventListener("message", (e) => {
  if (e.source !== window.parent || window.parent === window || e.origin !== location.origin) return;
  if (e.data?.type === "annual:render") refresh(e.data.view);
  if (e.data?.type === "annual:hello") window.parent.postMessage({ type: "annual:ready" }, location.origin);
});
if (window.parent !== window) window.parent.postMessage({ type: "annual:ready" }, location.origin);
