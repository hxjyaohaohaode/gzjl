// The physical objects and their inscriptions are separate motion targets.
// Everything readable on them comes from the same edition as the text column.
function glints(points, color) {
  return (
    '<svg class="glints" viewBox="0 0 360 360" fill="' +
    color +
    '">' +
    points
      .map(
        ([x, y, r]) =>
          '<g transform="translate(' +
          x +
          " " +
          y +
          ") scale(" +
          r +
          ')"><path d="M0-12Q1-1 10 0Q1 1 0 12Q-1 1-10 0Q-1-1 0-12"/></g>',
      )
      .join("") +
    "</svg>"
  );
}
function deskClock(d, night) {
  const top = Math.max(...d.hour, 1);
  const tick = 310 / 24;
  const bars = d.hour
    .map((v, i) => {
      const h = v > 0 ? Math.max(6, (50 * v) / top) : 3;
      const x = 25 + (i + 0.5) * tick;
      const color = v === top ? "#ffb22d" : v ? "#fff4c9" : "#d9ebff63";
      return `<rect class="hourMark" data-hour="${i}" x="${x - 3.9}" y="${302 - h}" width="7.8" height="${h}" ry="${Math.min(3.9, h / 2)}" fill="${color}"/>`;
    })
    .join("");
  const ticks = [0, 6, 12, 18, 24]
    .map((hour) => `<text x="${25 + hour * tick}" y="326">${pad(hour)}</text>`)
    .join("");
  const digits = Array.from(
    pad(d.focus) + "00",
    (n, i) => `<span class="flipDigit" style="left:${[9, 28.9, 52.7, 72.6][i]}%"><b>${n}</b></span>`,
  ).join("");
  return (
    `<div class="deskClock">
    <div class="clockShell"><i class="bellSwitch"></i><i class="clockGlass"></i><i class="dialFace"></i></div>
    ${digits}<i class="timeColon"></i>
    </div>
    <svg class="hourScale" fill="#fff5cc" viewBox="0 0 360 360">
      ${bars}<g text-anchor="middle" font-size="13" font-family="NS" font-weight="600">${ticks}</g>
    </svg>` +
    glints(
      [
        [46, 62, 0.66],
        [284, 53, 0.91],
        [317, 82, 0.47],
        [17, 203, 0.59],
      ],
      "#ffdf8f",
    ) +
    (night ? artImage("lamp", 88, 45, 24, 7) : artImage("coffee", 84, 56, 26, -13))
  );
}
function projectFile(d) {
  const p = d.project,
    g = d.gain;
  const end = g?.end || d.last;
  const date = end ? end.slice(5).replace("-", ".") : String(d.year);
  const project = !g && p?.total > 0 && Number.isFinite(p.progress);
  const title = g ? date + "  ·  任务进度" : project ? "项目进度" : p ? "项目工时" : "工作记录";
  const amount = g ? g.to + "%" : project ? p.progress + "%" : p ? humanTime(p.seconds) : date;
  const score = g ? g.to : project ? p.progress : null;
  return (
    `<div class="projectSlip">
    <div class="filePaper"></div>
    <span class="slipName">${title}</span>
    <b class="slipCount${score == null ? " long" : ""}">${html(amount)}</b>
    ${score != null ? `<i class="progressTrack"><b style="width:${clamp(score, 0, 100)}%"></b></i>` : ""}
    <i class="paperClip"></i>
    </div>` +
    artImage("folder", 46, 62, 67, -5) +
    artImage("pen", 77, 58, 47, -16) +
    glints(
      [
        [52, 83, 1.04],
        [311, 95, 0.66],
        [26, 185, 0.67],
        [297, 275, 1.03],
        [315, 260, 0.38],
      ],
      "#ffdf86",
    )
  );
}
function logbook(d) {
  const total = d.count.toLocaleString("zh-CN");
  return (
    `<div class="workSheets">
    <div class="underSheet"></div>
    <div class="workPaper"></div>
    <span class="logHeading">${d.year}　/　工作记录</span>
    <strong class="logTotal" style="font-size:${Math.min(27, 105 / total.length)}cqw">${total} <small>条</small></strong>
    <i class="logRule"></i><i class="logRule short"></i>
    <i class="paperClip"></i>
    </div>` +
    artImage("check", 68, 62, 54, 4) +
    glints(
      [
        [32, 102, 0.67],
        [281, 53, 1.13],
        [306, 81, 0.49],
        [272, 294, 1],
        [53, 301, 0.78],
      ],
      "#ea8721",
    ) +
    `<svg class="cheers" viewBox="0 0 360 360" fill="none" stroke-linecap="round">
      <path stroke="#f29319" stroke-width="5" d="M80 51l-4-17"/>
      <path stroke="#ef5c29" stroke-width="6" d="M61 65 47 50"/>
      <path stroke="#f29319" stroke-width="4" d="M48 81 30 78"/>
      <path stroke="#ee7021" stroke-width="4.5" d="m293 250 17 11"/>
      <path stroke="#154ae3" stroke-width="4" d="m305 228 19 3"/>
    </svg>`
  );
}
