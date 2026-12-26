// Liquid Glass Slide to Confirm motion (Bilal Abdullah Gürşen, MIT).
// Normalised threshold and velocity window, capture, cancellation, keyboard and a growing lens.
function glassEntry(start, enter) {
  const thumb = start.querySelector(".lens"),
    track = start.querySelector(".track"),
    surface = el("water");
  let finger,
    grab = 0,
    trail = [],
    travel = 1,
    fraction = 0,
    entering = false,
    lastDrop = 0,
    openingTimer = 0;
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
      const lens = ctx.createRadialGradient(
        w.x,
        w.y,
        Math.max(0, r - 14),
        w.x,
        w.y,
        r + 6,
      );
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
  function show(v) {
    fraction = clamp(v);
    start.style.setProperty("--slide", fraction);
    start.style.setProperty("--shift", fraction * travel + "px");
    start.setAttribute("aria-valuenow", String(Math.round(100 * fraction)));
    start.setAttribute(
      "aria-valuetext",
      fraction >= 1 ? "已开启" : Math.round(fraction * 100) + "%",
    );
    if (!reduced && refs.clock) {
      for (const k of ["clock", "plane", "key"]) {
        const node = refs[k],
          x = { clock: 9, plane: -30, key: 27 }[k];
        node.style.translate = x * fraction + "px " + -15 * fraction + "px";
        node.style.rotate = (k === "clock" ? 13 : -9) * fraction + "deg";
      }
    }
  }
  function release() {
    if (finger != null && start.hasPointerCapture(finger))
      start.releasePointerCapture(finger);
    finger = null;
    start.classList.remove("dragging");
  }
  function reset() {
    clearTimeout(openingTimer);
    release();
    entering = false;
    waves = [];
    start.classList.remove("confirming");
    show(0);
  }
  function commit() {
    if (entering || closed || active) return;
    entering = true;
    release();
    show(1);
    const r = track.getBoundingClientRect();
    const x = r.right - r.height / 2,
      y = r.top + r.height / 2;
    start.classList.add("confirming");
    spread(x, y, 1.9);
    if (wants) play(true);
    openingTimer = setTimeout(
      () => {
        if (closed) return;
        for (const k of ["clock", "plane", "key"]) {
          refs[k].style.translate = "";
          refs[k].style.rotate = "";
        }
        enter(x, y);
        reset();
      },
      reduced ? 0 : 535,
    );
  }
  function measure() {
    travel = Math.max(1, track.clientWidth - track.clientHeight);
  }
  start.addEventListener("pointerdown", (e) => {
    if (entering || e.button !== 0 || finger != null || !e.isPrimary) return;
    measure();
    const r = thumb.getBoundingClientRect();
    if (e.clientX > r.right + 20 || e.clientX < r.left - 12) {
      start.classList.remove("nudge");
      void start.offsetWidth;
      start.classList.add("nudge");
      return;
    }
    start.classList.remove("nudge");
    start.classList.add("dragging");
    grab = e.clientX - fraction * travel;
    finger = e.pointerId;
    start.setPointerCapture(finger);
    trail = [{ x: e.clientX, t: e.timeStamp }];
    lastDrop = e.clientX;
    spread(e.clientX, e.clientY, 0.73);
  });
  start.addEventListener("pointermove", (e) => {
    if (finger !== e.pointerId || entering) return;
    show((e.clientX - grab) / travel);
    trail.push({ x: e.clientX, t: e.timeStamp });
    trail = trail.filter((s) => e.timeStamp - s.t <= 80);
    if (Math.abs(lastDrop - e.clientX) > 23) {
      lastDrop = e.clientX;
      spread(e.clientX, e.clientY, 0.55 + fraction * 0.5);
    }
    if (fraction >= 1) commit();
  });
  const finish = (e) => {
    if (e.pointerId !== finger || entering) return;
    const first = trail[0],
      dt = e.timeStamp - first.t,
      v = dt > 0 && dt <= 160 ? (e.clientX - first.x) / dt : 0;
    if (
      e.type === "pointerup" &&
      (fraction >= 0.9 || (fraction >= 0.5 && v >= 0.6))
    )
      commit();
    else {
      release();
      show(0);
    }
  };
  for (const event of ["pointerup", "pointercancel", "lostpointercapture"])
    start.addEventListener(event, finish);
  start.addEventListener("keydown", (e) => {
    if (entering || active || closed) return;
    measure();
    if (["Enter", " ", "End"].includes(e.key)) commit();
    else if (["ArrowRight", "ArrowUp"].includes(e.key)) {
      show(fraction + 0.2);
      if (fraction >= 0.99) commit();
    } else if (["ArrowLeft", "ArrowDown", "Home"].includes(e.key))
      show(e.key === "Home" ? 0 : fraction - 0.2);
    else return;
    e.stopPropagation();
    e.preventDefault();
  });
  start.addEventListener("click", (e) => {
    if (e.detail === 0) commit();
  });
  return { reset, commit };
}

