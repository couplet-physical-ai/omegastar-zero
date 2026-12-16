// The few shell types the ported Docs views were written against, on the app router.
// A view gets one tab: the Docs route in front, as a page ref.

import { useEffect } from "react";

export { uuidv7 } from "./uuid";
export { isDesktop } from "./platform";

/** A Docs view and its parameters (`ds` space key, `pg` page id, `a` anchor, `t` thread). */
export interface PageRef {
  kind: string;
  params?: Record<string, string>;
}

export interface Tab {
  id: string;
  page: PageRef;
  title?: string;
}

/** The one tab Docs has: the route in front. */
export interface Session {
  activeSpace: string;
  tab: Tab;
}

export type Op = "tab_open";
export type OpArgs = { tab_open: { page: PageRef; space?: string } };

/** What the sidebar can ask of the shell. */
export interface Actions {
  call<O extends Op>(op: O, args: OpArgs[O]): Promise<Session | null>;
  palette?(): void;
  settings?(): void;
}

/** What every view gets. */
export interface PageProps {
  tab: Tab;
  setParams(p: Record<string, string>): void;
  setTitle(t: string): void;
  open(page: PageRef): void;
  visible: boolean;
}

/** Sign-in lives in the app shell: a reload asks for it again. */
export const data = {
  signIn: async (): Promise<void> => {
    location.reload();
  },
};

/** Agent tab tools are not part of this app; the hook keeps the call sites. */
export function useTabApi(_tab: string, _name: string, _fn: (a: Record<string, unknown>) => unknown) {
  useEffect(() => undefined, []);
}

export const catalog = { pages: [] as { kind: string; title: string }[] };

/** Tests: a session with the Docs home in front. */
export const initialSession = (_c?: unknown): Session => ({ activeSpace: "docs", tab: { id: "docs", page: { kind: "docs.home" } } });

/** Tests: the session after `op` (only `tab_open`, which puts a view in front). */
export const apply = (_c: unknown, s: Session, _op: Op, a: { page: PageRef }): Session => ({ ...s, tab: { ...s.tab, page: a.page } });
