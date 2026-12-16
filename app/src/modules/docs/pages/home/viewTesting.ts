// Test helpers for Docs' list views: the props a page component gets from the stage.

import { vi } from "vitest";
import type { PageProps } from "../../host/omega";

export function viewProps(kind: string, params?: Record<string, string>): PageProps {
  return {
    tab: { id: `t-${kind}`, page: { kind, params }, title: "" },
    setParams: vi.fn(),
    setTitle: vi.fn(),
    open: vi.fn(),
    visible: true,
  };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
