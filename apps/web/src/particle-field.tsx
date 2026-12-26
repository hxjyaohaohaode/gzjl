import { useEffect, useRef } from "react";
import { useMotionPreference } from "./motion-preference.js";

// A small procedural dot matrix behind the empty-state icon. The first wave
// settles, then the canvas sleeps until a pointer approaches it again.
export function ParticleField({ loading = false }: { loading?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const { reduced } = useMotionPreference();
  useEffect(() => {
    const canvas = ref.current!;
    const host = canvas.parentElement!;
    if (reduced || !window.CanvasRenderingContext2D) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const width = 256, height = 72;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    ctx.scale(ratio, ratio);
    let frame = 0, started = performance.now(), x0 = width / 2, y0 = height / 2;
    let visible = true;
    const paint = (now: number) => {
      frame = 0;
      if (!visible || document.hidden) return;
      const t = (now - started) / 1000;
      ctx.clearRect(0, 0, width, height);
      for (let y = 4; y < height; y += 8) {
        for (let x = 4; x < width; x += 8) {
          const radius = Math.hypot(x - x0, y - y0);
          const fade = Math.max(0, 1 - Math.hypot((x - 128) / 128, (y - 36) / 39));
          if (fade === 0) continue;
          const travel = loading ? (t * 175) % 330 - 40 : t * 192;
          const dist = loading ? x - travel + y * .35 : radius - travel;
          const crest = Math.exp(-((dist / 23) ** 2));
          const pulse = .5 + .5 * Math.sin(x * 39 + y * 3);
          const half = .95 + crest * (1.2 + pulse);
          ctx.globalAlpha = Math.sqrt(fade) * (.17 + .63 * crest);
          ctx.beginPath();
          ctx.roundRect(x - half, y - half - crest * 3, half * 2, half * 2, half * .5);
          ctx.fill();
        }
      }
      if (loading || t < 1.65) frame = requestAnimationFrame(paint);
    };
    const ripple = (e?: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      if (e && (e.clientY < rect.top - 12 || e.clientY > rect.bottom + 12)) return;
      x0 = e ? Math.max(0, Math.min(width, (e.clientX - rect.left) / rect.width * width)) : 128;
      y0 = e ? Math.max(0, Math.min(height, e.clientY - rect.top)) : 36;
      ctx.fillStyle = getComputedStyle(canvas).color;
      started = performance.now();
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const onResume = () => { if (!document.hidden && visible) ripple(); };
    const observer = new IntersectionObserver(entries => {
      visible = entries.some(entry => entry.isIntersecting);
      if (visible) ripple();
    });
    observer.observe(canvas);
    document.addEventListener("visibilitychange", onResume);
    host.addEventListener("pointerenter", ripple);
    host.addEventListener("pointerdown", ripple);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      document.removeEventListener("visibilitychange", onResume);
      host.removeEventListener("pointerenter", ripple);
      host.removeEventListener("pointerdown", ripple);
    };
  }, [loading, reduced]);
  return <canvas className="particle-field" ref={ref} aria-hidden="true" />;
}
