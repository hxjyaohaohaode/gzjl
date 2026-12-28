import { useSyncExternalStore } from "react";

const media = () => window.matchMedia("(max-width: 1023px)");
function subscribe(update: () => void) {
  const match = media();
  match.addEventListener("change", update);
  return () => match.removeEventListener("change", update);
}

const isCompact = () => media().matches;
const host = () => document.getElementById("chat-toolbar-host");
// React rechecks the snapshot after the shell has committed the portal host.
export function useChatToolbar() {
  const compact = useSyncExternalStore(subscribe, isCompact);
  const toolbar = useSyncExternalStore(subscribe, host);
  return { toolbar, compact };
}
