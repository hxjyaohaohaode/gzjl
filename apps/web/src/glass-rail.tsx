import { useLayoutEffect, useRef, type HTMLAttributes, type PointerEvent } from "react";
import { reducedMotion } from "./motion-preference.js";
import { createTabBarMotion, type TabSlot } from "./glass-rail-motion.js";

const controls = ":scope > :is(a[href],button:not(:disabled))";
const selected = ":scope > :is([aria-current=page],[aria-selected=true],[aria-pressed=true])";

function mountOptics(rail: HTMLElement) {
  let items: HTMLElement[] = [];
  let model: ReturnType<typeof createTabBarMotion> | undefined;
  let slots: TabSlot[] = [];
  let pendingAlignment = 0;
  let top = 0, height = 0, previous = 0, frame = 0;
  let origin = { left: 0, top: 0 };
  const px = (name: string, value: number) => rail.style.setProperty(name, value.toFixed(2) + "px");

  // Read layout only on resize or activation. The spring retains its velocity
  // across an interrupted drag, a rapid second tap or a keyboard selection.
  const render = (now: number) => {
    frame = 0;
    if (!model) return;
    const dt = Math.min(.05, Math.max(0, (now - previous) / 1000));
    previous = now;
    const { lens, up, moving } = model.step(dt);
    const h = (height + lens.grow) * lens.sy;
    px("--lens-x", lens.x - lens.w / 2);
    px("--lens-y", top + (height - h) / 2);
    px("--lens-w", lens.w);
    px("--lens-h", h);
    rail.style.setProperty("--lift", up.toFixed(3));
    rail.toggleAttribute("data-refract", up > .03);
    // Only the glass highlight moves. Navigation and link hitboxes must stay
    // in the same coordinate system as pointer capture for the entire drag.
    if (moving) frame = requestAnimationFrame(render);
  };
  const start = () => {
    if (frame) return;
    previous = performance.now();
    frame = requestAnimationFrame(render);
  };

  function align() {
    if (model?.held) return;
    cancelAnimationFrame(pendingAlignment);
    pendingAlignment = 0;
    items = [...rail.querySelectorAll<HTMLElement>(controls)];
    const active = rail.querySelector<HTMLElement>(selected);
    const i = active ? Math.max(0, items.indexOf(active)) : 0;
    const overflow = items.some(item => item.offsetLeft + item.offsetWidth > rail.clientWidth + 1);
    rail.toggleAttribute("data-overflow", overflow);
    rail.toggleAttribute("data-lens", !!active);
    const item = items[i];
    if (!item || !rail.clientWidth) {
      cancelAnimationFrame(frame);
      frame = 0;
      model = undefined;
      return;
    }
    if (active && overflow) {
      const start = active.offsetLeft - 4;
      const end = active.offsetLeft + active.offsetWidth - rail.clientWidth + 4;
      if (start < rail.scrollLeft) rail.scrollLeft = start;
      else if (end > rail.scrollLeft) rail.scrollLeft = end;
    }
    top = item.offsetTop;
    height = item.offsetHeight;
    slots = items.map(item => ({ x: item.offsetLeft + item.offsetWidth / 2, w: item.offsetWidth }));
    const next = { w: rail.clientWidth, h: rail.clientHeight, slots };
    if (!model || reducedMotion() || overflow) {
      cancelAnimationFrame(frame);
      model = createTabBarMotion(next, i);
      model.rest(i);
      render(performance.now());
    } else {
      model.layout(next);
      model.select(i);
      start();
    }
  }
  rail.style.setProperty("--optics", "url(#workbench-rim)");
  align();
  const resize = new ResizeObserver(align);
  resize.observe(rail);
  items.forEach(item => resize.observe(item));
  const changes = new MutationObserver(align);
  changes.observe(rail, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-selected", "aria-pressed", "aria-current", "disabled"] });
  const point = (e: PointerEvent) => ({ x: e.clientX - origin.left, y: e.clientY - origin.top });
  return {
    down(e: PointerEvent, item: HTMLElement) {
      if (!model || reducedMotion()) return;
      origin = rail.getBoundingClientRect();
      const p = point(e);
      const index = items.indexOf(item);
      if (!rail.hasAttribute("data-lens") && index >= 0) {
        model.rest(index);
        rail.toggleAttribute("data-lens", true);
      }
      const slot = slots[index];
      if (slot) p.x = Math.max(slot.x - slot.w / 2 + .1, Math.min(slot.x + slot.w / 2 - .1, p.x));
      model.press(p);
      start();
    },
    move(e: PointerEvent) { model?.move(point(e)); },
    release(commit: boolean) {
      model?.release(commit);
      // A native click follows pointerup. Reading aria-current in a microtask
      // can send the lens back to the previous page for a frame.
      cancelAnimationFrame(pendingAlignment);
      pendingAlignment = requestAnimationFrame(align);
    },
    destroy() { resize.disconnect(); changes.disconnect(); cancelAnimationFrame(frame); cancelAnimationFrame(pendingAlignment); },
  };
}

type Press = { left:number; centers:{item:HTMLElement;x:number}[]; id: number; start: number; at: number; from: HTMLElement; over: HTMLElement; moved: boolean };

/** Keep links and native buttons in charge of activation. Only a horizontal
 * drag on a fully visible strip retargets the click to the release item. */
export function GlassRail({ as: Tag = "div", className, children, ...props }: HTMLAttributes<HTMLElement> & { as?: "nav" | "div" }) {
  const ref = useRef<HTMLDivElement>(null);
  const press = useRef<Press | null>(null);
  const skipClick = useRef(false);
  const lastTouchSlide = useRef(-Infinity);
  const optics = useRef<ReturnType<typeof mountOptics> | null>(null);
  useLayoutEffect(() => {
    const engine = mountOptics(ref.current!);
    optics.current = engine;
    return () => { engine.destroy(); optics.current = null; };
  }, []);

  function finish(event: PointerEvent<HTMLElement>) {
    const rail = event.currentTarget;
    const track = press.current;
    if (!track || track.id !== event.pointerId) return;
    press.current = null;
    delete rail.dataset.lifted;
    delete track.over.dataset.preview;
    const bounds = rail.getBoundingClientRect();
    const outside = event.clientY < bounds.top - 8 || event.clientY > bounds.bottom + 8 ||
      event.clientX < bounds.left - 12 || event.clientX > bounds.right + 12;
    // Some touch browsers suppress the next native click immediately after
    // a swipe. Handle only a short follow-up tap here, leaving normal clicks,
    // modifier keys, long presses and cancelled vertical gestures to the UA.
    const touch = event.pointerType === "touch";
    const followUp = touch && (track.at - lastTouchSlide.current < 1200 || (rail.tagName==="NAV" && track.over.tagName==="A")) && event.timeStamp - track.at < 450;
    const activate = event.type === "pointerup" && !outside && track.over.isConnected && (track.moved || followUp);
    lastTouchSlide.current = activate && touch && track.moved ? event.timeStamp : -Infinity;
    skipClick.current = activate || outside;
    optics.current?.release(event.type === "pointerup" && !outside);
    if (activate) {
      // Programmatic focus before click makes several touch browsers draw
      // a keyboard outline and can also scroll a nested tab strip.
      if (!touch) track.over.focus({ preventScroll: true });
      track.over.click();
    }
  }

  return <Tag {...props} ref={ref} className={"glass-rail " + (className ?? "")}
    onKeyDown={event => {
      props.onKeyDown?.(event);
      if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
          !["Home", "End", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
      const items = [...event.currentTarget.querySelectorAll<HTMLElement>(controls)];
      const index = items.indexOf(event.target as HTMLElement);
      if (index === -1) return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
        : (index + (event.key === "ArrowRight" ? 1 : -1) + items.length) % items.length;
      // Native links wait for Enter. Stateful tablists handle activation themselves.
      items[next]?.focus();
    }}
    onDragStart={event => { if (press.current) event.preventDefault(); }}
    onPointerDown={event => {
      skipClick.current = false;
      if (press.current || !event.isPrimary || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const rail = event.currentTarget;
      const item = (event.target as Element).closest<HTMLElement>("a,button");
      if (!item || item.parentElement !== rail || item.matches(":disabled") || rail.hasAttribute("data-overflow")) return;
      const left=rail.getBoundingClientRect().left;
      const centers=[...rail.querySelectorAll<HTMLElement>(controls)].map(item=>({item,x:item.offsetLeft+item.offsetWidth/2}));
      press.current = { left,centers,id: event.pointerId, start: event.clientX, at: event.timeStamp, from: item, over: item, moved: false };
      item.setPointerCapture(event.pointerId);
      item.dataset.preview = "true";
      rail.dataset.lifted = "true";
      rail.style.setProperty("--light-x", (event.clientX - left) + "px");
      optics.current?.down(event, item);
    }}
    onPointerMove={event => {
      const track = press.current;
      if (!track || track.id !== event.pointerId) return;
      if (!track.moved && Math.abs(event.clientX - track.start) < 6) return;
      track.moved = true;
      const rail = event.currentTarget;
      const x = event.clientX - track.left;
      // Item geometry is constant for this captured gesture. Don't force a
      // style/layout read for every sample on a 120 Hz touch screen.
      let nearest=Infinity, over=track.from;
      for(const slot of track.centers){
        const distance=Math.abs(x-slot.x);
        if(distance<nearest && slot.item.isConnected){nearest=distance;over=slot.item;}
      }
      if (track.over !== over) {
        delete track.over.dataset.preview;
        track.over = over;
        over.dataset.preview = "true";
      }
      optics.current?.move(event);
      rail.style.setProperty("--light-x", x + "px");
    }}
    onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
    onClickCapture={event => {
      if (skipClick.current && event.detail > 0) {
        event.stopPropagation();
        event.preventDefault();
        skipClick.current = false;
      }
    }}
  >{children}</Tag>;
}

/** A vertical tab bar shares one lens across the sidebar's section headings.
 * Native link activation and touch scrolling stay independent of the preview. */
export function GlassSidebar({ children, ...props }: HTMLAttributes<HTMLElement>) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const rail = ref.current!;
    let preview: HTMLElement | null = null;
    const align = () => {
      const link = preview ?? rail.querySelector<HTMLElement>('a[aria-current="page"]');
      rail.toggleAttribute("data-lens", !!link);
      if (!link) return;
      const rect = link.getBoundingClientRect();
      const parent = rail.getBoundingClientRect();
      rail.style.setProperty("--side-y", (rect.top - parent.top + rail.scrollTop) + "px");
      rail.style.setProperty("--side-x", (rect.left - parent.left) + "px");
      rail.style.setProperty("--side-w", rect.width + "px");
      rail.style.setProperty("--side-h", rect.height + "px");
    };
    const reset = () => {
      preview = null;
      rail.removeAttribute("data-lifted");
      align();
    };
    const show = (event: globalThis.PointerEvent) => {
      if (event.pointerType === "touch" || !event.isPrimary) return;
      const link = (event.target as Element).closest<HTMLElement>("a");
      if (!link || link === preview) return;
      preview = link;
      rail.toggleAttribute("data-lifted", true);
      align();
    };
    align();
    const changes = new MutationObserver(reset);
    changes.observe(rail, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-current"] });
    const resize = new ResizeObserver(align);
    resize.observe(rail);
    rail.querySelectorAll("a").forEach(link => resize.observe(link));
    rail.addEventListener("pointerdown", show);
    rail.addEventListener("pointerover", show);
    rail.addEventListener("pointerleave", reset);
    rail.addEventListener("pointercancel", reset);
    rail.addEventListener("keydown", reset);
    return () => {
      resize.disconnect();
      changes.disconnect();
      rail.removeEventListener("pointerdown", show);
      rail.removeEventListener("pointerover", show);
      rail.removeEventListener("pointerleave", reset);
      rail.removeEventListener("pointercancel", reset);
      rail.removeEventListener("keydown", reset);
    };
  }, []);
  return <nav ref={ref} {...props} aria-label="工作台主导航" className={"glass-sidebar " + (props.className ?? "")}>{children}</nav>;
}
