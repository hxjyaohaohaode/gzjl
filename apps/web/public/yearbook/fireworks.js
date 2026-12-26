// Coordinates follow the invitation's width, independent of screen pixel density.
const fireworks = (() => {
  const pair = [el("farSky"), el("nearSky")].map((node, near) => ({
    node,
    near,
    c: node.getContext("2d"),
    seed: 9187 + 73 * near,
  }));
  // Staggered launches on either side of the lettering keep its counters readable.
  const shows = [
    [
      [0.17, 0.29, 0.183],
      [0.84, 0.19, 0.161],
      [0.57, 0.34, 0.182],
      [0.12, 0.184, 0.164],
      [0.9, 0.36, 0.176],
      [0.38, 0.205, 0.145],
    ],
    [
      [0.79, 0.303, 0.161],
      [0.255, 0.295, 0.154],
      [0.9, 0.17, 0.141],
      [0.105, 0.23, 0.15],
    ],
  ];
  const palettes = [
    ["#ffe7a3", "#ffbc54"],
    ["#fffced", "#89e5ff"],
    ["#ffdcaf", "#ff9585"],
  ];
  let frame = 0,
    visible = false,
    start = 0;
  for (const sky of pair) {
    const rand = () => (sky.seed = (sky.seed * 16807) % 2147483647) / 2147483647;
    sky.flares = shows[sky.near].map(([x, y, r], n) => {
      const count = sky.near ? 27 : 45;
      const rays = Array.from({ length: count }, (_, i) => {
        const a = ((i + rand() * 0.6) * 2 * Math.PI) / count,
          size = r * (0.54 + 0.56 * rand());
        return {
          dx: size * Math.cos(a),
          dy: size * Math.sin(a),
          burn: 0.6 + 0.54 * rand(),
          phase: rand() * 6.28,
          weight: 0.45 + rand() * 0.7,
        };
      });
      return { x: x * 400, y: y * 400, rays, colors: palettes[(n + sky.near) % 3] };
    });
  }
  function burst({ near, c }, { x, y, rays, colors }, t) {
    if (t < -0.39 || t > 1.38) return;
    const [bright, trail] = colors;
    c.lineCap = "round";
    if (t < 0) {
      const a = t / -0.39;
      c.globalAlpha = 0.88 * (1 - a);
      c.strokeStyle = trail;
      c.beginPath();
      c.moveTo(x - 6 * a, y + 80 * a + 31 * a * a);
      c.lineTo(x - 6 * a - 2, y + 80 * a + 31 * a * a + 14);
      c.stroke();
      c.fillStyle = bright;
      c.fillRect(x - 6 * a - 1, y + 80 * a + 31 * a * a, 2, 2.7);
      return;
    }
    if (t < 0.35) {
      const radius = 9 + t * 75;
      const core = c.createRadialGradient(x, y, 0, x, y, radius);
      core.addColorStop(0, bright);
      core.addColorStop(1, trail + "00");
      c.globalAlpha = 0.8 * (1 - t / 0.35) ** 2;
      c.fillStyle = core;
      c.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    }
    const extent = 1 - Math.exp(-3.65 * t),
      g = 17 * t * t;
    for (const { dx, dy, burn, phase, weight } of rays) {
      const life = t / burn;
      if (life > 1.25) continue;
      const fade = clamp(1.32 - life) * (near ? 0.94 : 0.82);
      const sx = x + 400 * dx * extent,
        sy = y + 400 * dy * extent + g;
      const prev = Math.max(0, t - 0.08 - weight * 0.056);
      const head = 1 - Math.exp(-3.65 * prev);
      c.beginPath();
      c.moveTo(x + 400 * dx * head, y + 400 * dy * head + 17 * prev * prev);
      c.lineTo(sx, sy);
      c.strokeStyle = trail;
      c.globalAlpha = fade * 0.82;
      c.lineWidth = weight * (near ? 1.4 : 0.88);
      c.stroke();
      c.fillStyle = bright;
      c.globalAlpha = fade * (0.82 + 0.18 * Math.cos(phase + t * 22));
      const d = weight * (near ? 2.4 : 1.8);
      c.fillRect(sx - d / 2, sy - d / 2, d, d);
      if (life > 0.16) {
        for (let k = 1; k <= 3; k++) {
          const u = prev - k * (0.054 + 0.015 * weight);
          if (u < 0) break;
          const f = 400 * (1 - Math.exp(-3.65 * u));
          c.globalAlpha = fade * (1 - k * 0.26);
          c.fillRect(x + dx * f, y + dy * f + 17 * u * u, d * 0.6, d * 0.6);
        }
      }
    }
  }
  function draw(time) {
    frame = 0;
    if (!visible || document.hidden) return;
    const elapsed = reduced ? 0 : (time - start) / 1000;
    for (const sky of pair) {
      const { c, near, node, flares } = sky;
      if (!c) continue;
      const spacing = near ? 1.17 : 0.72,
        cycle = flares.length * spacing;
      c.clearRect(0, 0, 400, 340);
      flares.forEach((flare, i) => {
        const age = ((elapsed + (near ? 0.31 : 0.87) + cycle - i * spacing + 0.39) % cycle) - 0.39;
        burst(sky, flare, age);
      });
      c.globalAlpha = 1;
    }
    if (!reduced) frame = requestAnimationFrame(draw);
  }
  function set(show) {
    cancelAnimationFrame(frame);
    frame = 0;
    if (show && !visible) start = performance.now();
    visible = show;
    if (!show) return;
    for (const { c, node } of pair) {
      const w = Math.ceil(node.clientWidth * Math.min(2.5, devicePixelRatio || 1));
      if (w && node.width !== w) {
        node.width = w;
        node.height = Math.ceil((w * node.clientHeight) / node.clientWidth);
        c?.setTransform(w / 400, 0, 0, w / 400, 0, 0);
      }
    }
    draw(performance.now());
  }
  document.addEventListener("visibilitychange", () => {
    if (visible) set(true);
  });
  return { set };
})();
