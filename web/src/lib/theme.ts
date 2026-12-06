"use client";
// The app theme as a hook (next-themes compatible shape: resolvedTheme + setTheme), backed by <html data-theme>.
import { useCallback, useSyncExternalStore } from "react";
import { THEME_STORAGE_KEY } from "./theme-script";

export type ThemeName = "light" | "dark";

const media = () => window.matchMedia("(prefers-color-scheme: dark)");

function stored(): ThemeName | null {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    return v === "light" || v === "dark" ? v : null;
  } catch {
    return null;
  }
}

function apply(theme: ThemeName) {
  document.documentElement.setAttribute("data-theme", theme);
}

function snapshot(): ThemeName {
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  // no explicit choice: follow the OS as it changes
  const mq = media();
  const onMedia = () => {
    if (!stored()) apply(mq.matches ? "dark" : "light");
  };
  // another tab changed the choice
  const onStorage = (e: StorageEvent) => {
    if (e.key === THEME_STORAGE_KEY) apply(stored() ?? (mq.matches ? "dark" : "light"));
  };
  mq.addEventListener("change", onMedia);
  window.addEventListener("storage", onStorage);
  return () => {
    observer.disconnect();
    mq.removeEventListener("change", onMedia);
    window.removeEventListener("storage", onStorage);
  };
}

export function useTheme(): { resolvedTheme: ThemeName; setTheme: (theme: ThemeName) => void } {
  const resolvedTheme = useSyncExternalStore(subscribe, snapshot, () => "light" as const);
  const setTheme = useCallback((theme: ThemeName) => {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // private mode: the choice lasts for this page only
    }
    apply(theme);
  }, []);
  return { resolvedTheme, setTheme };
}
