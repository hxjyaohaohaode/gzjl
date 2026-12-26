// Fast first paint for the actual Liquid Glass views. The same geometry and
// springs run while a WebGL program links, or on a device without WebGL2.
// Never ask a driver to finish compiling on the user's pointer event.
const paintLayers = new WeakMap();
const ratio = () => Math.min(window.devicePixelRatio || 1, 2);
const rgb = (v, a = 1) => "rgba(" + v.map((x) => Math.round(x * 255)).join(",") + "," + a + ")";
function canvasLayer(width, height, dpr) {
  const el = document.createElement("canvas");
  el.width = Math.round(width * dpr);
  el.height = Math.round(height * dpr);
  return el.getContext("2d");
}
function textures(view, m, dpr) {
  const key = [m.width, m.height, dpr].join(",");
  let t = paintLayers.get(view);
  if (t?.key !== key) {
    t = { key, back: canvasLayer(m.width, m.height, dpr), front: canvasLayer(m.width, m.height, dpr) };
    paintLayers.set(view, t);
  }
  for (const ctx of [t.back, t.front]) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, m.width, m.height);
    ctx.save();
  }
  try {
    m.refraction.paint(t.back, t.front, false);
  } finally {
    t.back.restore();
    t.front.restore();
  }
  return t;
}
function shape(m) {
  const { cx, cy, hx, hy, bodyX, radius, blob, droplet: d } = m;
  const path = new Path2D();
  path.roundRect(cx + bodyX - hx, cy - hy, 2 * hx, 2 * hy, Math.max(0, Math.min(hx, hy, radius)));
  if (blob)
    path.roundRect(
      cx + blob.x - blob.hx,
      cy + blob.y - blob.hy,
      2 * blob.hx,
      2 * blob.hy,
      Math.max(0, blob.r),
    );
  if (d && d.r > 0) {
    const right = cx + bodyX + hx;
    const center = cx + d.x;
    path.moveTo(center + d.r, cy);
    path.arc(center, cy, d.r, 0, Math.PI * 2);
    // Use the SDK's bridge softness on the two tangent circles. When they
    // separate the neck pinches shut, when they meet the waist fills in.
    const gap = center - d.r - right;
    if (gap < d.k && d.k > 0) {
      const span = Math.max(0, Math.min(d.r * 0.96, Math.sqrt((d.k - gap) * d.r)));
      const a = right - hy + Math.sqrt(Math.max(0, hy * hy - span * span));
      const b = center - Math.sqrt(Math.max(0, d.r * d.r - span * span));
      const mid = (a + b) / 2,
        waist = Math.min(span, d.k - gap);
      path.moveTo(a - 1, cy - span);
      path.bezierCurveTo(mid, cy - waist, mid, cy - waist, b + 1, cy - span);
      path.lineTo(b + 1, cy + span);
      path.bezierCurveTo(mid, cy + waist, mid, cy + waist, a - 1, cy + span);
      path.closePath();
    }
  }
  return path;
}
export function paintMaterial(view, m, press = 0) {
  const { ctx: c, canvas } = view;
  const { cx, cy, hx, hy, blob, refraction: r } = m;
  const dpr = ratio();
  const path = shape(m);
  const tab = r?.tab;
  const menu = canvas.parentElement?.hasAttribute("data-glass-popup");
  const trigger = canvas.parentElement?.hasAttribute("data-glass-anchor");
  const lens = tab || menu || trigger || r?.frost < 0.92;
  const tint = trigger ? 0.075 : menu ? 0.68 : tab ? 0.17 : (r?.frost ?? 1);
  const color = menu ? [0.08, 0.19, 0.5] : trigger ? [0.8, 0.94, 1] : m.color;
  const t = r && lens && !trigger ? textures(view, m, dpr) : null;
  const x = tab ? cx : cx + (blob?.x || 0);
  const y = tab ? cy : cy + (blob?.y || 0);
  const h = blob?.hy || hy;
  c.save();
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, m.width, m.height);
  if (!trigger && !menu) {
    c.shadowColor = rgb([0.01, 0.04, 0.15], Math.min(0.22, m.shadow * 1.8));
    c.shadowBlur = Math.min(16, m.shadowSoftness * m.unit) * dpr;
    c.shadowOffsetY = Math.min(9, m.shadowOffset * m.unit) * dpr;
    c.fillStyle = rgb(color, Math.max(tint, 0.3));
    c.fill(path);
    c.shadowColor = "transparent";
  }
  c.clip(path);
  if (t) {
    const zoom = tab?.zoom || (menu ? 1.025 : 1.045);
    // Sample the same live backing and type layers as the kit's shader.
    // The tighter crop at the edge bends the reflected line around the rim.
    const draw = (layer, scale) =>
      c.drawImage(layer.canvas, x * (1 - scale), y * (1 - scale), m.width * scale, m.height * scale);
    if (menu && "filter" in c) c.filter = "blur(4px)";
    draw(t.back, tab ? 1 : zoom);
    c.filter = "none";
    if (tab) draw(t.front, zoom);
  }
  c.fillStyle = rgb(color, tint);
  c.fillRect(0, 0, m.width, m.height);
  const glow = Math.max(press, m.glow?.amount || 0);
  const shine = c.createLinearGradient(x - h, y - h, x + h, y + h);
  shine.addColorStop(0, "rgba(255,255,255," + (lens ? 0.32 : 0.085) + ")");
  shine.addColorStop(0.38, "rgba(244,252,255,.01)");
  shine.addColorStop(0.71, "rgba(26,65,128,.035)");
  shine.addColorStop(1, "rgba(200,247,255," + (lens ? 0.24 : 0.04) + ")");
  c.fillStyle = shine;
  c.fillRect(0, 0, m.width, m.height);
  if (glow > 0) {
    const gx = cx + (m.glow?.x || 0),
      gy = cy + (m.glow?.y || 0);
    const flash = c.createRadialGradient(gx, gy, 0, gx, gy, Math.max(1, hx));
    flash.addColorStop(0, rgb([1, 1, 1], Math.min(0.35, glow * 0.28)));
    flash.addColorStop(1, "#ffffff00");
    c.fillStyle = flash;
    c.fillRect(0, 0, m.width, m.height);
  }
  if ((!m.droplet && !blob) || (m.droplet?.k === 0 && m.droplet.x - m.droplet.r > m.bodyX + hx)) {
    const line = c.createLinearGradient(x - h, y - h, x + h, y + h);
    line.addColorStop(0, "#ffffffdc");
    line.addColorStop(0.33, "#ecffff44");
    line.addColorStop(0.74, "#9ecbff64");
    line.addColorStop(1, "#ffffffb4");
    c.strokeStyle = line;
    c.lineWidth = lens ? 2.4 : 1.2;
    c.stroke(path);
  }
  c.restore();
  view.drawn?.();
}

