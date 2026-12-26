// React Bits TearTicket geometry, David Haz (c) 2026. See media/lic.react-bits.
// Only the coded stub drops. The receipt, including its totals, remains readable.
const ticketShape = (() => {
  const noise = (seed) => {
    let s = seed | 0;
    return () => {
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const f = (n) => n.toFixed(2);

  const buildGeometry = (W, H, S, R, holes, hole, notch, rough, vertical) => {
    const main = vertical ? H : W;
    const cross = vertical ? W : H;
    const x = main - S;
    const hr = hole / 2;
    const n = Math.max(1, Math.round(holes));
    const span = cross - 2 * notch;
    const bridge = Math.max(2, (span - n * hole) / (n + 1));
    const random = noise(n * 7919 + Math.round(cross));
    const at = (u, v) => (vertical ? { x: v, y: u } : { x: u, y: v });
    const pt = (u, v) => (vertical ? `${f(v)},${f(u)}` : `${f(u)},${f(v)}`);
    const arc = (r, sweep, u, v) => `A${f(r)},${f(r)} 0 0 ${vertical ? 1 - sweep : sweep} ${pt(u, v)}`;
    const bridges = [];
    for (let i = 0; i <= n; i += 1) {
      const y0 = notch + i * (bridge + hole);
      const y1 = y0 + bridge;
      const steps = Math.max(2, Math.round(bridge / 2.2));
      const pts = [];
      for (let k = 1; k < steps; k += 1)
        pts.push([x + (random() - 0.5) * 2 * rough, y0 + (bridge * k) / steps]);
      bridges.push({
        y0,
        y1,
        mid: (y0 + y1) / 2,
        pts,
        ...at(x, (y0 + y1) / 2),
      });
    }
    let body = `M${pt(R, 0)}L${pt(x - notch, 0)}${arc(notch, 0, x, notch)}`;
    bridges.forEach((b, i) => {
      b.pts.forEach((p) => {
        body += `L${pt(p[0], p[1])}`;
      });
      body += `L${pt(x, b.y1)}`;
      if (i < n) body += arc(hr, 0, x, b.y1 + hole);
    });
    body += `${arc(notch, 0, x - notch, cross)}L${pt(R, cross)}${arc(R, 1, 0, cross - R)}L${pt(0, R)}${arc(R, 1, R, 0)}Z`;
    let stub = `M${pt(x + notch, 0)}L${pt(main - R, 0)}${arc(R, 1, main, R)}L${pt(main, cross - R)}${arc(R, 1, main - R, cross)}L${pt(x + notch, cross)}${arc(notch, 0, x, cross - notch)}`;
    for (let i = n; i >= 0; i -= 1) {
      const b = bridges[i];
      for (let k = b.pts.length - 1; k >= 0; k -= 1) stub += `L${pt(b.pts[k][0], b.pts[k][1])}`;
      stub += `L${pt(x, b.y0)}`;
      if (i > 0) stub += arc(hr, 0, x, b.y0 - hole);
    }
    stub += `${arc(notch, 0, x + notch, 0)}Z`;
    const ends = [
      { ...at(x, notch), v: notch },
      { ...at(x, cross - notch), v: cross - notch },
    ];
    const bodyOutline = `M${pt(x, cross - notch)}${arc(notch, 0, x - notch, cross)}L${pt(R, cross)}${arc(R, 1, 0, cross - R)}L${pt(0, R)}${arc(R, 1, R, 0)}L${pt(x - notch, 0)}${arc(notch, 0, x, notch)}`;
    const stubOutline = `M${pt(x, notch)}${arc(notch, 0, x + notch, 0)}L${pt(main - R, 0)}${arc(R, 1, main, R)}L${pt(main, cross - R)}${arc(R, 1, main - R, cross)}L${pt(x + notch, cross)}${arc(notch, 0, x, cross - notch)}`;
    return {
      vertical,
      cross,
      body,
      stub,
      bridges,
      ends,
      bodyOutline,
      stubOutline,
    };
  };

  return buildGeometry;
})();

// The detachable edge pivots around the last unbroken corner. Stretch and
// recoil a bridge independently before guiding the slip into the wallet.
function tearBill(scene, instant) {
  const bill = scene.querySelector(".bill"),
    slip = bill.querySelector(".receipt"),
    w = 326,
    h = slip.offsetHeight,
    cut = 78;
  const form = ticketShape(w, h + cut, cut, 14, 17, 5, 12, 1.45, true);
  slip.style.clipPath = 'path("' + form.body + '")';
  const slot = scene.querySelector(".illustration");
  const z = Math.min((slot.offsetHeight - 10) / (h + 153), slot.offsetWidth / (w + 24), wide ? 1.53 : 1.1);
  bill.style.setProperty("--ticketScale", z);
  bill.style.setProperty("--lift", -cut * z * 0.44 + "px");
  const stub = document.createElement("div"),
    thread = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  stub.className = "tearStub";
  stub.style.height = h + cut + "px";
  stub.style.clipPath = 'path("' + form.stub + '")';
  stub.style.transformOrigin = "12px " + h + "px";
  stub.innerHTML = `<div class="voucher"><b>${data.year}</b><small>${data.org ? "团队" : "个人"} · 存根</small><i></i></div>`;
  thread.setAttribute("viewBox", `0 0 ${w} ${h + cut}`);
  thread.classList.add("fibres");
  const back = document.createElement("div"),
    front = document.createElement("div");
  back.className = "walletLining";
  front.className = "walletFront";
  back.style.top = h + 59 + "px";
  front.style.top = h + 94 + "px";
  front.innerHTML =
    '<span><svg viewBox="0 0 24 24" width="21" height="21"><circle cx="12" cy="12" r="10" fill="#fff7d9"/><path d="M7 12L11 16L17 8" fill="none" stroke="#b53c16" stroke-width="2.4"/></svg>已收入年度卡包</span><i></i>';
  const holder = document.createElement("div");
  holder.className = "stubMotion";
  holder.append(stub);
  bill.append(back, holder, thread, front);
  const fibres = form.bridges.map(({ x }, i) => {
    const path = document.createElementNS(thread.namespaceURI, "path");
    thread.append(path);
    path.setAttribute("stroke-width", "2.25");
    return { x, path, limit: 23 + ((i * 7) % 10), snap: 0 };
  });
  function frame(ms) {
    const peel = clamp(ms / 1620),
      release = smooth(1360, 1740, ms),
      move = smooth(1590, 2540, ms);
    const pocket = smooth(1090, 1950, ms),
      settle = smooth(2200, 2740, ms),
      done = smooth(2450, 2870, ms);
    // Resist the pull first, let go one perforation at a time, then swing back.
    const theta = 0.51 * peel ** 2.25 * (1 - release) + 0.22 * release - 0.255 * move;
    const x = -peel * 4 + move * 83 + 15 * Math.sin(Math.PI * move);
    const y = peel ** 3 * 13 + release * 15 + 49 * move - 13 * Math.sin(Math.PI * move);
    const bodyY = -12 * peel * (1 - peel) + 5 * Math.sin(release * 6.28) * (1 - release);
    const size = 1 - 0.49 * move;
    slip.style.translate = "0 " + bodyY + "px";
    stub.style.transform = `translate(${x}px,${y}px) rotate(${theta}rad) scale(${size})`;
    for (const f of fibres) {
      if (f.snap && ms - f.snap > 180) continue;
      const dx = f.x - 12,
        ax = f.x,
        ay = h + bodyY,
        bx = 12 + dx * Math.cos(theta) + x,
        by = h + dx * Math.sin(theta) + y;
      const gap = Math.hypot(bx - ax, by - ay);
      if (!f.snap && (gap > f.limit || peel >= 0.98)) f.snap = ms;
      if (!f.snap) f.path.setAttribute("d", `M${ax},${ay}L${bx},${by}`);
      else {
        const len = ((1 - clamp((ms - f.snap) / 172)) ** 2 * f.limit) / 2;
        f.path.setAttribute("d", `M${ax},${ay}v${len} M${bx},${by}v-${len}`);
      }
    }
    bill.style.setProperty("--lift", -z * (cut * 0.44 + 42 * pocket) + "px");
    for (const item of [back, front]) {
      const q = item === front ? smooth(1300, 2000, ms) : pocket;
      item.style.setProperty("--unfold", q);
      item.style.translate = `${(item === front ? 115 : 90) * (1 - q)}px ${(1 - q) * 56 + Math.sin(Math.PI * settle) * (item === front ? 7 : 4)}px`;
      item.style.rotate = (1 - q) * 12 + "deg";
    }
    front.firstChild.style.opacity = done;
    front.firstChild.style.translate = "0 " + (1 - done) * 6 + "px";
  }
  function save() {
    frame(2870);
    stub.className = "pocketStub";
    thread.remove();
    slip.style.translate = "";
    bill.dataset.stowed = "true";
    if (active === 8) el("sr").textContent = "存根已收入年度卡包，可在年报末尾与纪念卡一起查看。";
  }
  frame(0);
  if (instant) {
    save();
    return;
  }
  const time = { ms: 0 };
  const movement = anime.animate(time, {
    ms: 2870,
    delay: 1050,
    duration: 2290,
    ease: "linear",
    onUpdate: () => frame(time.ms),
    onComplete: save,
  });
  return () => {
    movement.cancel();
    thread.remove();
  };
}
