import { useEffect, useLayoutEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, type Appearance, type Me } from "./api.js";
import { readPreference, writePreference } from "./browser-preferences.js";
import { readableForeground, sanitizeAccent } from "./color.js";

type Edit = { accent?: string; theme?: NonNullable<Appearance["theme"]> };
const legacyOwner = "workbench-legacy-palette-owner";

export function legacyPalette(me: Me): Edit | null {
  const owner = readPreference(legacyOwner);
  if (owner && owner !== me.user.id) return null;
  const accent = sanitizeAccent(readPreference("workbench-accent"));
  const theme = readPreference("workbench-theme");
  const edit: Edit = {};
  // Older clients saved the defaults on every visit. Never seed the account
  // with those defaults just because a fresh browser happened to log in first.
  if (!me.appearance?.accent && accent !== sanitizeAccent(null)) edit.accent = accent;
  if (!me.appearance?.theme && (theme === "dark" || theme === "system")) edit.theme = theme;
  return Object.keys(edit).length ? edit : null;
}

// AppShell is keyed by membership. A new identity gets a separate draft,
// and outstanding responses can only patch the original account's cache.
export function useAccountAppearance(me: Me) {
  const accountId = me.user.id;
  const client = useQueryClient();
  const [seed, setSeed] = useState(() => legacyPalette(me));
  const [edit, setEdit] = useState<Edit | null>(null);
  const [ack, setAck] = useState(me.appearance);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const server = (ack?.revision ?? 0) > (me.appearance?.revision ?? 0) ? ack : me.appearance;
  const theme = edit?.theme ?? server?.theme ?? seed?.theme ?? "light";
  const accent = sanitizeAccent(edit?.accent ?? server?.accent ?? seed?.accent);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.setProperty("--accent", accent);
    root.style.setProperty("--accent-strong", "color-mix(in srgb, " + accent + " 72%, var(--text))");
    root.style.setProperty("--accent-foreground", readableForeground(accent));
    root.style.setProperty("--accent-soft", "color-mix(in srgb, " + accent + " 13%, transparent)");
    return () => {
      delete root.dataset.theme;
      for (const name of ["--accent", "--accent-strong", "--accent-foreground", "--accent-soft"]) {
        root.style.removeProperty(name);
      }
    };
  }, [accent, theme]);

  useEffect(() => {
    if (!readPreference(legacyOwner)) writePreference(legacyOwner, accountId);
    const resume = () => setFailed(false);
    window.addEventListener("online", resume);
    return () => window.removeEventListener("online", resume);
  }, [accountId]);

  const supported = me.appearance !== undefined;
  useEffect(() => {
    const patch = edit ?? seed;
    if (!supported || !patch || saving || failed) return;
    let started = false;
    const save = () => {
      if (started) return;
      started = true;
      setSaving(true);
      void api<Appearance>("/api/auth/appearance", {
        method: "PATCH", keepalive: true, timeoutMs: 15_000,
        body: { accountId, ...patch, initialize: !edit },
      }).then((row) => {
        if (row.userId !== accountId || !Number.isInteger(row.revision)) throw new Error("Invalid appearance");
        client.setQueryData<Me | null>(["me"], (previous) =>
          previous?.user.id === accountId && (previous.appearance?.revision ?? 0) < row.revision
            ? { ...previous, appearance: row } : previous);
        setAck(row);
        if (edit) {
          setEdit((pending) => {
            if (!pending) return null;
            const remaining = { ...pending };
            if (pending.accent === patch.accent) delete remaining.accent;
            if (pending.theme === patch.theme) delete remaining.theme;
            return Object.keys(remaining).length ? remaining : null;
          });
        } else setSeed(null);
      }).catch(() => setFailed(true)).finally(() => setSaving(false));
    };
    // Continuous dragging changes pixels immediately but emits one final write.
    const timer = window.setTimeout(save, edit ? 280 : 0);
    window.addEventListener("pagehide", save);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", save);
    };
  }, [client, accountId, edit, seed, saving, failed, supported]);

  return {
    theme, accent, failed, saving: supported && !failed && (saving || !!edit),
    change: (next: Edit) => {
      setFailed(false);
      setEdit((current) => ({ ...current, ...next }));
    },
    retry: () => setFailed(false),
  };
}
