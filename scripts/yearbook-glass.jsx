// Mounted exclusively inside the annual iframe. The SDK owns gestures, springs,
// accessible form controls and the WebGL surface. The host owns story state.
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { GlassActionButton } from "./kit/glass-action-button";
import { GlassSlideToConfirm } from "./kit/glass-slide-to-confirm";
import { GlassDateReel } from "./kit/glass-date-reel";
import { createDateInputController } from "@ui-sdk/react/date-input";

function mount(node, control) {
  const root = createRoot(node);
  flushSync(() => root.render(control));
  return () => root.unmount();
}

export function slide(node, open) {
  return mount(
    node,
    <GlassSlideToConfirm
      size="xl"
      fill={false}
      pendingLabel="正在开启"
      successLabel="正在开启"
      onConfirm={open}
    >
      开启年度报告
    </GlassSlideToConfirm>,
  );
}
export function action(node, onAction) {
  return mount(
    node,
    <GlassActionButton
      id="save"
      size="lg"
      material="tinted"
      className="bg-[#0a6cff] text-white"
      pendingLabel="正在生成"
      successLabel="已生成"
      errorLabel="重新生成"
      resetAfter={1400}
      onAction={onAction}
    >
      保存纪念卡
    </GlassActionButton>,
  );
}
export function date(node, date, first, end, onChange) {
  const controller = createDateInputController();
  const dispose = mount(
    node,
    <GlassDateReel
      aria-label="查看年内某一天"
      controller={controller}
      mode="date"
      min={first}
      max={end}
      locale="zh-CN"
      defaultValue={date}
      onValueChange={onChange}
    />,
  );
  return { dispose, go: (day) => controller.setValue(day) };
}
