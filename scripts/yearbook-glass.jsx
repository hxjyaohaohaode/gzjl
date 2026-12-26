// Mounted exclusively inside the annual iframe. The SDK owns gestures, springs,
// accessible form controls and the WebGL surface. The host owns story state.
import {
  GlassDropdownMenu,
  GlassDropdownMenuTrigger,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
} from "./kit/glass-dropdown-menu";
import { pullPage, sweepFrom, sweepPage } from "./kit/glass-sweep";
import { GlassTabBar, GlassTabBarPanel } from "./kit/glass-tab-bar";
import { GlassSurfaceProvider } from "./kit/glass-surface";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { GlassActionButton } from "./kit/glass-action-button";
import { GlassSlideToConfirm } from "./kit/glass-slide-to-confirm";
import { GlassDateReel } from "./kit/glass-date-reel";

function mount(node, control) {
  const root = createRoot(node);
  flushSync(() => root.render(control));
  return () => root.unmount();
}

export function slide(node, open) {
  const dispose = mount(
    node,
    <GlassSurfaceProvider surface="liquid">
      <GlassSlideToConfirm
        size="xl"
        fill={false}
        pendingLabel="正在开启"
        successLabel="正在开启"
        onConfirm={open}
      >
        开启年度报告
      </GlassSlideToConfirm>
    </GlassSurfaceProvider>,
  );
  const release = pullPage(node.querySelector("[data-glass-host]"), "top");
  return () => {
    release();
    dispose();
  };
}
export function openPage(node, change) {
  return sweepPage({
    ...sweepFrom(node, "top"),
    work: Promise.resolve(),
    change,
    tune: { gather: 280, wake: 460, letGo: 180 },
  });
}
export function scope(node, team, select) {
  const root = createRoot(node);
  const render = (team) =>
    flushSync(() =>
      root.render(
        <GlassDropdownMenu over="center" surface="liquid">
          <GlassDropdownMenuTrigger id="switch" aria-label="切换年报视角">
            {team ? "团队年度报告" : "个人年度报告"}
            <svg viewBox="0 0 18 18" width="14" height="14" aria-hidden="true">
              <path
                d="m4 7 5 5 5-5"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </GlassDropdownMenuTrigger>
          <GlassDropdownMenuContent className="editions">
            {[false, true].map((isTeam) => (
              <GlassDropdownMenuItem
                key={String(isTeam)}
                onSelect={() => {
                  if (isTeam !== team) select();
                }}
              >
                <span aria-hidden="true" className="editionCheck">
                  {isTeam === team ? "✓" : ""}
                </span>
                {isTeam ? "团队年度报告" : "个人年度报告"}
              </GlassDropdownMenuItem>
            ))}
          </GlassDropdownMenuContent>
        </GlassDropdownMenu>,
      ),
    );
  render(team);
  const dispose = () => root.unmount();
  dispose.update = render;
  return dispose;
}
export function action(node, prepare, reveal, failed) {
  let cards;
  return mount(
    node,
    <GlassActionButton
      id="save"
      size="lg"
      material="clear"
      tint={1}
      className="text-white"
      icon={
        <svg
          viewBox="0 0 24 24"
          width="22"
          height="22"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M12 20V4m-7 7 7-7 7 7" />
        </svg>
      }
      pendingLabel="正在生成"
      successLabel="已生成"
      errorLabel="重新生成"
      resetAfter={1400}
      surface="liquid"
      onAction={async () => {
        cards = await prepare();
      }}
      onActionError={failed}
      sweep={{
        from: "center",
        tune: { gather: 450, wake: 730, letGo: 250 },
        colors: ["#009646", "#35ba00", "#8ceb5a", "#c4ff78"],
        change: () => reveal(cards, document.documentElement.hasAttribute("data-sweep")),
      }}
    >
      保存纪念卡
    </GlassActionButton>,
  );
}
// A memory turns to its actual date by itself. The wheel is visual, not an input.
export function date(node, date, instant, landed) {
  const year = Number(date.slice(0, 4));
  // Always start the three drums off their target. The actual date remains
  // the only value, including at a year boundary and on a leap day.
  if (!instant) node.addEventListener("annual-date-landed", landed, { once: true });
  const dispose = mount(
    node,
    <GlassDateReel
      aria-label="回忆日期"
      mode="date"
      intro={!instant}
      readOnly
      min={year - 6 + "-01-01"}
      max={year + "-12-31"}
      locale="zh-CN"
      defaultValue={date}
    />,
  );
  return () => {
    node.removeEventListener("annual-date-landed", landed);
    dispose();
  };
}

const passIcon = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
    <rect x="2" y="5" width="20" height="14" rx="3" />
    <path d="m3 7 9 7 9-7" />
  </svg>
);
const stubIcon = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
    <path d="M3 5h18v5a2 2 0 0 0 0 4v5H3v-5a2 2 0 0 0 0-4Z" />
    <path strokeDasharray="2 2" d="M15 6v12" />
  </svg>
);
export function passes(node, cards, select) {
  const root = createRoot(node);
  const items = cards.map(({ label }, i) => ({ value: String(i), label, icon: i ? stubIcon : passIcon }));
  const render = (i) =>
    flushSync(() =>
      root.render(
        <GlassTabBar
          aria-label="选择卡片"
          items={items}
          value={String(i)}
          onValueChange={(v) => select(Number(v))}
          className="passPicker"
          surface="liquid"
          lens="liquid"
          style={{ width: "100%" }}
        >
          <div className="cardDeck" role="region" aria-label="年度卡片" aria-roledescription="轮播">
            {cards.map(({ url, alt }, j) => (
              <GlassTabBarPanel className="cardSlide" value={String(j)} key={url} keepMounted>
                <img draggable="false" src={url} alt={alt} />
              </GlassTabBarPanel>
            ))}
          </div>
        </GlassTabBar>,
      ),
    );
  render(0);
  return { render, dispose: () => root.unmount() };
}
