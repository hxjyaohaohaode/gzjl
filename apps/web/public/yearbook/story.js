// Each spread carries one fact, one object and one response. Only the
// authorised, signed-in edition is interpolated. All substitutions are text.
function humanTime(value) {
  const s = Math.max(0, Math.floor(value || 0)),
    h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60);
  return h ? h + " 小时" + (m ? " " + m + " 分" : "") : m ? m + " 分钟" : s + " 秒";
}
function html(text) {
  return String(text ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}
// An invitation is one line on the narrowest card. Never turn a missing date,
// a single contributor or a one-off late entry into a whole year's habit.
function greeting(d) {
  if (d.rest) return d.voice.invite;
  const first = dateText(d.first);
  if (d.days === 1) return first + "，还记得那天吗？";
  if (d.org)
    return d.memberCount > 1 ? "一起翻翻这 " + d.days + " 天的日历吧。" : "从 " + first + " 那天说起吧。";
  if (d.gain) return "从 " + d.gain.from + "% 到 " + d.gain.to + "%，一起回头看看吧。";
  if (d.overlap > 0 && d.voice.key === "peers") return "有 " + d.overlap + " 天，你和伙伴都在这里。";
  if (d.voice.key === "night") return "那些很晚才结束的日子，辛苦了。";
  if (d.closing?.detail) return "还记得 " + dateText(d.closing.date) + " 那天在忙什么吗？";
  return d.voice.invite;
}
function wishFor(d) {
  if (d.org && !d.rest && d.memberCount > 1) return "愿明年，我们还能一起说「做到了」。";
  if (d.gain?.to === 100) return "愿下一次说「做完了」时，也有人和你庆祝。";
  if (d.gain) return "愿你耐心做的事，新的一年都有回音。";
  return d.voice.key === "regular" && d.subject ? d.motif[2] : d.voice.wish;
}
const smallText = (s, n = 22) => {
  const a = Array.from(s || "");
  return html(a.length > n ? a.slice(0, n - 1).join("") + "…" : s);
};
function brushYear(year) {
  const figures = Array.from(
    String(year),
    (digit) =>
      '<span class="yearGlyph" aria-hidden="true" data-digit="' +
      html(digit) +
      '"><canvas width="368" height="440"></canvas></span>',
  );
  return '<span class="inkYear" role="img" aria-label="' + html(year) + '">' + figures.join("") + "</span>";
}
// The Sweep renderer samples canvases synchronously. An external SVG <use>
// would lose its referenced paths when isolated inside a captured frame.
function paintYear(root) {
  const cells = all(".yearGlyph", root);
  function write(digits) {
    for (const cell of cells) {
      if (!cell.isConnected) continue;
      const c = cell.firstChild.getContext("2d"),
        digit = cell.dataset.digit;
      if (!c) continue;
      c.setTransform(4, 0, 0, 4, 0, 0);
      c.clearRect(0, 0, 92, 110);
      c.fillStyle = getComputedStyle(cell).color;
      if (digits["n" + digit]) {
        for (const [path, rule] of digits["n" + digit]) c.fill(path, rule);
      } else {
        c.font = "108px Run";
        c.textAlign = "center";
        c.fillText(digit, 46, 94, 88);
      }
    }
  }
  write({});
  printInk().then(write);
}
function dateText(date) {
  return date ? Number(date.slice(5, 7)) + " 月 " + Number(date.slice(8, 10)) + " 日" : "";
}
// The server supplies the Beijing reporting day (Dec 31 once sealed).
// The last day with work belongs only to the memories of those records.
function reportRange(d, format = dateText, separator = " — ") {
  const end = format(d.cutoff);
  if (!d.first) return "截至 " + end;
  return d.first === d.cutoff ? end : format(d.first) + separator + end;
}
function headline(detail) {
  return (
    "<h2>" +
    detail
      .split("<br>")
      .map((part) => '<span class="titleLine">' + part + "</span>")
      .join("") +
    "</h2>"
  );
}
function artImage(id, x = 50, y = 50, w = 88, rotation = 0, extra = "") {
  return `<img class="cutout ${extra}" data-prop="${id}" draggable="false" alt="" src="${pictures[id]}" style="left:${x}%;top:${y}%;width:${w}%;--tilt:${rotation}deg">`;
}
function openingArt() {
  return (
    `<svg viewBox="0 0 360 360" class="flight" fill="none" aria-hidden="true">
    <path d="M25 245C-26 172 49 84 89 120C120 148 53 163 63 111C73 50 210 12 278 61" stroke="#ffe9a5" stroke-dasharray="5 7" stroke-width="1.6" stroke-linecap="round"/>
    <path d="M253 292Q320 266 333 195" stroke="#ffdf83" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M267 295Q310 274 326 238" stroke="#fff7d1" stroke-width="1.3" stroke-linecap="round"/>
    ${[
      [37, 170, 1],
      [115, 33, 0.63],
      [312, 126, 0.72],
      [76, 282, 0.74],
      [259, 308, 0.5],
    ]
      .map(
        ([x, y, k]) =>
          `<g transform="translate(${x} ${y}) scale(${k})"><path fill="#ffe497" d="M0-13Q1-1 10 0Q1 1 0 13Q-1 1-10 0Q-1-1 0-13"/></g>`,
      )
      .join("")}
  </svg>` +
    artImage("clock", 48.5, 51, 72, -11) +
    artImage("plane", 83, 16, 23, 3) +
    artImage("key", 75, 81, 19, 14)
  );
}
function calendarNote(f, team) {
  const month = Number(f.date.slice(5, 7));
  const you = team ? "大家" : "你";
  if (f.label === "情人节")
    return team ? "这朵花，送给那天一起忙碌的每个人。" : "也送你一朵花。谢谢那天认真的你。";
  if (month >= 11 || month <= 2)
    return team ? "想给那天的大家，一人递一杯热茶。" : "想隔着日历，递给那天的你一杯热茶。";
  if (month <= 5) return "希望那天忙完，" + you + "也有空看看路边的花。";
  if (month <= 8) return "希望忙完那天的事，" + you + "也吹到了傍晚的风。";
  return team ? "谢谢大家，把平常的一天过成了共同的回忆。" : "这一页，想留给那天认真做事的你。";
}
function projectShare(seconds, total) {
  if (!total || seconds <= 0 || seconds > total) return "";
  const share = (100 * seconds) / total;
  const value =
    share === 100
      ? "100"
      : share < 0.1
        ? "&lt;0.1"
        : share > 99.9
          ? "&gt;99.9"
          : (+share.toFixed(1)).toString();
  return (
    '<div class="value"><strong>' +
    value +
    '</strong><span><b class="percent">%</b><span class="partLabel">占总工时</span></span></div>'
  );
}
function narrate(d) {
  const team = d.org,
    me = smallText(d.name, 16),
    who = team ? "大家" : "你",
    f = d.moment,
    p = d.project,
    g = d.gain,
    voice = d.voice,
    day = dateText,
    hours = humanTime,
    last = d.closing || f,
    dates = reportRange(d),
    shared = d.sharedDay || d.calendar?.find((x) => x.together),
    paid = (!team && d.pay) || {},
    scenes = [];
  const num = (v, label = "") =>
    `<div class="value"><strong data-count="${v}">${Number(v).toLocaleString("zh-CN")}</strong><span>${label}</span></div>`;
  const span = (t) => '<span class="eyeline">' + t + "</span>";
  const head = (tag, t) => span(tag) + headline(t);
  const note = (t) => (t ? "<p>" + t + "</p>" : "");
  const hand = (t) => '<em class="inscription">' + t + "</em>";
  const line = (t) => '<strong class="answer">' + t + "</strong>";
  function add(n, title, words, art, tail, alt = "") {
    scenes[n - 1] = {
      title,
      html: `<div class="lead">${words}</div><div class="illustration" aria-hidden="true"><div class="elements">${art}</div></div><div class="tail">${tail}</div>`,
      alt,
    };
  }
  const first = (d.first && d.calendar?.find((row) => row.date === d.first)?.detail) || d.firstNote;
  const start = d.rest
    ? "很高兴见到你。"
    : d.days === 1
      ? "那天的事，<br>你还记得吗？"
      : team
        ? "今年的第一笔，<br>落在了这一天。"
        : "还记得那天，<br>你在忙什么吗？";
  add(
    1,
    "相遇",
    head(html(d.year) + " 年　 /　 写给" + me, start),
    openingArt(),
    d.rest
      ? line(html(voice.reply))
      : line(day(d.first)) +
          note(
            team
              ? d.memberCount > 1
                ? "从这天起，日历里陆续有了 " + d.memberCount + " 位伙伴的笔迹。"
                : "谢谢你，愿意陪我们翻到最开头。"
              : first
                ? "「" + smallText(first, 36) + "」"
                : d.usage?.joinedOn && d.usage.joinedOn <= d.first
                  ? day(d.usage.joinedOn) + "，你加入了团队。"
                  : "这是你今年第一天在这里记下工作。",
          ),
  );
  const average =
    d.dailyAverage >= 60 && d.dailyAverage % 60
      ? "约 " + hours(Math.round(d.dailyAverage / 60) * 60)
      : hours(d.dailyAverage);
  const hoursWhole = Math.floor(d.total / 3600),
    restMinutes = Math.floor(d.total / 60) % 60;
  const unit = hoursWhole
    ? "小时" + (restMinutes ? " " + restMinutes + " 分" : "")
    : restMinutes
      ? "分钟"
      : "秒";
  add(
    2,
    "时间",
    head(dates, team ? "把大家的工时加起来" : "你在这里记下了") +
      num(hoursWhole || restMinutes || Math.floor(d.total), unit),
    `<span class="seal">${d.days} 天</span>` +
      artImage("stamp", 49, 40, 61, -13) +
      '<span class="impact">' +
      "<i></i>".repeat(10) +
      "</span>",
    line(d.days + " 天，" + d.count + " 条工作记录。") +
      (d.days > 1
        ? note(
            (team ? "有记录的日子，团队平均每天记下 " : "有记录的日子，你平均每天记下 ") + average + "。",
          )
        : "") +
      (d.usage.timerSeconds ? note("其中 " + hours(d.usage.timerSeconds) + " 由计时器记下。") : ""),
  );
  const night = d.focus >= 22 || d.focus < 6,
    slot =
      "<span>" + pad(d.focus) + ":00</span> <span>—</span> <span>" + pad((d.focus + 1) % 24) + ":00</span>",
    peakTied = d.hour.filter((x) => x === d.hour[d.focus]).length > 1;
  const hourHeading =
    d.focus < 6
      ? "凌晨的这一小时"
      : d.focus < 9
        ? "清晨的这一小时"
        : d.focus < 12
          ? "上午的这一小时"
          : d.focus < 14
            ? "中午的这一小时"
            : d.focus < 18
              ? "下午的这一小时"
              : "晚上的这一小时";
  add(
    3,
    "作息",
    head(team ? "团队的一天" : "你的一天", hourHeading) + '<div class="timeLine">' + slot + "</div>",
    deskClock(d, night),
    line("这个时段累计 " + hours(d.hour[d.focus]) + "。") +
      note(
        peakTied
          ? "一天里，有几个时段并列最多，这是其中之一。"
          : night
            ? "夜里还在忙，辛苦啦。今晚早点休息吧。"
            : d.focus >= 11 && d.focus < 14
              ? "这一小时最忙。再忙，也记得好好吃午饭呀。"
              : "这是" + who + "最忙的一小时。歇一歇，喝口水吧。",
      ),
  );
  if (f) {
    const endDay =
      f.endDate && Date.parse(f.endDate) - Date.parse(f.date) > 86400000
        ? day(f.endDate) + " "
        : f.next
          ? "次日 "
          : "";
    const when = f.start ? f.start + " — " + endDay + f.end : team ? "团队共记下" : "你记下了";
    add(
      4,
      "那一天",
      head(
        (f.label ? html(f.label) + "　 /　 " : "") + day(f.date),
        team
          ? d.memberCount > 1
            ? "这一页，想送给<br>那天的你们。"
            : "这一页，想送给<br>那天的你。"
          : f.detail
            ? "那天，你写下了"
            : "还记得那天的你吗？",
      ) + (f.detail ? "<blockquote>「" + smallText(f.detail, 32) + "」</blockquote>" : ""),
      `<div class="calendarObject">${artImage("date", 50, 49, 80, 0)}<div class="memoryWheel" inert></div></div>` +
        (f.label === "情人节"
          ? artImage("lily", 83, 77, 27, 13)
          : [11, 12, 1, 2].includes(+f.date.slice(5, 7))
            ? artImage("orange", 82, 78, 26, 8)
            : ""),
      (f.start
        ? line(when) + note("共 " + hours(f.seconds) + (f.result ? "　 /　" + smallText(f.result, 14) : ""))
        : line(when + ' <span class="duration">' + hours(f.seconds) + "</span>。")) +
        note(calendarNote(f, team)),
    );
  }
  const topic = g?.name || p?.name || d.workType || d.subject || d.picks?.[0]?.text;
  add(
    5,
    "进展",
    head(
      g
        ? "两次记录之间"
        : p
          ? d.portfolio?.[1]?.seconds === p.seconds
            ? "并列投入最多的项目"
            : "花时间最多的项目"
          : d.workType
            ? "投入时间最多的工作类型"
            : "翻看你的记录",
      smallText(topic || d.motif[0], 23),
    ) +
      (g
        ? `<div class="progress"><b>${g.from}%</b><span>→</span><strong>${g.to}%</strong></div>`
        : p
          ? projectShare(p.seconds, d.total)
          : ""),
    projectFile(d),
    g
      ? line(day(g.start) + " 到 " + day(g.end)) +
          note(
            g.to === 100
              ? "从 " + g.from + "% 到完成。做到了，你真棒！"
              : "回头看看，你已经走了这么远。你真棒！",
          )
      : p
        ? line(who + "在这个项目上花了 " + hours(p.seconds) + "。") +
          note(
            p.done
              ? "这个项目已有 " + p.done + " 个节点完成。"
              : p.people > 1
                ? "一起做这件事的 " + p.people + " 位伙伴，辛苦啦！"
                : "",
          )
        : line(d.picks?.length ? day(d.picks.at(-1).date) : html(voice.reply)) +
          note(d.picks?.length ? "「" + smallText(d.picks.at(-1).text, 32) + "」" : ""),
  );
  const cleared = d.locked + d.approved;
  const other = d.count - cleared - d.pending - (d.returned || 0) - (d.unsubmitted || 0);
  add(
    6,
    "回音",
    head(team ? "团队工作记录" : "你的工作记录", cleared ? "已经确认了" : "还在等审批的有") +
      num(cleared || d.pending, "条"),
    logbook(d),
    line(
      [
        d.approved && "已批准 " + d.approved,
        d.locked && "已锁定 " + d.locked,
        d.pending && "待审核 " + d.pending,
        d.returned && "已退回 " + d.returned,
        d.unsubmitted && "未提交 " + d.unsubmitted,
        other > 0 && "其他 " + other,
      ]
        .filter(Boolean)
        .map((t) => `<span class="statusCount">${t}</span>`)
        .join(""),
    ) +
      note(
        cleared === d.count
          ? team
            ? "大家写下的每一条，都收到了确认。"
            : "你写下的每一条，都收到了确认。"
          : team
            ? "谢谢大家，忙完了还愿意把这些点滴记下来。"
            : "忙完手上的事，还记得给这一天留一笔。",
      ) +
      hand(team ? "大家辛苦啦！" : me + "，辛苦啦！"),
  );
  const joint = !team && d.overlap > 0;
  add(
    7,
    "并肩",
    head(
      team ? "我们的团队" : joint ? "你和伙伴们" : "在同一个项目里",
      team ? "这一年，<br>一起做事的有" : joint ? "你和伙伴都<br>留下记录的日子" : "你认领了",
    ) +
      num(
        team ? d.memberCount : joint ? d.overlap : p?.mine || 0,
        team ? "位伙伴" : joint ? "天" : "个项目节点",
      ),
    '<svg viewBox="0 0 360 360" class="orbits"><path d="M20 245C0 152 313 26 342 110S60 314 20 245Z"/><circle cx="58" cy="267" r="6"/><circle cx="290" cy="88" r="4"/></svg>' +
      artImage("links", 50, 50, 72, -4),
    joint
      ? line(shared ? day(shared.date) + "，也是其中一天。" : "你们都在同一天写下了工作。") +
          note(
            shared?.detail && shared.detail !== first
              ? "那天，你写的是「" + smallText(shared.detail) + "」。"
              : "翻开你的日历，会发现这些日子里也有伙伴的笔迹。",
          )
      : line(
          team
            ? d.peakMonth
              ? Number(d.peakMonth) + " 月，大家投入的时间最多。"
              : "共留下 " + d.count + " 条记录。"
            : smallText(p?.name),
        ) +
          note(
            team && d.peakMonth
              ? "这个月，团队合计记录了 " +
                  hours(d.months.find((row) => row.month === d.peakMonth)?.seconds) +
                  "。"
              : html(voice.reply),
          ),
  );
  const rows = billRows(d);
  const printed = rows
    .map(([k, v]) => "<div><span>" + html(k) + "</span><b>" + html(v) + "</b></div>")
    .join("");
  add(
    8,
    "年度账单",
    head(
      team ? "团队工时" : "你的年度账单",
      paid.settled?.length
        ? "这一年的结算，<br>给你留一份。"
        : team
          ? "这一年的工时，<br>替大家留一份。"
          : "这一年的付出，<br>给你留一张存根。",
    ),
    `<div class="bill"><div class="receipt"><div class="ticketTitle">时序 <b>${d.year}</b></div><div class="ticketName">${me}　 /　 ${team ? "团队工时" : "年度账单"}</div><div class="ticketRows">${printed}</div><div class="ticketEnd">${dates || html(d.year) + " 年"}<i></i></div></div></div>`,
    line(
      cleared
        ? "已有 " + cleared + " 条工作记录获确认。"
        : paid.expenses
          ? "有 " + paid.expenses + " 笔报销获批准。"
          : "这是你今年的结算记录。",
    ) +
      note(
        team
          ? "这张存根，留给一起做事的伙伴。"
          : d.weekend
            ? "周末也记下了 " + hours(d.weekend) + "。<br>愿你也有睡到自然醒的早晨。"
            : "忙完手里的事，也给自己留点时间。",
      ),
    rows.map((r) => r.join(" ")).join("，"),
  );
  // The ninth scene is the actual sheet. It remains legible until the next swipe.
  scenes[8] = {
    title: "这一年",
    html: '<canvas class="wholePage" aria-hidden="true"></canvas>',
    alt:
      d.name +
      "，" +
      d.year +
      " 年，" +
      d.motif[0] +
      "。" +
      (last?.detail || p?.name || "") +
      "。" +
      d.days +
      " 天，" +
      hours(d.total),
  };
  const specific = team
    ? p?.name
      ? "翻到「" + smallText(p.name, 22) + "」，大家在这里留下了 " + hours(p.seconds) + " 的工作记录。"
      : "从 " +
        day(d.first) +
        " 到 " +
        day(d.cutoff) +
        "，" +
        d.memberCount +
        " 位伙伴一共写下了 " +
        d.count +
        " 条记录。"
    : last?.detail
      ? day(last.date) + "，你写下了「" + smallText(last.detail, 35) + "」。"
      : g
        ? "你把「" + smallText(g.name) + "」从 " + g.from + "% 做到了 " + g.to + "%。"
        : p
          ? "你在「" + smallText(p.name) + "」上花了 " + hours(p.seconds) + "。"
          : "从 " + day(d.first) + " 到 " + day(d.cutoff) + "，你留下了 " + d.count + " 条记录。";
  const echo = team
    ? d.usage.reviews
      ? "这一年，你处理了 " + d.usage.reviews + " 次审批。谢谢你花时间，给伙伴们一个答复。"
      : d.memberCount > 1
        ? "这封信，也想寄给每一位一起做事的伙伴。能和你们一起度过这一年，真好。"
        : "谢谢你，愿意花时间记下这一年的事。"
    : voice.key === "night"
      ? html(voice.reply)
      : first && first !== last?.detail && d.first !== last?.date
        ? "再往前翻到 " +
          day(d.first) +
          "，你写的是「" +
          smallText(first, 32) +
          "」。谢谢你，愿意把这些日子一一记下。"
        : d.subject && voice.key === "regular"
          ? html(d.motif[1])
          : html(voice.reply);
  add(
    10,
    "一封回信",
    head("时序来信　 /　 " + d.year, me + "，") +
      `<p class="letterBody"><span>${specific}</span><span>${echo}</span></p>`,
    artImage("letter", 50, 50, 82, -5),
    hand(
      team
        ? "大家辛苦了。"
        : voice.key === "night"
          ? "今晚，早点休息。"
          : echo.includes("辛苦")
            ? "谢谢你的用心。"
            : "这一年，你辛苦了。",
    ),
  );
  const wish = html(wishFor(d));
  add(
    11,
    "新年",
    span(me + "　 /　 新的一年") + brushYear(d.year + 1) + headline("新年快乐！"),
    artImage("sprout", 50, 50, 72, 1),
    line(wish) +
      `<div class="actions"><div class="saveHost"><button id="save">保存纪念卡</button></div><button id="again" class="again">再看一遍</button></div>`,
  );
  return scenes;
}

function billRows(d) {
  const paid = (!d.org && d.pay) || {},
    hours = humanTime;
  return [
    d.lockedSec && ["已锁定工时", hours(d.lockedSec)],
    d.okSec && ["已批准工时", hours(d.okSec)],
    paid.expenses && ["已批准报销", paid.expenses + " 笔"],
    paid.support?.length && ["结算项目", paid.support.join(" · ")],
    ...(paid.settled || []).map((x) => ["已结算", x.currency + " " + x.amount]),
  ].filter(Boolean);
}
