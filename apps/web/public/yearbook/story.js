// Only values selected by the signed-in workbench may enter this frame.
function humanTime(value) {
  const h = Math.floor(value / 3600),
    m = Math.floor((value % 3600) / 60);
  return h
    ? h + " 小时" + (m ? " " + m + " 分" : "")
    : m
      ? m + " 分钟"
      : value + " 秒";
}
function narrate(d) {
  const org = d.org,
    voice = d.voice,
    usage = d.usage || {},
    short = (s, n = 12) => {
      const t = Array.from(s || "");
      return t.length > n ? t.slice(0, n - 1).join("") + "…" : t.join("");
    };
  const esc = (s) =>
    String(s ?? "").replace(
      /[&<>"']/g,
      (x) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[x],
    );
  const name = esc(short(d.name, 10)),
    p = d.project,
    f = d.moment,
    days = d.days,
    matched = d.overlap;
  const day = (s) =>
    s ? Number(s.slice(5, 7)) + " 月 " + Number(s.slice(8, 10)) + " 日" : "";
  const qty = (s) => {
    const h = Math.floor(s / 3600),
      m = Math.floor((s % 3600) / 60);
    return [
      h || m || s,
      h ? "小时" + (m ? " " + m + " 分" : "") : m ? "分钟" : "秒",
    ];
  };
  const dur = (s) => qty(s).join(" "),
    str = (s) => esc(short(s, 19));
  const epoch = f
    ? day(f.date) + (f.label ? "　 /　" + esc(short(f.label, 9)) : "")
    : "";
  const block = (a, b, html, cl = "", t = 0) =>
    `<div class="piece ${cl}" style="--px:${a[0]}px;--py:${a[1]}px;--pw:${a[2] || 366}px;--wx:${b[0]}px;--wy:${b[1]}px;--ww:${b[2] || 550}px" data-t="${t}">${html}</div>`;
  const mark = (t) => '<span class="kicker">' + t + "</span>";
  const title = (t) =>
    "<h2>" +
    t
      .split("|")
      .map((s) => '<span class="ln">' + s + "</span>")
      .join("") +
    "</h2>";
  const note = (t) => '<p class="note">' + t + "</p>";
  const hand = (t) => '<strong class="hand">' + t + "</strong>";
  const big = (v, u = "", cl = "") =>
    `<div class="big ${cl} len${String(v).length}"><i class="digits" data-number="${v}">${v}</i>${u ? "<span>" + u + "</span>" : ""}</div>`;
  const top = (k, t, b = "", cl = "") =>
    block(
      [22, 13],
      [17, 69, 564],
      mark(k) + title(t) + (b ? note(b) : ""),
      cl,
      85,
    );
  const sections = [];
  const put = (i, label, html, extra) => {
    sections[i - 1] = { title: label, html, extra };
  };
  const minutes = d.total,
    brief = d.rest,
    team = d.memberCount;
  const result =
    f?.result &&
    /^(已完成|完成了|已解决|已上线|已提交|已交付|已修复|测试通过|已通过|通过|完成)$/.test(
      f.result,
    )
      ? f.result
      : "";
  const mainKey = brief
    ? "见到你真好"
    : result
      ? esc(result)
      : d.gain
        ? "有进展了"
        : voice.key === "first"
          ? "遇见你"
          : voice.key === "return"
            ? "又见面啦"
            : voice.key === "learn"
              ? "学了新招"
              : voice.key === "night"
                ? "辛苦了"
                : d.subject
                  ? esc(d.motif[0])
                  : "这一年";
  const backstory = brief
    ? voice.reply
    : org
      ? "这一年，有这么多天|大家在这里记下了工作。"
      : result && f.start
        ? day(f.date) +
          "，你忙了 " +
          dur(f.seconds) +
          "。|收工时，你写下了这几个字。"
        : d.gain
          ? "从 " +
            d.gain.from +
            "% 到 " +
            d.gain.to +
            "%，|还记得当时的样子吗？"
          : voice.key === "return"
            ? day(d.first) + "，再到 " + day(d.last) + "。|又见到你，真好。"
            : voice.key === "night"
              ? "深夜和清晨的时间里，|想先跟你说声谢谢。"
              : day(d.first) + "，|你写下了这一年的第一笔。";
  const first =
    org && !brief
      ? big(days, "天", "mega")
      : '<h2 class="display mainword">' + mainKey + "</h2>";
  const evidence =
    result && f.start
      ? "「" + str(f.detail) + "」"
      : d.gain
        ? "「" + esc(d.gain.name) + "」"
        : voice.key === "night"
          ? "晚十点到早六点，累计 " + dur(d.night) + "。"
          : voice.key === "first"
            ? voice.reply
            : voice.key === "return"
              ? "从 " +
                Number(d.first.slice(5, 7)) +
                " 月到 " +
                Number(d.last.slice(5, 7)) +
                " 月，一共 " +
                d.months.length +
                " 个月有你的记录。"
              : d.subject && d.matches
                ? "有 " +
                  d.matches +
                  " 条记录，说的都是" +
                  esc(d.subject) +
                  "。"
                : "接下来，想陪你一起翻翻。";
  put(
    1,
    "相遇",
    block(
      [23, 23],
      [19, 103, 560],
      mark(
        name +
          "　 /　" +
          (usage.joinedOn && !org
            ? usage.joinedOn.replaceAll("-", ".") + " 加入团队"
            : brief
              ? "今天过得好吗"
              : org
                ? "和团队一起走过"
                : result
                  ? "你写下的结果"
                  : "你的这一年"),
      ) + first,
      "headline",
      70,
    ) +
      block(
        [23, 515, 363],
        [21, 375, 556],
        title(backstory) +
          note(
            brief
              ? hand("辛苦了，记得休息。")
              : org
                ? team > 1
                  ? "把 " + team + " 位伙伴的日历合在一起，才看见这一年。"
                  : "谢谢每一位认真做事的伙伴。"
                : evidence,
          ),
        "intro",
        520,
      ),
  );
  const mmax = Math.max(1, ...d.months.map((m) => m.seconds));
  const cards = d.months
    .map(
      (m, i) =>
        `<button class="month" data-month="${i}" style="--i:${i};--ratio:${m.seconds / mmax}" aria-label="${+m.month} 月 ${dur(m.seconds)}"><small>${m.month} 月</small><b>${qty(m.seconds)[0]}<em>${m.seconds >= 3600 ? "h" : m.seconds >= 60 ? "m" : "s"}</em></b><span></span></button>`,
    )
    .join("");
  const modes = [];
  if (d.dailyAverage && d.days > 1)
    modes.push(
      (org ? "团队日均 " : "日均 ") +
        humanTime(d.dailyAverage) +
        "（按记录日）",
    );
  if (d.averageSession && d.count > 1)
    modes.push("每条记录平均 " + humanTime(d.averageSession) + "。");
  if (usage.activityDays)
    modes.push("有 " + usage.activityDays + " 天，你在时序处理工作。");
  if (usage.timerSeconds)
    modes.push(
      (org ? "团队" : "你") + "用计时器记下了 " + dur(usage.timerSeconds),
    );
  if (d.months.length > 1)
    modes.push("翻到 " + Number(d.peakMonth) + " 月，有 " + dur(mmax) + "。");
  const insight = modes.length
    ? '<button class="usage" aria-label="切换记录方式与月份细节"><span>' +
      modes[0] +
      "</span>" +
      (modes.length > 1 ? '<i aria-hidden="true">↻</i>' : "") +
      "</button>"
    : "";
  put(
    2,
    "有记录的月份",
    top(
      day(d.first) + "　 /　这一年的起点",
      org
        ? "大家一起投入了"
        : voice.key === "learn"
          ? "一路学，一路做"
          : "这些时间，都有你。",
      "",
      "begin",
    ) +
      block(
        [16, 114],
        [11, 181, 609],
        big(...qty(minutes), "hours"),
        "totals",
        218,
      ) +
      block(
        [22, 299],
        [19, 405, 556],
        title(d.count + " 条记录，分布在 " + days + " 天里。") + insight,
        "fact",
        595,
      ) +
      block(
        [22, 435, 363],
        [627, 192, 461],
        '<div class="months ' +
          (d.months.length > 6 ? "many" : "") +
          '">' +
          cards +
          '</div><div class="legend" id="monthInfo">轻点月份，看看周几投入的时间最多</div>',
        "monthsWrap",
        365,
      ),
    modes,
  );
  const h = d.focus,
    part =
      h < 5
        ? "凌晨"
        : h < 9
          ? "清晨"
          : h < 12
            ? "上午"
            : h < 14
              ? "中午"
              : h < 18
                ? "下午"
                : "晚上";
  const period =
    String(h).padStart(2, "0") +
    ":00 — " +
    String(h + 1).padStart(2, "0") +
    ":00";
  const weekday = ["一", "二", "三", "四", "五", "六", "日"],
    peakWeek = d.week.indexOf(Math.max(...d.week));
  put(
    3,
    "昼夜",
    top(
      "工作时段　 /　按北京时间",
      org
        ? "把团队的时间|放到同一只表上。"
        : "把 <em>" + days + " 天</em> 的时间|放到同一只表上。",
      "",
      "focus",
    ) +
      block(
        [31, 153, 346],
        [587, 37, 506],
        '<div class="dial" aria-label="拖动时段查看累计时间"><canvas></canvas><div class="dialtext"><small>累计时长</small><div class="readout"></div><div class="dialstamp"></div></div></div>',
        "time",
        115,
      ) +
      block(
        [22, 545],
        [18, 316, 505],
        title(
          voice.key === "night"
            ? "忙到这么晚，辛苦了。"
            : part + "，工作时间最集中。",
        ) +
          note(
            period +
              "　·　" +
              dur(d.hour[h]) +
              (voice.key === "night" ? "<br>下回累了，记得叫我们搭把手。" : ""),
          ) +
          '<div class="scrub">沿表盘滑动查看其他时段</div>',
        "dialnote",
        724,
      ),
  );
  if (f) {
    const lead = org
      ? "把大家的时间加起来，|这一天有这么长。"
      : f.kind
        ? "还记得吗？那天，|你在忙<em>" + esc(f.kind) + "。</em>"
        : f.detail
          ? "那一天，|你是这样写的。"
          : "翻到这一天，|想对你说声辛苦了。";
    const words = f.start
      ? '<div class="when">' +
        f.start +
        " <span>→</span> " +
        f.end +
        "</div>" +
        note("「" + esc(short(f.detail, 32)) + "」") +
        '<div class="annotation">' +
        (f.next ? "跨日记录　·　" : "") +
        dur(f.seconds) +
        (f.result ? "　 /　" + esc(f.result) : "") +
        "</div>"
      : '<div class="when">' +
        qty(f.seconds)[0] +
        "<small>" +
        qty(f.seconds)[1] +
        "</small></div>" +
        note(
          org
            ? "这是大家各自投入的时间之和。<br>谢谢这一天里，认真做事的每个人。"
            : "这一天的时间，记在这里了。<br>辛苦了，记得给自己留一点空闲。",
        );
    put(
      4,
      "日历",
      top(epoch, lead, "", "winter") +
        block([22, 430, 366], [18, 280, 573], words, "solstice", 545) +
        block([22, 611, 366], [18, 494, 500], '<button type="button" class="findDay" aria-haspopup="dialog"><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v5M17 3v5M3 11h18M8 16h3"/></svg>换一天看看<span>⌄</span></button>', "daySelect", 730),
    );
  }
  let slips = [];
  const progress = d.gain,
    spread =
      !progress && d.portfolio.length > 1 && (!p || p.seconds < 0.65 * d.total);
  const stages = org && p?.stages?.filter((x) => x.value > 0);
  if (progress)
    slips = [
      [progress.from + "%", day(progress.start), "较早的一次填报"],
      [progress.to + "%", day(progress.end), "最近一次填报"],
    ];
  else if (spread)
    slips = d.portfolio.map((a) => [
      qty(a.seconds)[0] +
        (a.seconds >= 3600 ? "h" : a.seconds >= 60 ? "m" : "s"),
      a.name,
      dur(a.seconds),
    ]);
  else if (stages?.length)
    slips = stages
      .slice(0, 3)
      .map((a) => [Number(a.value.toFixed(2)) + "%", a.label, "当前阶段进度"]);
  else if (d.picks.length)
    slips = d.picks.map((r) => [
      r.date.slice(5).replace("-", "."),
      r.text,
      r.label,
    ]);
  else
    slips = d.months
      .slice(-3)
      .map((r) => [+r.month + " 月", dur(r.seconds), "当月工作时长"]);
  const folioTitle = progress
    ? "两次填报之间，|这件事又往前走了。"
    : spread
      ? "好几件事，|都有" + (org ? "大家" : "你") + "的一份。"
      : p
        ? org
          ? "这个项目里，有大家的|<em>" + dur(p.seconds) + "。</em>"
          : "<em>" + dur(p.seconds) + "</em>，|花在这个项目上。"
        : "翻开记录，|看看你做过的事。";
  const caption = progress
    ? day(progress.start) + " 到 " + day(progress.end) + "，谢谢你一直记着它。"
    : spread
      ? "回头看看，时间都花在哪些项目上了。"
      : stages?.length
        ? "翻翻眼下的进展。"
        : !org && p?.mine
          ? "目前有 " + p.mine + " 个节点，有你参与。"
          : d.picks.length
            ? "轻点卡片，重读当时写下的话。"
            : "翻开其中的几页。";
  put(
    5,
    "做过的事",
    top(
      progress
        ? esc(progress.name)
        : spread
          ? "项目足迹"
          : p
            ? esc(p.name)
            : str(d.workType) || "这一年的工作",
      folioTitle,
      caption,
      "folio",
    ) +
      block(
        [26, 214, 354],
        [606, 55, 455],
        '<div class="slips">' +
          slips
            .map(
              ([a, b, c], i) =>
                `<button class="slip" aria-pressed="false" data-short="${esc(short(b, 14))}" data-long="${esc(b)}" style="--i:${i}"><b>${esc(a)}</b><div><strong>${esc(short(b, 14))}</strong><small>${esc(c)}</small></div></button>`,
            )
            .join("") +
          "</div>",
        "files",
        265,
      ),
  );
  const confirmed = d.locked + d.approved,
    count = d.count;
  const checks = [
    [d.locked, "已锁定"],
    [d.approved, "已批准"],
    [d.pending, "待审核"],
  ].filter(([n]) => n > 0);
  put(
    6,
    "回音",
    top(
      "工作审批　 /　" + (org ? "团队记录" : "我的记录"),
      confirmed === count
        ? org
          ? "大家写下的每一条，|都通过了审核。"
          : "你记下的每一条，|团队都<em>确认了。</em>"
        : confirmed
          ? "这些记录，|已经通过审核。"
          : "工作已经记下，|等一个回音。",
      "",
      "voteTop",
    ) +
      block(
        [20, 174],
        [595, 202, 528],
        big(
          confirmed || d.pending,
          confirmed ? " / " + count + " 条" : "条待审核",
          "approved",
        ),
        "response",
        341,
      ) +
      block(
        [22, 448, 364],
        [16, 318, 488],
        '<div class="status">' +
          checks
            .map(
              ([v], i) =>
                '<i style="--r:' +
                (100 * v) / count +
                "%;background:" +
                ["#204bfb", "#ff6927", "#faa332"][i] +
                '"></i>',
            )
            .join("") +
          '</div><div class="key">' +
          checks
            .map(([v, k]) => "<span>" + k + " <b>" + v + "</b> 条</span>")
            .join("") +
          "</div>" +
          note(
            usage.reviews
              ? "有 " +
                  usage.reviews +
                  " 次，你亲自审核了伙伴的工作。谢谢你认真看过。"
              : confirmed
                ? org
                  ? "每一次认真核对，都让伙伴多一份安心。"
                  : "谢谢你忙完了，还记得告诉大家进展。"
                : "这段时间辛苦了。先歇一歇吧。",
          ),
        "voted",
        645,
      ),
  );
  const maxDay = Math.max(1, ...d.calendar.map((x) => x.seconds));
  const ribbon = d.calendar
    .map(
      (a) =>
        '<i style="--energy:' +
        Math.max(0.16, a.seconds / maxDay) +
        '" class="' +
        (a.together ? "joint" : "") +
        '"></i>',
    )
    .join("");
  const joined = !org && matched > 0;
  const ranks = [...d.week]
    .map((seconds, index) => ({ seconds, index }))
    .filter((a) => a.seconds > 0);
  const weeks = ranks
    .map(
      (t) =>
        '<button class="weekly" aria-pressed="false" aria-label="周' +
        weekday[t.index] +
        "累计　" +
        dur(t.seconds) +
        '" style="--v:' +
        t.seconds / Math.max(...d.week) +
        '"><i></i><b>周' +
        weekday[t.index] +
        "</b></button>",
    )
    .join("");
  const figure = org ? p?.people || team : joined ? matched : p?.mine || 0;
  const desc = joined
    ? "伙伴也记下了工作。"
    : org
      ? p?.people
        ? "共同参与这个项目。"
        : "在这一年里记下了工作。"
      : "由你负责或参与。";
  const lead = joined
    ? "在你记录的 " + days + " 天里，有"
    : org
      ? "把视线拉远，能看见"
      : "项目里，有";
  const headline =
    org && p?.total
      ? p.total +
        " 个节点" +
        (p.progress ? "，当前进度 " + p.progress + "%。" : "。")
      : joined
        ? "这份日历里，也有彼此。"
        : "这一段路，有你的一份。";
  const detail =
    org && p?.done
      ? p.done + " 个节点已完成。谢谢每一个接过任务的人。"
      : joined
        ? "就算各忙各的，也有许多天，我们在一块儿。"
        : "谢谢你，和大家一起把想法变成了进展。";
  put(
    7,
    "并肩",
    block(
      [22, 6],
      [17, 41, 558],
      mark(
        joined
          ? "我们的日历　 /　同日有记录"
          : p?.name && (!org || p?.people)
            ? esc(p.name)
            : "团队记录",
      ) +
        title(lead) +
        big(figure, joined ? "天" : org ? "位伙伴" : "个节点", "together") +
        title(desc),
      "twin",
      80,
    ) +
      block(
        [23, 345, 356],
        [610, 156, 475],
        joined
          ? '<div class="bands active-ribbon" tabindex="0" role="slider" aria-label="逐日查看工作时长" aria-valuemin="1" aria-valuemax="' +
              days +
              '" aria-valuenow="1" style="--cols:' +
              Math.min(48, Math.max(12, Math.ceil(d.days / 6))) +
              '">' +
              ribbon +
              '</div><div class="legend">一格一天 · 轻触橙色格，看看哪天有伴</div>'
          : '<div class="bands week-view">' +
              weeks +
              '</div><div class="legend">周' +
              weekday[peakWeek] +
              "累计时长最多　 /　" +
              dur(d.week[peakWeek]) +
              "</div>",
        "teamBands",
        390,
      ) +
      block(
        [22, 556, 369],
        [18, 448, 535],
        title(headline) + note(detail),
        "twinFoot",
        830,
      ),
  );
  const pay = d.pay || {},
    primary = qty(d.lockedSec || d.okSec);
  const settled = pay.settled || [],
    head = d.lockedSec ? "已锁定工时" : "已批准工时";
  const rows = [
    ...(d.okSec && d.lockedSec ? [["已批准，待锁定", dur(d.okSec)]] : []),
    ...(pay.expenses ? [["报销已批准", pay.expenses + " 笔"]] : []),
    ...(pay.support?.length ? [["已结算项目", pay.support.join("、")]] : []),
  ];
  const money = settled.length
    ? '<div class="settled">' +
      settled
        .map(
          (x) =>
            "<span>已结算合计</span><b>" +
            esc(x.currency) +
            " " +
            esc(x.amount) +
            "</b>",
        )
        .join("") +
      "</div>"
    : "";
  const foot = org
    ? "谢谢你，把每个人的付出放在心上。"
    : d.weekend >= 60
      ? "周末，也有你的 " + dur(d.weekend) + "。"
      : "每一段投入，都值得认真对待。";
  put(
    8,
    "薪资与工时",
    top(
      org ? "团队工时　 /　审批进展" : "薪资与工时　 /　仅本人可见",
      org
        ? "每一段工时，|都连着一位伙伴。"
        : settled.length
          ? "你留下的时间，|也有了回音。"
          : pay.expenses
            ? "这几笔报销，|已经有了着落。"
            : "你记下的时间，|我们一起核对。",
      "",
      "payHead",
    ) +
      block(
        [22, 221, 364],
        [622, 100, 467],
        '<div class="receipt"><div class="slit"></div>' +
          (d.lockedSec || d.okSec
            ? "<small>" +
              head +
              "</small>" +
              big(primary[0], primary[1], "payNum")
            : "") +
          (rows.length
            ? '<div class="paylines">' +
              rows
                .map(([a, b]) => "<span>" + a + "</span><b>" + b + "</b>")
                .join("") +
              "</div>"
            : "") +
          money +
          "</div>",
        "bill",
        365,
      ) +
      block(
        [22, 560, 371],
        [20, 358, 560],
        title(foot) +
          note(
            org
              ? "辛苦了。愿大家做事有底气，生活也安心。"
              : "辛苦了。忙完这些，也给自己留点时间吧。",
          ),
        "payFoot",
        800,
      ),
  );
  const thanks = org
    ? usage.reviews
      ? "这一年，你给过 " + usage.reviews + " 次审批答复。"
      : "有人写下第一笔，也有人接着往下做。"
    : progress
      ? "「" +
        esc(short(progress.name, 14)) +
        "」|从 " +
        progress.from +
        "% 到 " +
        progress.to +
        "%。"
      : d.subject && d.matches
        ? "翻到 " + d.matches + " 条记录，|都和" + esc(d.subject) + "有关。"
        : f?.detail
          ? day(f.date) + "，你写下|「" + esc(short(f.detail, 15)) + "」"
          : "这一年，感谢有你。";
  const reply = voice.key === "regular" && d.subject ? d.motif[1] : voice.reply;
  put(
    9,
    "致谢",
    top(
      name + "　 /　" + (org ? "团队" : "你的") + "年度关键词",
      esc(d.motif[0]),
      "",
      "thanksHead",
    ) +
      block(
        [21, 442, 376],
        [20, 289, 561],
        title(thanks) +
          note(
            esc(reply) +
              "<br>" +
              hand(
                org
                  ? "大家辛苦了，感谢有你们！"
                  : voice.key === "night"
                    ? "今晚，睡个好觉。"
                    : progress
                      ? "谢谢你，没把它放下。"
                      : "谢谢你，真的。",
              ),
          ),
        "thanksFoot",
        625,
      ),
  );
  const hope = esc(
    voice.key === "regular" && d.subject ? d.motif[2] : voice.wish,
  );
  put(
    10,
    "明年",
    block(
      [21, 10],
      [14, 41, 615],
      mark(name + "　 /　新的一年，我们继续") +
        big(d.year + 1, "", "year") +
        '<h2 class="hope">' +
        hope.replaceAll("|", "<br>") +
        "</h2>",
      "tomorrow",
      85,
    ) +
      block(
        [22, 467, 367],
        [22, 395, 571],
        hand(
          brief
            ? "照顾好自己，明年见！"
            : voice.key === "night"
              ? "今晚，早点休息。"
              : org
                ? "谢谢每一位伙伴。"
                : "谢谢你，明年见。",
        ) +
          note(
            brief
              ? "有空的时候，来找我们聊聊天。"
              : d.first && d.last !== d.first
                ? "从 " +
                  day(d.first) +
                  " 到 " +
                  day(d.last) +
                  "，很高兴有你在。"
                : "能一起做点事，真好。",
          ),
        "tomorrowNote",
        600,
      ) +
      block(
        [23, 592, 362],
        [19, 505, 469],
        '<div class="actions"><div class="saveHost"><button id="save">保存纪念卡</button></div><button id="again" class="again"><span class="text">再看一遍</span><span aria-hidden="true" class="marquee">再看一遍</span></button></div><div class="legend">卡片隐去姓名、金额和工作明细</div>',
        "finish",
        910,
      ),
  );
  return sections;
}
function polish(sc, n, d) {
  // Measure dynamic copy in its own typeface before applying the stage zoom.
  function balance() {
    const lines = all(".ln,.mainword,.big,.kicker,.when", sc);
    for (const l of lines) l.style.fontSize = "";
    // Batch measurements. A long display name must not trigger one layout pass per pixel.
    for (let round = 0; round < 2; round++) {
      const updates = [];
      for (const l of lines) {
        const available = l.clientWidth,
          needed = l.scrollWidth;
        if (available && needed > available + 2)
          updates.push([
            l,
            Math.max(
              15,
              Math.floor(
                (parseFloat(getComputedStyle(l).fontSize) * available) / needed,
              ),
            ),
          ]);
      }
      for (const [l, size] of updates)
        l.style.setProperty("font-size", size + "px", "important");
      if (!updates.length) break;
    }
  }
  balance();
  document.fonts.ready.then(() => {
    if (sc.isConnected) balance();
  });
  const usageButton = sc.querySelector(".usage");
  if (usageButton) {
    const choices = list[n - 1].extra;
    if (choices.length < 2) usageButton.disabled = true;
    let index = 0;
    usageButton.onclick = () => {
      const label = usageButton.querySelector("span");
      index = (index + 1) % choices.length;
      label.textContent = choices[index];
      anim(
        label,
        [
          { opacity: 0.1, transform: "rotateX(-85deg) translateY(8px)" },
          { opacity: 1, transform: "none" },
        ],
        360,
      );
    };
  }
  sc.querySelectorAll(".month").forEach((node, i) => {
    node.onclick = () => {
      const stats = Array(7).fill(0);
      for (const a of d.calendar.filter(
        (m) => m.date.slice(5, 7) === d.months[i].month,
      ))
        stats[(new Date(a.date + "T12:00:00Z").getUTCDay() + 6) % 7] +=
          a.seconds;
      const k = stats.indexOf(Math.max(...stats)),
        value = d.months[i].seconds;
      sc.querySelector("#monthInfo").textContent =
        +d.months[i].month +
        "月 · " +
        Math.floor(value / 3600) +
        "小时" +
        Math.floor((value % 3600) / 60) +
        "分　/　周" +
        "一二三四五六日"[k] +
        "最多";
      sc.querySelectorAll(".month").forEach((x) => {
        x.classList.toggle("selected", x === node);
        x.setAttribute("aria-pressed", String(x === node));
      });
    };
  });
}
