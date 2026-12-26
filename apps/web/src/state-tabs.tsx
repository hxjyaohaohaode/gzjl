import type { ReactNode } from "react";
import { GlassRail } from "./glass-rail.js";

export function StateTabs<T extends string>({ label, items, value, onChange }: { label: string; items: Array<{ value: T; label: ReactNode }>; value: T; onChange: (value: T) => void }) {
  return <GlassRail role="tablist" aria-label={label} className="fx-state-tabs" onKeyDown={(event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault(); const current = items.findIndex((item) => item.value === value);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (current + (event.key === "ArrowRight" ? 1 : -1) + items.length) % items.length;
    onChange(items[next]!.value); event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus({ preventScroll: true });
  }}>{items.map((item) => <button type="button" role="tab" aria-selected={value === item.value} tabIndex={value === item.value ? 0 : -1} className={`fx-state-tab${value === item.value ? " is-active" : ""}`} key={item.value} onClick={() => onChange(item.value)}>
    <span className="workspace-selection-label">{item.label}</span>
  </button>)}</GlassRail>;
}
