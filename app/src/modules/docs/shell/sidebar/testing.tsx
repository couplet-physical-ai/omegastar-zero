// Tests only (never imported by the app): the Docs column mounted on the fake server, with a session whose front
// tab is a Docs view.

import { render } from "@testing-library/react";
import { PermissionsProvider } from "../../../../ui";
import { vi } from "vitest";
import { catalog, type Session } from "../../host/omega";
import { apply, initialSession } from "../../host/omega";
import type { Actions } from "../../host/omega";
import { FakeDocsServer } from "../../data/fake";
import { setDocsTransport } from "../../data/store";
import DocsSidebar from "../DocsSidebar";
import { installSpacesRoutes } from "./fakeSpaces";

/** ENG (yours to edit), OPS (view only), PUMP (starred) and Grace's personal space. */
export function docsServer(): FakeDocsServer {
  const s = new FakeDocsServer();
  installSpacesRoutes(s);
  s.addSpace("ENG", "Engineering", "edit");
  s.addSpace("OPS", "Field operations", "view");
  s.addSpace("PUMP", "Pumps").starred = true;
  s.addSpace("~grace", "Grace Hopper", "view");
  setDocsTransport(s);
  return s;
}

export const GRACE = { id: "0190a000-0000-7000-8000-0000000000b2", email: "grace@example.com", name: "Grace Hopper", avatar_url: null };

/** A session whose front tab is this Docs view. */
export const docsSession = (kind: string, params: Record<string, string> = {}): Session => {
  const s = initialSession(catalog);
  return apply(catalog, s, "tab_open", { page: { kind, params }, space: s.activeSpace } as never);
};

/** `can`: the permissions the signed-in person holds (default: `docs:write`, so lists offer Add new space). */
export function mountColumn(session: Session, can: (permission: string) => boolean = (p) => p === "docs:write") {
  const actions: Actions = { call: vi.fn(async () => null), palette: vi.fn(), settings: vi.fn() };
  const ui = (s: Session) => (
    <PermissionsProvider can={can}>
      <nav className="sidebar">
        <DocsSidebar session={s} actions={actions} />
      </nav>
    </PermissionsProvider>
  );
  const view = render(ui(session));
  return { actions, view, rerender: (s: Session) => view.rerender(ui(s)) };
}

/** The tab_open a plain click asks for: that Docs view, in the session's active space. */
export const opened = (session: Session, kind: string, params: Record<string, string>) => ["tab_open", { page: { kind, params }, space: session.activeSpace }];
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