// Reactive glare, press, focus and disclosure states. Only the active scene listens.
function interactions(sc, n, d) {
  for (const b of sc.querySelectorAll(".action,.slip,.month,.again,.weekly")) {
    b.addEventListener("pointermove", (e) => {
      if (reduced) return;
      const box = b.getBoundingClientRect(),
        p = clamp((e.clientX - box.x) / box.width);
      b.style.setProperty("--shineX", p * 100 + "%");
      b.style.setProperty("--tilt", (p - 0.5) * 12 + "deg");
    });
    b.addEventListener("pointerleave", () => {
      b.style.removeProperty("--tilt");
      b.style.removeProperty("--shineX");
    });
  }
  const cards = all(".slip", sc);
  cards.forEach(
    (b) =>
      (b.onclick = () => {
        const opening = !b.classList.contains("expanded");
        for (const card of cards) {
          const current = opening && card === b;
          card.classList.toggle("expanded", current);
          card.setAttribute("aria-pressed", String(current));
          card.querySelector("strong").textContent = current
            ? card.dataset.long
            : card.dataset.short;
        }
        if (opening && !reduced)
          anim(
            b,
            [
              { transform: "scale(.93) rotateX(14deg)" },
              { transform: "scale(1.05) rotateX(-4deg)" },
              { transform: "none" },
            ],
            435,
          );
      }),
  );
  for (const w of sc.querySelectorAll(".weekly")) {
    w.onclick = () => {
      for (const a of sc.querySelectorAll(".weekly"))
        a.setAttribute("aria-pressed", String(a === w));
      sc.querySelector(".teamBands .legend").textContent =
        w.getAttribute("aria-label");
    };
  }
  if (n === 7 && d.overlap) {
    const mosaic = sc.querySelector(".active-ribbon");
    const caption = sc.querySelector(".teamBands .legend");
    const cells = all("i", mosaic);
    const pick = (i) => {
      for (const a of cells) a.classList.remove("chosen");
      cells[i].classList.add("chosen");
      const item = d.calendar[i];
      const t =
        item.date.slice(5).replace("-", " 月 ") +
        " 日 · " +
        humanTime(item.seconds) +
        (item.together ? " · 同日有伙伴在忙" : "");
      caption.textContent = t;
      mosaic.setAttribute("aria-valuetext", t);
      mosaic.setAttribute("aria-valuenow", String(i + 1));
    };
    const track = (e) => {
      const cell = document.elementFromPoint(e.clientX, e.clientY);
      if (cells.includes(cell)) pick(cells.indexOf(cell));
    };
    mosaic.addEventListener("pointermove", track);
    mosaic.addEventListener("pointerdown", track);
    mosaic.addEventListener("keydown", (e) => {
      if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
      e.stopPropagation();
      e.preventDefault();
      pick(
        clamp(
          +(mosaic.getAttribute("aria-valuenow") || 1) -
            1 +
            (e.key === "ArrowLeft" ? -1 : 1),
          0,
          cells.length - 1,
        ),
      );
    });
  }
}
