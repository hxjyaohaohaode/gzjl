import { reducedMotion } from "./motion-preference.js";
import type { QueryClient } from "@tanstack/react-query";

// Only DOM identity and operation state are retained, never input values,
// record contents, amounts, request bodies or server errors. Nothing is sent.
export const interactiveSelector = "button,a[href],input:not([type=hidden]),textarea,select,summary,[role=button],[role=tab],[role=switch]";
const surfaceSelector = "form,[data-ui=card],[role=dialog],article,[data-interaction-surface],.analytics-chart-frame,.project-node-inspector,.organization-inspector";
const trackedSelector = `${interactiveSelector},${surfaceSelector},details,[role=alert],[role=status],[data-ui=metric],[data-ui=badge],[role=progressbar]`;
export type OperationStatus = "idle" | "pending" | "success" | "error";
export interface InteractionSnapshot { pending: number; status: OperationStatus; revision: number }

export function createInteractionController(root: HTMLElement, client: QueryClient, publish: (snapshot: InteractionSnapshot) => void) {
  let sequence = 0, revision = 0;
  let origin: { element: HTMLElement; at: number } | undefined;
  const operations = new Map<number, { element?: HTMLElement; surface?: HTMLElement; status: OperationStatus }>();
  const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  const presses = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  const updates = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  let status: OperationStatus = "idle";
  const register = (element: HTMLElement, fresh = false) => {
    if (element.dataset.interactionId) return;
    element.dataset.interactionId = `ui-${++sequence}`;
    element.dataset.interactionKind = element.matches("[data-ui=metric],[data-ui=badge],[role=progressbar]") ? "value" : element.matches("input,textarea,select") ? "field"
      : element.matches("summary,details") ? "disclosure"
      : element.matches("[role=alert],[role=status]") ? "feedback"
      : element.matches(surfaceSelector) ? "surface" : "action";
    if (fresh && element.matches(surfaceSelector) && !element.closest(".fx-dialog,.fx-disclosure,.fx-region-host,.react-flow")) element.dataset.surfaceArrival = "true";
  };
  // Repeated rows can instantiate the same pictogram many times. Keep the
  // first one, preserve alignment and the actual text of every other action.
  // An unlabelled control is never hidden. ResizeObserver handles closed
  // disclosures and responsive rails without forcing layout on scroll.
  const families=new Map<string,Set<SVGSVGElement>>();
  const displayed=new WeakSet<SVGSVGElement>();
  const revise=(name:string)=>{
    const group=families.get(name);
    if(!group)return;
    let claimed=false;
    // A translated off-canvas desktop rail still has layout dimensions on a phone.
    // Give the active bottom navigation priority when it is mounted.
    const nav=group.size>1?[...group].find(svg=>displayed.has(svg)&&svg.closest(".app-mobile-nav")):undefined;
    const ordered=nav?[nav,...[...group].filter(svg=>svg!==nav)]:group;
    for(const svg of ordered){
      if(!displayed.has(svg))continue;
      const button=svg.closest<HTMLElement>("button,a,[role=button]");
      const label=button?.getAttribute("aria-label")||button?.title||"";
      const text = button?.textContent?.trim();
      const iconOnly=!!button&&(!text||button.querySelector(".sr-only")?.textContent?.trim()===text);
      const replace=claimed&&(!iconOnly||!!label);
      svg.toggleAttribute("data-label-only",replace);
      if(button&&iconOnly){
        if(replace)button.dataset.glyphLabel=Array.from(label).slice(0,2).join("");
        else delete button.dataset.glyphLabel;
      }
      claimed=true;
    }
  };
  const glyphName=(svg:SVGSVGElement)=>[...svg.classList].find(c=>c.startsWith("lucide-"))??"";
  const size=typeof ResizeObserver==="undefined"?null:new ResizeObserver(entries=>{
    const dirty=new Set<string>();
    for(const e of entries){
      const svg=e.target as SVGSVGElement;
      if(e.contentRect.width>0&&e.contentRect.height>0)displayed.add(svg);else displayed.delete(svg);
      dirty.add(glyphName(svg));
    }
    dirty.forEach(revise);
  });
  const indexGlyphs=(node:Node,remove=false)=>{
    if(!(node instanceof Element)||!size)return;
    const visit=(svg:SVGSVGElement)=>{
      const name=glyphName(svg);if(!name || svg.closest(".app-nav-link,.app-mobile-nav,.app-topbar,.workspace-section-nav"))return;
      if(remove){
        size.unobserve(svg);
        displayed.delete(svg);
        const group=families.get(name);
        group?.delete(svg);
        if(!group?.size)families.delete(name);else revise(name);
      }else{
        let group=families.get(name);
        if(!group){group=new Set();families.set(name,group);}
        group.add(svg);
        size.observe(svg);
      }
    };
    if(node.matches("svg.lucide"))visit(node as SVGSVGElement);
    else node.querySelectorAll<SVGSVGElement>("svg.lucide").forEach(visit);
  };
  const scan = (node: Node, fresh = false) => {
    indexGlyphs(node);
    if (!(node instanceof HTMLElement)) return;
    if (node.matches(trackedSelector)) register(node, fresh);
    node.querySelectorAll<HTMLElement>(trackedSelector).forEach((element) => register(element, fresh));
  };
  scan(root);
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      record.removedNodes.forEach(node=>indexGlyphs(node,true));
      record.addedNodes.forEach((node) => scan(node, true));
      const parent = record.target instanceof HTMLElement ? record.target : record.target.parentElement;
      const metric = parent?.closest<HTMLElement>("[data-ui=metric],[data-ui=badge]");
      if (metric?.isConnected && !updates.has(metric)) {
        metric.dataset.valueUpdated = "true";
        updates.set(metric, setTimeout(() => { delete metric.dataset.valueUpdated; updates.delete(metric); }, 900));
      }
    }
    // Release detached feedback timers promptly on route/panel replacement.
    for (const [element, timer] of timers) if (!element.isConnected) { clearTimeout(timer); timers.delete(element); }
    for (const [element, timer] of updates) if (!element.isConnected) { clearTimeout(timer); updates.delete(element); }
  });
  observer.observe(root, { childList: true, characterData: true, subtree: true });
  const emit = () => publish({ pending: [...operations.values()].filter((item) => item.status === "pending").length, status, revision: ++revision });
  const pulse = (element: HTMLElement | undefined, value: OperationStatus) => {
    if (!element?.isConnected) return;
    const previous = timers.get(element); if (previous) clearTimeout(previous);
    element.dataset.operationState = value;
    if (value !== "pending") timers.set(element, setTimeout(() => { delete element.dataset.operationState; timers.delete(element); }, value === "error" ? 6000 : 2200));
  };
  const locate = (target: EventTarget | null) => target instanceof Element ? target.closest<HTMLElement>(interactiveSelector) : null;
  const capture = (event: Event) => {
    const element = event.type === "submit" && event.target instanceof HTMLFormElement ? event.target : locate(event.target);
    if (!element || element.matches(":disabled,[aria-disabled=true]") || element.closest("fieldset:disabled")) return;
    register(element); origin = { element, at: performance.now() };
  };
  // Coalesce pointer samples and paint only the card and control underneath
  // the pointer. No per-card event subscriptions or React state updates.
  let frame = 0;
  let pointer: PointerEvent | undefined;
  const light = () => {
    frame = 0;
    if (!pointer || !(pointer.target instanceof Element) || !pointer.target.isConnected || reducedMotion()) return;
    const nodes = [
      pointer.target.closest<HTMLElement>("[data-ui=card],.fx-disclosure,.fx-member-card,.fx-chart-surface,.app-utility-popover"),
      pointer.target.closest<HTMLElement>("[data-ui=button],.app-nav-link,.ai-chat-input-surface,.fx-ai-actions button,.fold-send,.organization-tree-node"),
    ];
    const positions = nodes.flatMap(node => node ? [{ node, rect: node.getBoundingClientRect() }] : []);
    for (const { node, rect } of positions) {
      node.style.setProperty("--glow-x", Math.round(pointer.clientX - rect.left) + "px");
      node.style.setProperty("--glow-y", Math.round(pointer.clientY - rect.top) + "px");
    }
    pointer = undefined;
  };
  const follow = (event: PointerEvent) => {
    if (event.pointerType === "touch" || !event.isPrimary || event.buttons) return;
    pointer = event;
    if (!frame) frame = requestAnimationFrame(light);
  };
  const markKeyboard = (event: KeyboardEvent) => {
    if (!event.altKey && !event.ctrlKey && !event.metaKey &&
        ["Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      root.dataset.navigationKeyboard = "true";
    }
  };
  const press = (event: PointerEvent) => {
    delete root.dataset.navigationKeyboard;
    const element = locate(event.target);
    if (element?.closest(".glass-rail, .glass-sidebar, .utility-buttons")) return;
    if (!element || element.matches(":disabled,[aria-disabled=true],input,textarea,select") || element.closest("fieldset:disabled")) return;
    if (event.button !== 0 || !event.isPrimary) return;
    if (element.matches("[data-ui=button], .fx-ai-actions button, .fx-pagination button, .app-nav-link, .cycle-state-grid a, .fx-disclosure-head, .effort-trigger, .organization-tree-node") && !element.closest(".glass-rail") && !reducedMotion()) {
      const rect = element.getBoundingClientRect();
      // Keep a short wave alive after pointerup, including sub-frame taps.
      element.dataset.ink = element.dataset.ink === "a" ? "b" : "a";
      element.style.setProperty("--press-x", (event.clientX - rect.left) + "px");
      element.style.setProperty("--press-y", (event.clientY - rect.top) + "px");
    }
    element.dataset.pressed = "true";
    const release = () => { delete element.dataset.pressed; presses.delete(element); };
    clearTimeout(presses.get(element));
    // No pointer capture: native drag, range and canvas behavior stay intact.
    presses.set(element, setTimeout(release, 500));
  };
  const releasePresses = () => { for (const [element, timer] of presses) { clearTimeout(timer); delete element.dataset.pressed; } presses.clear(); };
  const invalid = (event: Event) => {
    if (event.target instanceof HTMLElement) event.target.dataset.fieldState = "invalid";
  };
  const input = (event: Event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
      target.dataset.fieldState = target.validity.valid ? "edited" : target.dataset.fieldState === "invalid" ? "invalid" : "edited";
    }
  };
  root.addEventListener("click", capture, true);
  root.addEventListener("submit", capture, true);
  root.addEventListener("keydown", markKeyboard, true);
  root.addEventListener("pointerdown", press, true);
  root.addEventListener("pointermove", follow, { passive: true });
  root.addEventListener("invalid", invalid, true);
  root.addEventListener("input", input, true);
  window.addEventListener("pointerup", releasePresses);
  window.addEventListener("pointercancel", releasePresses);
  const unsubscribe = client.getMutationCache().subscribe((event) => {
    if (event.type === "removed" && operations.has(event.mutation.mutationId)) {
      const operation = operations.get(event.mutation.mutationId)!;
      operations.delete(event.mutation.mutationId);
      for (const element of [operation.element, operation.surface]) {
        if (element && ![...operations.values()].some((item) => item.element === element || item.surface === element)) {
          clearTimeout(timers.get(element)); timers.delete(element); delete element.dataset.operationState;
        }
      }
      if (!operations.size) { clearTimeout(statusTimer); status = "idle"; }
      emit(); return;
    }
    if (event.type !== "updated") return;
    const mutation = event.mutation;
    const state = mutation.state.status;
    if (state === "pending" && !operations.has(mutation.mutationId)) {
      const element = origin && performance.now() - origin.at < 800 && origin.element.isConnected ? origin.element : undefined;
      origin = undefined;
      const surface = element?.closest<HTMLElement>(surfaceSelector) ?? undefined;
      operations.set(mutation.mutationId, { ...(element ? { element } : {}), ...(surface ? { surface } : {}), status: "pending" });
      pulse(element, "pending"); pulse(surface, "pending"); status = "pending";
      if (statusTimer) clearTimeout(statusTimer);
      emit();
    } else if ((state === "success" || state === "error") && operations.has(mutation.mutationId)) {
      const operation = operations.get(mutation.mutationId)!;
      operations.delete(mutation.mutationId);
      const elementStillPending = [...operations.values()].some((item) => item.element && item.element === operation.element);
      if (!elementStillPending) pulse(operation.element, state);
      const surfaceStillPending = [...operations.values()].some((item) => item.surface && item.surface === operation.surface);
      if (!surfaceStillPending) pulse(operation.surface, state);
      status = operations.size ? "pending" : state;
      emit();
      if (!operations.size) statusTimer = setTimeout(() => { status = "idle"; emit(); }, state === "error" ? 6000 : 3000);
    }
  });
  return () => {
    cancelAnimationFrame(frame);
    root.removeEventListener("pointermove", follow);
    observer.disconnect(); size?.disconnect(); families.clear();
    root.querySelectorAll("[data-label-only]").forEach(el=>el.removeAttribute("data-label-only"));
    root.querySelectorAll("[data-glyph-label]").forEach(el=>el.removeAttribute("data-glyph-label")); unsubscribe(); clearTimeout(statusTimer);
    timers.forEach(clearTimeout); timers.clear(); operations.clear();
    updates.forEach(clearTimeout); updates.clear();
    releasePresses();
    window.removeEventListener("pointerup", releasePresses); window.removeEventListener("pointercancel", releasePresses);
    root.removeEventListener("click", capture, true); root.removeEventListener("submit", capture, true);
    root.removeEventListener("keydown", markKeyboard, true);
    delete root.dataset.navigationKeyboard;
    root.removeEventListener("pointerdown", press, true); root.removeEventListener("invalid", invalid, true); root.removeEventListener("input", input, true);
    root.querySelectorAll<HTMLElement>("[data-interaction-id]").forEach((element) => {
      delete element.dataset.interactionId; delete element.dataset.interactionKind; delete element.dataset.operationState;
      delete element.dataset.ink; delete element.dataset.pressed; delete element.dataset.fieldState;
      delete element.dataset.valueUpdated;
    });
  };
}
