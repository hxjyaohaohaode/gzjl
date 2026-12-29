import { ArrowDownToLine } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** One continuous reading surface, underneath the independently floating controls.
 * Only keep following an answer while the reader is at the end of the thread. */
export function AiChatViewport({ threadKey, children, composer }: {
  threadKey: string;
  children: ReactNode;
  composer: (jump: ReactNode) => ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [away, setAway] = useState(false);
  const toEnd = () => {
    pinned.current = true;
    setAway(false);
    if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
  };

  useLayoutEffect(() => {
    // Reset the reading position, not the editor. Replacing the textarea
    // during navigation can discard input already dispatched by a mobile IME.
    pinned.current = true;
    const element = root.current!;
    const transcript = feed.current!;
    const controls = dock.current!;
    const bar = document.querySelector<HTMLElement>(".app-mobile-nav");
    const screen = window.visualViewport;
    let frame = 0;
    let unfocusedHeight = window.innerHeight;
    const set = (key: string, value: number) => {
      const pixels = Math.round(value) + "px";
      if (element.style.getPropertyValue(key) !== pixels) element.style.setProperty(key, pixels);
    };
    const measure = () => {
      const compact = window.matchMedia("(max-width: 1023px)").matches;
      const focused = controls.contains(document.activeElement);
      if (!focused) unfocusedHeight = window.innerHeight;
      // On Safari the visual viewport pans as well as resizing for the keyboard.
      // Pinch zoom should still allow native panning without reflowing messages.
      const useVisual = screen && Math.abs(screen.scale - 1) < .02;
      const visible = useVisual ? screen.height : window.innerHeight;
      const pan = useVisual ? Math.max(0, screen.offsetTop) : 0;
      const keyboard = compact && (window.innerHeight - visible > 100 ||
        (focused && (unfocusedHeight - visible > 100 || visible < 415)));
      document.body.toggleAttribute("data-chat-keyboard", keyboard);
      const rect = bar?.getBoundingClientRect();
      const bottom = !keyboard && rect?.height ? Math.max(0, window.innerHeight - rect.top) : 0;
      // Layout coordinates, independent of transition transforms and focus scroll.
      let top = 0;
      for (let current: HTMLElement | null = element; current; current = current.offsetParent as HTMLElement | null)
        top += current.offsetTop + (current.offsetParent?.clientTop ?? 0);
      set("--chat-head", top);
      set("--chat-view", visible + pan);
      set("--chat-readable-top", Math.max(top, pan));
      set("--chat-nav", bottom);
      set("--chat-controls", controls.offsetHeight);
      set("--chat-draft-limit", Math.min(compact ? 140 : 155, Math.max(35, (visible - top - bottom - 118) * .54)));
      if (pinned.current) transcript.scrollTop = transcript.scrollHeight;
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure(); });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(controls);
    document.querySelectorAll(".app-page-header, .workspace-section-nav, .app-topbar, .app-mobile-nav")
      .forEach((item) => observer.observe(item));
    // This also covers streaming deltas, expanding citations, delayed fonts and
    // the final replacement of a stream with the verified, formatted answer.
    const content = new ResizeObserver(() => {
      if (pinned.current) {
        transcript.scrollTop = transcript.scrollHeight;
        setAway(false);
      }
    });
    content.observe(messages.current!);
    measure();
    window.addEventListener("resize", schedule);
    controls.addEventListener("focusin", schedule);
    controls.addEventListener("focusout", schedule);
    screen?.addEventListener("resize", schedule);
    screen?.addEventListener("scroll", schedule);
    return () => {
      document.body.removeAttribute("data-chat-keyboard");
      observer.disconnect();
      content.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      controls.removeEventListener("focusin", schedule);
      controls.removeEventListener("focusout", schedule);
      screen?.removeEventListener("resize", schedule);
      screen?.removeEventListener("scroll", schedule);
    };
  }, [threadKey]);

  return <div className="ai-chat-viewport" ref={root}>
    <div key={threadKey} className="ai-chat-transcript" ref={feed} tabIndex={0} aria-label="对话内容" role="region" aria-live="polite"
      onScroll={({ currentTarget: node }) => {
        const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
        pinned.current = distance < 40;
        setAway(distance > 100);
      }}>
      <div className="ai-chat-thread space-y-4" ref={messages}>{children}</div>
    </div>
    <div className="ai-chat-dock" ref={dock} onSubmitCapture={toEnd}>
      {composer(away && <button className="chat-jump" aria-label="回到最新消息" title="回到最新消息" type="button"
        onClick={toEnd}><ArrowDownToLine size={18} aria-hidden="true" /></button>)}
    </div>
  </div>;
}
