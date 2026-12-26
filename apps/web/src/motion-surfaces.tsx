import { motion, useIsPresent, type HTMLMotionProps } from "motion/react";
import type { ReactNode, RefObject } from "react";
import { useMotionPreference } from "./motion-preference.js";
import { paneExit, paneSpring } from "./reference-motion.js";

// A dialog stays centred. A menu unfolds around its trigger. The side panel
// enters from the edge that anchors it. Closing layers never intercept a tap.
const popupSpring = { type: "spring", stiffness: 398, damping: 26, mass: .9 } as const;

export function FloatingPanel({ children, ...props }: HTMLMotionProps<"div">) {
  const { reduced } = useMotionPreference();
  const present = useIsPresent();
  const above = props.className?.includes("effort-panel");
  return <motion.div {...props} data-floating="" aria-hidden={!present} inert={!present}
    initial={reduced ? false : { scaleX: .78, scaleY: .52, opacity: 0, y: above ? 10 : -10 }}
    animate={{ scaleX: 1, scaleY: 1, opacity: 1, y: 0 }}
    transition={reduced ? { duration: 0 } : { ...popupSpring, opacity: { duration: .14 } }}
    exit={{ scaleX: .89, scaleY: .68, opacity: 0, y: above ? 6 : -6, transition: reduced ? { duration: 0 } : paneExit }}>
    {children}
  </motion.div>;
}

export function SidePanel({ panelRef, ...props }: HTMLMotionProps<"aside"> & { panelRef: RefObject<HTMLElement | null> }) {
  const present = useIsPresent();
  const { reduced } = useMotionPreference();
  const slide = window.matchMedia("(max-width: 1023px)").matches ? { y: "40%", x: "0%" } : { x: "80%", y: "0%" };
  return <motion.aside {...props} ref={panelRef} aria-hidden={!present} inert={!present} data-floating=""
    initial={reduced ? false : { ...slide, opacity: 0 }}
    animate={{ x: "0%", y: "0%", opacity: 1 }}
    exit={{ ...slide, opacity: 0, transition: reduced ? { duration: 0 } : { duration: .21, ease: [.4, 0, .6, 1] } }}
    transition={reduced ? { duration: 0 } : { type: "spring", stiffness: 337, damping: 32, opacity: { duration: .16 } }} />;
}

export function ProjectComposer({ name, onClose, children }: { name: string; onClose: () => void; children: ReactNode }) {
  const present = useIsPresent();
  const { reduced } = useMotionPreference();
  return <>
    <motion.button aria-label={"关闭" + name} aria-hidden={!present} inert={!present} className="project-composer-backdrop"
      onClick={onClose} type="button" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
      transition={{ duration: reduced ? 0 : .16 }} />
    <motion.section aria-modal="true" aria-label={name} data-ui="card" className="project-create-panel project-quick-composer" role="dialog"
      inert={!present} aria-hidden={!present} initial={reduced ? false : { opacity: 0, scale: .92 }}
      animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: .97, transition: reduced ? { duration: 0 } : paneExit }}
      transition={reduced ? { duration: 0 } : { ...paneSpring, opacity: { duration: .2 } }}>
      {children}
    </motion.section>
  </>;
}
