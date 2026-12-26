import { useMemo } from "react";

// A single, small normal map shared by every moving selection. Sample inward
// at the curved rim only. The centre stays neutral so text remains crisp.
function makeRim() {
  if (!window.CanvasRenderingContext2D || !CSS.supports("backdrop-filter", "url(#workbench-rim)")) return;
  const canvas = document.createElement("canvas");
  canvas.width = 160;
  canvas.height = 80;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const map = ctx.createImageData(160, 80);
  for (let y = 0; y < 80; y++) {
    for (let x = 0; x < 160; x++) {
      const index = (y * 160 + x) * 4;
      const dx = x + .5 - Math.max(40, Math.min(120, x + .5));
      const dy = y + .5 - 40;
      const distance = Math.hypot(dx, dy);
      const strength = 120 * Math.exp(-(((distance - 36) / 6) ** 2)) / distance;
      map.data[index] = 128 - dx * strength;
      map.data[index + 1] = 128 - dy * strength;
      map.data[index + 2] = 128;
      map.data[index + 3] = 255;
    }
  }
  ctx.putImageData(map, 0, 0);
  return canvas.toDataURL();
}

export function LensFilter() {
  const source = useMemo(() => makeRim(), []);
  if (!source) return null;
  return <svg aria-hidden="true" width="0" height="0" style={{ position: "absolute", pointerEvents: "none" }}>
    <defs>
      <filter id="workbench-rim" x="0%" y="0%" width="100%" height="100%" colorInterpolationFilters="sRGB">
        <feImage href={source} preserveAspectRatio="none" x="0%" y="0%" width="100%" height="100%" result="rim" />
        <feDisplacementMap in="SourceGraphic" in2="rim" scale="8" xChannelSelector="R" yChannelSelector="G" />
      </filter>
    </defs>
  </svg>;
}
