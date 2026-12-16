// Platform-aware shortcut labels: "Mod-Shift-m" → "⌘⇧M" on macOS, "Ctrl+Shift+M" elsewhere.
import { isMac as macPlatform } from "../../host/helpers";

export const isMac = macPlatform();

const MAC: Record<string, string> = { Mod: "⌘", Meta: "⌘", Ctrl: "⌃", Control: "⌃", Alt: "⌥", Shift: "⇧" };
const PC: Record<string, string> = { Mod: "Ctrl", Meta: "Win", Ctrl: "Ctrl", Control: "Ctrl", Alt: "Alt", Shift: "Shift" };
const KEY_NAMES: Record<string, string> = {
  Enter: "↵", Backspace: "⌫", Delete: "Del", Escape: "Esc", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→",
  Space: "Space", Tab: "Tab", " ": "Space",
};

export function keyLabel(binding: string): string {
  const parts = binding.split(/-(?!$)/);
  const key = parts.pop() ?? "";
  const mods = parts.map((m) => (isMac ? MAC : PC)[m] ?? m);
  const k = KEY_NAMES[key] ?? (key.length === 1 ? key.toUpperCase() : key);
  return isMac ? `${mods.join("")}${k}` : [...mods, k].join("+");
}

/** Separate key caps for a shortcut sheet. */
export function keyCaps(binding: string): string[] {
  const parts = binding.split(/-(?!$)/);
  const key = parts.pop() ?? "";
  return [...parts.map((m) => (isMac ? MAC : PC)[m] ?? m), KEY_NAMES[key] ?? (key.length === 1 ? key.toUpperCase() : key)];
}
