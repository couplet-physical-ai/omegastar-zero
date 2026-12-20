// Test helpers: what the chat server answers through the proxy when it turns a request down, and the screen a test
// runs on. Only tests import this file.
import { vi } from "vitest";

import type { Reply } from "../../ui/form/testing";

export const refused = (msg: string, varName?: string): Reply => ({
  status: 400,
  body: { result: "error", msg, code: "BAD_REQUEST", ...(varName ? { var_name: varName } : {}) },
});

/** Makes `matchMedia` answer as a phone (`max-width: 640px`) and/or a touch screen (`hover: none`, `pointer: coarse`). */
export function stubScreen({ phone = false, touch = false }: { phone?: boolean; touch?: boolean }): void {
  const matches = (query: string) => (query.includes("max-width: 640px") && phone) || (query.includes("hover: none") && touch);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: matches(query),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}
