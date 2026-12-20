export type Theme = "system" | "light" | "dark";

const KEY = "omz.theme";

/** The page's canvas per theme (tokens.css `--bg`), which index.html and the manifest also give the browser's bars. */
export const THEME_COLORS = { light: "#f4f1eb", dark: "#090807" } as const;

/** Points the browser's bars and an installed app's status bar at the chosen theme, or back at the system's. */
export function syncThemeColor(theme: Theme, root: ParentNode = document): void {
  for (const meta of root.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const scheme = (meta.getAttribute("media") ?? "").includes("dark") ? "dark" : "light";
    meta.content = THEME_COLORS[theme === "system" ? scheme : theme];
  }
}

export function storedTheme(): Theme {
  const value = localStorage.getItem(KEY);
  return value === "light" || value === "dark" ? value : "system";
}

export function applyTheme(theme: Theme): void {
  if (theme === "system") {
    delete document.documentElement.dataset.theme;
    localStorage.removeItem(KEY);
  } else {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(KEY, theme);
  }
  syncThemeColor(theme);
}

/** The theme the page shows now, resolving "system" through the OS setting. */
export function effectiveTheme(theme: Theme): "light" | "dark" {
  if (theme !== "system") return theme;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
