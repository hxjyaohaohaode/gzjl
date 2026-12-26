import { describe, expect, it } from "vitest";
import { createTabBarMotion } from "./glass-rail-motion.js";

const size = { w: 304, h: 44, slots: [{ x: 42, w: 76 }, { x: 131, w: 96 }, { x: 242, w: 116 }] };

describe("glass tab motion", () => {
  it("keeps the lens visible on a one-frame tap and lets it settle", () => {
    const model = createTabBarMotion(size, 0);
    model.press({ x: 131, y: 20 });
    model.step(1 / 60);
    expect(model.release(true)).toBe(1);
    const frames = Array.from({ length: 150 }, () => model.step(1 / 60));
    expect(frames[10]!.up).toBeGreaterThan(.9);
    expect(frames[10]!.lens.grow).toBeGreaterThan(14);
    expect(frames.at(-1)).toMatchObject({ moving: false, up: 0, lens: { x: 131, w: 96, grow: 0, sy: 1 } });
  });

  it("stretches on a fast drag, pulls at the boundary and restores a cancelled selection", () => {
    const model = createTabBarMotion(size, 0);
    model.press({ x: 42, y: 20 });
    for (let i = 0; i < 24; i++) model.step(1 / 60);
    model.move({ x: 435, y: 20 });
    const drag = Array.from({ length: 20 }, () => model.step(1 / 60));
    expect(model.over).toBe(2);
    expect(Math.min(...drag.map(f => f.lens.sy))).toBeLessThan(.97);
    expect(drag.at(-1)!.bar.x).toBeGreaterThan(0);
    expect(model.release(false)).toBe(0);
    for (let i = 0; i < 240; i++) model.step(1 / 120);
    expect(model.step(1 / 120)).toMatchObject({ moving: false, lens: { x: 42, w: 76 }, bar: { x: 0, y: 0, sx: 1, sy: 1 } });
  });

  it("redirects an interrupted selection without teleporting to the new target", () => {
    const model = createTabBarMotion(size, 0);
    model.select(2);
    for (let i = 0; i < 5; i++) model.step(1 / 60);
    const before = model.step(1 / 60);
    model.select(1);
    expect(model.step(0).lens.x).toBe(before.lens.x);
    for (let i = 0; i < 120; i++) model.step(1 / 60);
    expect(model.step(1 / 60)).toMatchObject({ moving: false, lens: { x: 131, w: 96 } });
  });
});
