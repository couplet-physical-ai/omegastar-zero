// Copies plain text: the async Clipboard API, else a hidden textarea + execCommand (older WebViews, no permission).
// Copy buttons use `useCopyState` so a refused copy says "Couldn't copy" instead of nothing.
import { useEffect, useState } from "react";

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return legacyCopy(text);
  }
}

function legacyCopy(text: string): boolean {
  const active = document.activeElement as HTMLElement | null;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;top:-1000px;left:-1000px;opacity:0";
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  active?.focus({ preventScroll: true });
  return ok;
}

export type CopyState = "copied" | "failed" | null;

/** A copy button's moment of "Copied" (or a longer "Couldn't copy"), then back to idle. */
export function useCopyState(ms = 1500): [CopyState, (text: string | null | undefined) => void] {
  const [state, setState] = useState<CopyState>(null);
  useEffect(() => {
    if (!state) return;
    const t = setTimeout(() => setState(null), state === "failed" ? Math.max(ms, 2600) : ms);
    return () => clearTimeout(t);
  }, [state, ms]);
  const copy = (text: string | null | undefined) => {
    if (text) void copyText(text).then((ok) => setState(ok ? "copied" : "failed"));
  };
  return [state, copy];
}

export const COPY_FAILED = "Couldn't copy";
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
