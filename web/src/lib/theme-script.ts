// Light/dark theme bootstrap. Plain module (no "use client") so the server layout can inline the script.
// The theme lives on <html data-theme="light|dark">; globals.css swaps the palette variables on it.

/** localStorage key of the user's explicit choice; absent = follow prefers-color-scheme. */
export const THEME_STORAGE_KEY = "hunch-theme";

/** Runs in <head> before first paint, so the page never flashes the wrong palette. */
export const THEME_SCRIPT = `(function(){try{var t=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});if(t!=="light"&&t!=="dark")t=window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";document.documentElement.setAttribute("data-theme",t)}catch(e){}})();`;
