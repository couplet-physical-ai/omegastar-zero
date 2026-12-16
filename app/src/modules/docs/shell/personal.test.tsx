// @vitest-environment jsdom
// Your personal space on the Docs side: /me names it (the server made it), picking Docs and a bare /docs link land
// there once Docs' column is in, an agent has none, a slow or failed /me gives up, and a stale space list is reread.

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalog } from "../host/omega";
import { ConnectError } from "../host/connect";
import { initialSession } from "../host/omega";
import { parseDeepLink } from "../host/deepLink";
import { openDocs } from "../host/shell";
import { paths } from "../data/client";
import { FakeDocsServer } from "../data/fake";
import { useMe, useSpaces } from "../data/hooks";
import { cache, docs, setDocsTransport } from "../data/store";
import type { DocSpace, ListOut } from "../data/types";
import "./DocsSidebar";
import { isYours, listable, personalSpaceKey, useYourSpace } from "./personal";

let s: FakeDocsServer;

beforeEach(() => {
  s = new FakeDocsServer();
  s.addSpace("ENG", "Engineering");
  setDocsTransport(s);
});
afterEach(() => {
  cleanup();
  setDocsTransport(null);
});

describe("landing in your personal space", () => {
  it("picking Docs reads /me, which makes your space, and opens it; after that /me in memory answers", async () => {
    const call = vi.fn(async () => null);
    const session = initialSession(catalog);
    await openDocs(session, call);
    expect(call).toHaveBeenLastCalledWith("tab_open", { page: { kind: "docs.space", params: { ds: "~ada" } }, space: session.activeSpace });
    expect(s.spaces.get("~ada")).toMatchObject({ kind: "personal", owner: s.me });
    const n = s.calls.length;
    expect(await personalSpaceKey(1_000)).toBe("~ada");
    expect(s.calls).toHaveLength(n);
  });

  it("a bare /docs link is Docs home until Docs has read /me, then your personal space", async () => {
    expect(parseDeepLink("omegastar://docs")).toEqual({ kind: "page", page: { kind: "docs.home" } });
    await personalSpaceKey(1_000);
    expect(parseDeepLink("omegastar://docs")).toEqual({ kind: "page", page: { kind: "docs.space", params: { ds: "~ada" } } });
    expect(parseDeepLink(`${location.origin}/docs`)).toEqual({ kind: "page", page: { kind: "docs.space", params: { ds: "~ada" } } });
    // Another person signs in: Docs forgets what it read, so the link is Docs home again until their /me.
    setDocsTransport(s);
    expect(parseDeepLink("omegastar://docs")).toEqual({ kind: "page", page: { kind: "docs.home" } });
  });

  it("an agent has none (Docs home); a failed or slow /me gives up", async () => {
    s.personalOnMe = false;
    const call = vi.fn(async () => null);
    const session = initialSession(catalog);
    await openDocs(session, call);
    expect(call).toHaveBeenLastCalledWith("tab_open", { page: { kind: "docs.home" }, space: session.activeSpace });
    expect(s.spaces.has("~ada")).toBe(false);
    expect(parseDeepLink("omegastar://docs")).toEqual({ kind: "page", page: { kind: "docs.home" } });
    setDocsTransport(s);
    s.failNext = { match: /^GET \/me$/, error: new ConnectError({ code: "network", message: "offline" }) };
    expect(await personalSpaceKey(1_000)).toBeNull();
    setDocsTransport(s);
    s.latency = 200;
    expect(await personalSpaceKey(10)).toBeNull();
  });
});

describe("lists", () => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const sp = (key: string) => ({ key, kind: key.startsWith("~") ? "personal" : "team" }) as DocSpace;

  it("show team spaces and yours, never another person's personal space", () => {
    const all = [sp("ENG"), sp("~ada"), sp("~grace")];
    expect(listable(all, "~ada").map((x) => x.key)).toEqual(["ENG", "~ada"]);
    expect(listable(all, null).map((x) => x.key)).toEqual(["ENG"]);
    expect(isYours(sp("~ada"), undefined)).toBe(true);
    expect(isYours(sp("ENG"), undefined)).toBe(false);
  });

  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  function Probe() {
    const spaces = useSpaces();
    const mine = useYourSpace(useMe().data, spaces.data);
    return <p data-testid="probe">{`${mine}|${(spaces.data?.items ?? []).map((x) => x.key).join(",")}`}</p>;
  }

  it("a list read before /me made your personal space is read again, once", async () => {
    await cache.fetch(paths.spaces(), () => docs().get<ListOut<DocSpace>>(paths.spaces()));
    await new Promise((r) => setTimeout(r, 5));
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("~ada|ENG,~ada"));
    await new Promise((r) => setTimeout(r, 20));
    expect(s.calls.filter((c) => c === "GET /spaces")).toHaveLength(2);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
