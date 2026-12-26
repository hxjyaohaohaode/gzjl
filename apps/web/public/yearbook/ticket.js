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
    const arc = (r, sweep, u, v) =>
      `A${f(r)},${f(r)} 0 0 ${vertical ? 1 - sweep : sweep} ${pt(u, v)}`;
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
      for (let k = b.pts.length - 1; k >= 0; k -= 1)
        stub += `L${pt(b.pts[k][0], b.pts[k][1])}`;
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

function tearBill(scene, instant) {
  const bill = scene.querySelector(".bill"),
    slip = bill.querySelector(".receipt");
  const w = bill.offsetWidth,
    h = slip.offsetHeight,
    cut = 46;
  const { body, stub, bridges } = ticketShape(
    w,
    h + cut,
    cut,
    9,
    Math.round(w / 15),
    4,
    8,
    1.2,
    true,
  );
  slip.style.clipPath = 'path("' + body + '")';
  if (instant) return;
  const strip = document.createElement("div");
  strip.className = "tearStub";
  strip.setAttribute("aria-hidden", "true");
  strip.style.cssText =
    "height:" +
    (h + cut) +
    "px;clip-path:path('" +
    stub +
    "');transform-origin:8px " +
    h +
    "px";
  const print = document.createElement("span");
  print.textContent =
    data.year + "   /   " + (data.org ? "团队" : "个人") + "工时存根";
  strip.append(print, document.createElement("i"));
  bill.append(strip);
  // As tension increases the bridges break from the far edge back to the hinge.
  const foot = scene.querySelector(".payFoot");
  if (!wide)
    anim(
      foot,
      [
        { opacity: 0, translate: "0 8px" },
        { opacity: 1, translate: "0 0" },
      ],
      400,
      2110,
    );
  const frames = [];
  for (let i = 0; i <= 18; i++) {
    const angle = 0.21 * Math.pow(i / 18, 2);
    const broken = bridges.filter(
      (p) => 2 * p.mid * Math.sin(angle / 2) > 5,
    ).length;
    frames.push({
      transform:
        "translateY(" +
        (broken / bridges.length) * 4 +
        "px) rotate(" +
        angle +
        "rad)",
      opacity: 1,
      offset: (0.38 * i) / 18,
    });
  }
  for (let i = 1; i <= 24; i++) {
    const t = (0.58 * i) / 24;
    frames.push({
      transform:
        "translate(" +
        -100 * t +
        "px," +
        (4 + 40 * t + 1200 * t * t) +
        "px) rotate(" +
        (0.21 + 0.95 * t) +
        "rad)",
      opacity: clamp(1 - (t - 0.16) / 0.42),
      offset: 0.38 + (0.62 * i) / 24,
    });
  }
  const a = anim(strip, frames, 940, 1260, "linear");
  if (a) {
    a.onfinish = () => strip.remove();
    a.oncancel = () => strip.remove();
  }
  anim(
    bill,
    [
      { translate: "0 0" },
      { translate: "0 -9px", offset: 0.26 },
      { translate: "0 3px", offset: 0.62 },
      { translate: "0 0" },
    ],
    450,
    1520,
  );
}
