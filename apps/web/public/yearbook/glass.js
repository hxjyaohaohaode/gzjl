// Liquid Glass UI v4.0. See scripts/yearbook-glass.jsx and media/lic.glass.
function glassEntry(start, enter) {
  const surface = el("water");
  let finger = null,
    opening = false,
    touched = false,
    openingTimer;
  const ctx = surface.getContext("2d");
  let waves = [],
    raf = 0;
  function spread(clientX, clientY, strength = 1) {
    if (reduced || !ctx) return;
    const rect = surface.getBoundingClientRect(),
      scale = Math.min(devicePixelRatio || 1, 2);
    const w = Math.round(rect.width * scale),
      h = Math.round(rect.height * scale);
    if (!w || !h) return;
    if (surface.width !== w || surface.height !== h) {
      surface.width = w;
      surface.height = h;
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
    }
    waves.push({
      x: clientX - rect.x,
      y: clientY - rect.y,
      t: performance.now(),
      strength,
    });
    waves = waves.slice(-6);
    if (!raf) raf = requestAnimationFrame(water);
  }
  // Canvas UI Ripple's travelling front and exponential falloff, using two optical edges per wave.
  function water(now) {
    ctx.clearRect(0, 0, surface.width, surface.height);
    waves = waves.filter((w) => now - w.t < 1050);
    for (const w of waves) {
      const t = Math.max(0, (now - w.t) * 0.001),
        r = t * 340 * w.strength + 8;
      const opacity = Math.exp(-t * 3.4) * Math.min(1, w.strength) * 0.78;
      const lens = ctx.createRadialGradient(w.x, w.y, Math.max(0, r - 14), w.x, w.y, r + 6);
      lens.addColorStop(0, "#ffffff00");
      lens.addColorStop(0.45, "#3765d239");
      lens.addColorStop(0.7, "#fffffffb");
      lens.addColorStop(1, "#ffffff00");
      ctx.globalAlpha = opacity;
      ctx.fillStyle = lens;
      ctx.beginPath();
      ctx.arc(w.x, w.y, r + 6, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    raf = waves.length ? requestAnimationFrame(water) : 0;
  }
  const host = () => start.querySelector("[data-glass-host]");
  function reset() {
    clearTimeout(openingTimer);
    waves = [];
    finger = null;
    opening = false;
    start.classList.remove("dragging", "confirming");
  }
  function confirmed() {
    if (closed || active || opening) return;
    opening = true;
    start.classList.add("confirming");
    const r = start.getBoundingClientRect();
    const x = r.right - r.height / 2,
      y = r.top + r.height / 2;
    spread(x, y, 1.5);
    if (wants) play(true);
    const reveal = (native) => {
      clearTimeout(openingTimer);
      if (!closed && !active) enter(x, y, native);
      reset();
      dispose?.();
      dispose = null;
    };
    // The slider and the page share the kit's lean and full-screen Sweep.
    let native = false;
    if (!reduced && host()) {
      try {
        native = window.YearGlass.openPage(host(), () => reveal(true));
      } catch {
        /* CSS wave below */
      }
    }
    if (!active) openingTimer = setTimeout(() => reveal(false), native ? 2300 : reduced ? 0 : 180);
  }
  function commit() {
    if (closed || active || opening) return;
    if (host()) host().dispatchEvent(new Event("annual-open"));
    else confirmed();
  }
  let dispose;
  function mount() {
    if (window.YearGlass) {
      dispose = YearGlass.slide(start, confirmed);
      host().dataset.touched = "";
    } else start.querySelector("button").onclick = commit;
  }
  start.addEventListener(
    "pointerdown",
    (e) => {
      if (!e.isPrimary || e.button !== 0 || opening) return;
      touched = false;
      start.classList.add("dragging");
      finger = { id: e.pointerId, x: e.clientX, y: e.clientY };
      spread(e.clientX, e.clientY, 0.68);
    },
    true,
  );
  start.addEventListener("pointermove", (e) => {
    if (finger?.id !== e.pointerId) return;
    if (Math.hypot(e.clientX - finger.x, e.clientY - finger.y) > 8) touched = true;
  });
  function release(e) {
    if (finger?.id !== e.pointerId) return;
    const tap =
      e.type === "pointerup" && !touched && Math.hypot(e.clientX - finger.x, e.clientY - finger.y) < 8;
    finger = null;
    start.classList.remove("dragging");
    if (tap) commit();
    if (pendingEdition && !opening) refresh(pendingEdition);
  }
  window.addEventListener("pointerup", release);
  window.addEventListener("pointercancel", release);
  window.addEventListener("blur", () => {
    finger = null;
    start.classList.remove("dragging");
  });
  start.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.stopPropagation();
      e.preventDefault();
      commit();
    }
  });
  return { mount, reset, commit };
}
