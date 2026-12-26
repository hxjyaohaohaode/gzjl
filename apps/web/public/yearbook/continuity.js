// 跨幕接力。锚点总是取舞台上的实际比例，回滑时交换起点和终点。
function connect(n, prev, dir, instant) {
  if (instant || !prev || Math.abs(n - prev) !== 1) return;
  const step = Math.max(n, prev),
    l = el("bridge");
  const start = (x, y, w, h, r, c, b = 2) => ({ x, y, w, h, r, c, b });
  const key = (x, y, w, h, r, c, b) => start(x, y, w, h, r, c, b);
  const sets = [];
  function add(a, b, k = 0, delay = 0, duration = 715) {
    const item = document.createElement("i");
    l.appendChild(item);
    item.style.background = a.c;
    const init = n > prev ? a : b,
      dest = n > prev ? b : a;
    sets.push((u) => {
      let t = clamp((u - delay) / duration),
        q = smootherstep(t),
        arc = Math.sin(q * Math.PI),
        x = mix(init.x, dest.x, q),
        y = mix(init.y, dest.y, q);
      item.style.width = mix(init.w, dest.w, q) + "px";
      item.style.height = mix(init.h, dest.h, q) + "px";
      item.style.borderRadius = mix(init.b, dest.b, q) + "px";
      item.style.opacity = 0.88 * smooth(0, 0.13, t) * (1 - smooth(0.68, 1, t));
      item.style.transform =
        "translate3d(" +
        (x + arc * k) +
        "px," +
        (y - arc * (step === 6 ? 79 : 23)) +
        "px,0) translate(-50%,-50%) rotate(" +
        mix(init.r, dest.r, q) +
        "deg) rotateY(" +
        arc * 22 +
        "deg)";
      if (t === 1) item.remove();
    });
  }
  if (step === 3) {
    // Sample actual month-card positions. Months with no records never seed a transition.
    const bounds = stage.getBoundingClientRect();
    const anchors = all(".month", tracks).map((b) => {
      const r = b.getBoundingClientRect();
      return {
        x: (r.x + r.width / 2 - bounds.x) / fit,
        y: (r.y + r.height / 2 - bounds.y) / fit,
      };
    });
    const count = data.months.length;
    if (!count) return;
    for (let i = 0; i < 24; i++) {
      if (!data.hour[i]) continue;
      let j = Math.floor((i * count) / 24),
        a = (i * Math.PI) / 12,
        rr = (wide ? 505 : 346) / 452;
      let x = (wide ? 842 : 204) + Math.sin(a) * rr * 145,
        y = (wide ? 292 : 332) - Math.cos(a) * rr * 145;
      const c = ["#fff5df", "#7996ff", "#ff9262", "#5776fd"][j % 4];
      const origin = anchors[j] || {
        x:
          (wide ? 627 : 22) +
          (((j % 6) + 0.5) * (wide ? 461 : 363)) / Math.min(count, 6),
        y: (wide ? 310 : 518) + (count > 6 ? (j < 6 ? -42 : 42) : 0),
      };
      add(
        key(
          origin.x + ((i % 3) - 1) * 6,
          origin.y,
          8,
          wide ? 119 : 91,
          -6,
          c,
          4,
        ),
        key(
          x,
          y,
          9 * rr,
          rr * (12 + (data.hour[i] * 66) / Math.max(...data.hour)),
          i * 15,
          "#fff",
          8,
        ),
        35 * Math.sin(a),
        i * 8,
        680,
      );
    }
  } else if (step === 4) {
    const x = wide ? 842 : 204,
      y = wide ? 292 : 332;
    for (let i = 0; i < 3; i++) {
      const ring = document.createElement("em");
      l.appendChild(ring);
      const from = wide ? 474 - i * 56 : 320 - i * 34;
      sets.push((ms) => {
        let u = clamp((ms - i * 56) / 764),
          p = smooth(0, 1, u);
        if (dir < 0) p = 1 - p;
        ring.style.cssText =
          "width:" +
          from +
          "px;height:" +
          from +
          "px;opacity:" +
          Math.sin(Math.PI * u) * 0.64 +
          ";transform:translate(" +
          mix(x, wide ? 778 : 242, p) +
          "px," +
          mix(y, wide ? 294 : 284, p) +
          "px) translate(-50%,-50%) scale(" +
          (1 - p * 0.6) +
          ") rotate(" +
          p * 64 +
          "deg);border-radius:" +
          mix(50, 4, p) +
          "%";
        if (u === 1) ring.remove();
      });
    }
  } else if (step === 5 || step === 6) {
    for (
      let i = 0;
      i <
      Math.min(
        3,
        Math.max(
          1,
          data.picks.length ||
            data.project?.stages?.length ||
            data.months.length,
        ),
      );
      i++
    ) {
      const sheet = key(
        (wide ? 825 : 203) + (i - 1) * 8,
        (wide ? 125 : 276) + i * (wide ? 107 : 88),
        wide ? 444 : 345,
        wide ? 92 : 76,
        -8 + i * 3,
        i === 1 ? "#ffe1a2" : "#fff8ed",
        7,
      );
      const date = key(
        wide ? 776 : 243,
        wide ? 319 : 310,
        wide ? 274 : 158,
        wide ? 188 : 124,
        wide ? -8 : 7,
        "#fff5da",
        6,
      );
      const row = key(
        (wide ? 81 : 82) + i * (wide ? 157 : 116),
        wide ? 331 : 456,
        wide ? 160 : 120,
        14,
        0,
        "#244bff",
        10,
      );
      add(
        step === 5 ? date : sheet,
        step === 5 ? sheet : row,
        [-38, 6, 45][i],
        i * 72,
        702,
      );
    }
  } else if (step === 7) {
    for (let i = 0; i < 18; i++) {
      const x = (wide ? 27 : 31) + i * (wide ? 25.8 : 19),
        y = wide ? 331 : 457;
      const target = O
        ? key(
            (wide ? 750 : 145) + (i % 5) * (wide ? 23 : 13),
            (wide ? 100 : 321) + Math.floor(i / 5) * (wide ? 37 : 22),
            wide ? 18 : 10,
            wide ? 24 : 16,
            0,
            "#ffbf6d",
          )
        : key(
            (wide ? 647 : 76) + i * (wide ? 14 : 10),
            wide ? 170 : 367,
            wide ? 10 : 7,
            wide ? 36 : 24,
            0,
            "#ffbf6d",
          );
      add(
        key(x, y, wide ? 25 : 19, 17, 0, i < 14 ? "#7198ff" : "#ff9044", 4),
        target,
        (i - 9) * 6,
        i * 12,
        677,
      );
    }
  } else if (step === 8) {
    for (let i = 0; i < 4; i++) {
      add(
        key(
          wide ? 864 : 230,
          (wide ? (O ? 135 : 172) : O ? 320 : 366) + i * (wide ? 46 : 33),
          wide ? 358 : 280,
          12,
          0,
          "#ffc565",
          3,
        ),
        key(
          wide ? 839 : 206,
          (wide ? 171 : 250) + i * (wide ? 72 : 50),
          wide ? 405 : 321,
          4,
          -3,
          "#fff",
          3,
        ),
        -36 + i * 13,
        55 * i,
        631,
      );
    }
  }
  if (sets.length) return (ms) => sets.forEach((f) => f(ms));
}
function sweep(step, p, dir, focus) {
  if (p >= 1) return "";
  let k = smooth(0, 1, p);
  if (step === 2 || step === 8) {
    const w = k * 146 - 22;
    return dir === 1
      ? "polygon(-10% " +
          (124 - w) +
          "%,110% " +
          (88 - w) +
          "%,110% 110%,-10% 110%)"
      : "polygon(-10% -10%,110% -10%,110% " +
          (w - 14) +
          "%,-10% " +
          (w + 22) +
          "%)";
  }
  if (step === 5 || step === 6) {
    let z = (1 - k) * 137;
    return dir === 1
      ? "polygon(" + z + "% 0,110% 0,110% 100%," + (z - 34) + "% 100%)"
      : "polygon(-10% 0," +
          (134 - z) +
          "% 0," +
          (100 - z) +
          "% 100%,-10% 100%)";
  }
  if (step === 10) {
    let w = 225 * k;
    return "polygon(-5% 105%, -5% " + (110 - w) + "%, " + (w - 10) + "% 105%)";
  }
  return "circle(" + 146 * k + "% at " + focus[0] + "% " + focus[1] + "%)";
}