// This small driver only runs when the kit cannot acquire accelerated WebGL.
// View.step, View.lens and drive are the original control implementations.
export function softwareGlass() {
  const views = new Set(),
    drivers = new Set(),
    lights = new WeakMap();
  const pixel = canvasLayer(1, 1, 1);
  let raf = 0,
    last = 0;
  const wake = () => {
    if (!raf) raf = requestAnimationFrame(frame);
  };
  const time = (v) => Math.max(0, 1 - (performance.now() - (lights.get(v) ?? -1000)) / 270);
  function frame(now) {
    raf = 0;
    const dt = Math.max(0.001, Math.min((now - last) / 1000, 1 / 30));
    last = now;
    let moving = false;
    for (const step of [...drivers]) {
      if (step(dt)) moving = true;
      else drivers.delete(step);
    }
    for (const v of views) {
      const go = v.step(dt, false);
      if (go) moving = true;
      if (!v.visible) continue;
      const lit = time(v);
      moving ||= lit > 0;
      const dirty = v.dirty;
      v.dirty = v.repaint = false;
      if (v.grow != null && v.canvas.parentElement)
        v.canvas.parentElement.style.scale = v.grow === 1 ? "" : String(v.grow);
      const m = v.lens(dirty);
      const c = v.canvas;
      if (!m || m.width < 2 || m.height < 2) {
        v.ctx.clearRect(0, 0, c.width, c.height);
        continue;
      }
      const w = Math.round(m.width * ratio()),
        h = Math.round(m.height * ratio());
      if (c.width !== w) c.width = w;
      if (c.height !== h) c.height = h;
      for (const key of ["left", "top", "width", "height"])
        if (c.style[key] !== m[key] + "px") c.style[key] = m[key] + "px";
      paintMaterial(v, m, lit);
    }
    if (moving) wake();
  }
  return {
    add(v) {
      views.add(v);
      wake();
    },
    remove(v) {
      views.delete(v);
      paintLayers.delete(v);
    },
    prepare() {},
    wake,
    awaits: () => false,
    drive(step) {
      drivers.add(step);
      wake();
      return () => drivers.delete(step);
    },
    light(v) {
      lights.set(v, performance.now());
      wake();
    },
    lit: (v) => time(v) > 0,
    resolveColor(css) {
      pixel.clearRect(0, 0, 1, 1);
      pixel.fillStyle = "#ffffff";
      pixel.fillStyle = css;
      pixel.fillRect(0, 0, 1, 1);
      return [...pixel.getImageData(0, 0, 1, 1).data].map((x) => x / 255);
    },
  };
}
