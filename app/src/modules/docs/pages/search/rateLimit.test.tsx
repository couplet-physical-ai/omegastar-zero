// @vitest-environment jsdom
// docs-routes wave B rate-limits ranked search and backlinks per person (10/s, burst 20, 429 docs_rate_limited with
// Retry-After). Typing a 30-character query at 15 keys/s into the search page, the editor's page links (quick search)
// and its mention picker never shows an error: a 429 is waited out and tried once more, silently, and the results
// are the last query's. Quick search and people search aren't limited at all.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDocsServer } from "../../data/fake";
import { cache, setDocsTransport } from "../../data/store";
import { ConnectError } from "../../host/connect";
import { setDocsOwner } from "../../host/docsHost";
import { installViewRoutes } from "../home/fakeViews";
import { viewProps } from "../home/viewTesting";
import { makeServices } from "../page/services";
import { docsApi, retryBusy } from "../../data/client";
import type { DocsTransport } from "../../data/transport";
import { codeWords } from "../../data/codeWords";
import type { PageProps } from "../../host/omega";
import DocsSearchPage from "./DocsSearchPage";

const QUERY = "receiver panel cleaning steps";
const KEY_MS = 1000 / 15;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let s: FakeDocsServer;
/** The limiter as the server keeps it, per route: tokens refilled at `rate`/s up to `burst`. */
let bucket: { tokens: number; at: number; rate: number; burst: number };
let refused: string[];
let calls: string[];
/** How long a ranked search takes, and how many one person may have in flight (the third: 429). */
let slowMs = 0;
let inFlight = 0;
const IN_FLIGHT_MAX = 2;

beforeEach(() => {
  setDocsOwner(() => "alice");
  localStorage.clear();
  cache.clear();
  s = new FakeDocsServer();
  installViewRoutes(s);
  s.addSpace("ENG", "Engineering");
  const p = s.addPage("ENG", "Receiver panel cleaning steps");
  s.pages.get(p.id)!.content = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Wash the receiver panels." }] }] };
  s.addPage("ENG", "Receiver design");
  refused = [];
  calls = [];
  slowMs = 0;
  inFlight = 0;
  bucket = { tokens: 0, at: performance.now(), rate: 1, burst: 1 };
  const send = s.request.bind(s);
  s.request = (async (m: Parameters<typeof send>[0], path: string, body?: unknown) => {
    calls.push(path);
    const limited = path.startsWith('/search?') || path.endsWith('/backlinks');
    const refuse = () => {
      refused.push(path);
      throw new ConnectError({ status: 429, code: "docs_rate_limited", message: "Too many requests", hint: "", body: { error: { code: "docs_rate_limited", retry_after_s: 1 } } });
    };
    if (limited && inFlight >= IN_FLIGHT_MAX) refuse();
    if (limited) {
      const now = performance.now();
      bucket.tokens = Math.min(bucket.burst, bucket.tokens + ((now - bucket.at) / 1000) * bucket.rate);
      bucket.at = now;
      if (bucket.tokens < 1) refuse();
      bucket.tokens -= 1;
      inFlight++;
      try {
        if (slowMs) await sleep(slowMs);
        return await send(m, path, body);
      } finally {
        inFlight--;
      }
    }
    return send(m, path, body);
  }) as typeof s.request;
  setDocsTransport(s);
});
afterEach(() => {
  cleanup();
  setDocsTransport(null);
  setDocsOwner(() => null);
});

function mount() {
  let props: PageProps = viewProps("docs.search", {});
  const setParams = vi.fn((patch: Record<string, string | undefined>) => {
    const next = Object.fromEntries(Object.entries({ ...props.tab.page.params, ...patch }).filter(([, x]) => x)) as Record<string, string>;
    props = { ...props, tab: { ...props.tab, page: { ...props.tab.page, params: next } } };
    r.rerender(<DocsSearchPage {...props} />);
  });
  props.setParams = setParams;
  const r = render(<DocsSearchPage {...props} />);
}

const noError = () => {
  expect(screen.queryByText(/Docs hit a problem|Too many requests|is busy|Try again/)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
};

describe("rate limits (429 docs_rate_limited) never reach the person", () => {
  it("the search page: 30 characters at 15 keys/s with the limit spent; the 429 is waited out silently and the results are the last query's", async () => {
    mount();
    const field = screen.getByRole("searchbox");
    for (let i = 1; i <= QUERY.length; i++) {
      fireEvent.change(field, { target: { value: QUERY.slice(0, i) } });
      // The limit spent elsewhere (another tab, an agent of the person's) as the last key lands: the debounced search
      // meets a 429, and its retry a second later is let through.
      if (i === QUERY.length) bucket = { ...bucket, tokens: 0, at: performance.now() };
      await sleep(KEY_MS);
      noError();
    }
    const list = await screen.findByRole("list", { name: `Results for ${QUERY}` }, { timeout: 4_000 });
    expect(within(list).getAllByRole("link")[0]!.textContent).toContain("Receiver panel cleaning steps");
    expect(refused.length).toBeGreaterThan(0);
    noError();
  }, 15_000);

  it("a slow search still running when the next two keystrokes fire (the third in flight is a 429): no error, the last query's results", async () => {
    bucket = { tokens: 20, at: performance.now(), rate: 10, burst: 20 };
    slowMs = 1_200;
    mount();
    const field = screen.getByRole("searchbox");
    for (const q of ["receiver", "receiver panel", "receiver panel cleaning"]) {
      fireEvent.change(field, { target: { value: q } });
      await sleep(300);
      noError();
    }
    const list = await screen.findByRole("list", { name: "Results for receiver panel cleaning" }, { timeout: 6_000 });
    expect(within(list).getAllByRole("link")[0]!.textContent).toContain("Receiver panel cleaning steps");
    expect(refused.length).toBeGreaterThan(0);
    await sleep(slowMs);
    expect(screen.getByRole("list", { name: "Results for receiver panel cleaning" })).toBeTruthy();
    noError();
  }, 15_000);

  it("the editor's page links (quick search) and mention picker: 30 keys at 15/s, all answered, none limited", async () => {
    const services = makeServices("p", "ENG", { open: () => {}, openSpace: () => {} } as never);
    const answers: unknown[] = [];
    for (let i = 1; i <= QUERY.length; i++) {
      answers.push(await services.searchPages!(QUERY.slice(0, i)), await services.searchPeople!(QUERY.slice(0, i)));
      await sleep(KEY_MS);
    }
    expect(answers.every(Array.isArray)).toBe(true);
    expect(refused).toEqual([]);
    expect(calls.filter((c) => c.startsWith("/quick")).length).toBe(QUERY.length);
    await waitFor(() => expect(calls.some((c) => c.startsWith("/principals"))).toBe(true));
  }, 15_000);
});

describe("the one silent retry's wait (API.md §1 error.retry_after_s)", () => {
  // oxlint-disable-next-line eslint/no-shadow, unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source; the inner name is the same thing, as in the Folio source
  const refusal = (status: number, code: string, s?: number) => new ConnectError({ status, code, message: "", hint: "", body: s === undefined ? { error: { code } } : { error: { code, retry_after_s: s } } });
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const waitFor1 = async (e: ConnectError) => {
    const waits: number[] = [];
    let n = 0;
    const r = await retryBusy(async () => (n++ ? "ok" : Promise.reject(e)), async (ms) => void waits.push(ms)).catch(() => "shown");
    return { r, waits, n };
  };
  it("the server's seconds (floor 250 ms), 1 s when absent; past 30 s it is shown, never waited out; other codes aren't retried", async () => {
    expect(await waitFor1(refusal(429, "docs_rate_limited", 2))).toEqual({ r: "ok", waits: [2000], n: 2 });
    expect(await waitFor1(refusal(429, "docs_rate_limited", 0))).toEqual({ r: "ok", waits: [250], n: 2 });
    expect(await waitFor1(refusal(429, "rate_limited"))).toEqual({ r: "ok", waits: [1000], n: 2 });
    expect(await waitFor1(refusal(429, "rate_limited", 31))).toEqual({ r: "shown", waits: [], n: 1 });
    expect(await waitFor1(refusal(503, "docs_search_busy"))).toEqual({ r: "ok", waits: [1000], n: 2 });
    expect(await waitFor1(refusal(503, "docs_import_settling", 5))).toEqual({ r: "ok", waits: [5000], n: 2 });
    expect(await waitFor1(refusal(423, "room_held", 300))).toEqual({ r: "shown", waits: [], n: 1 });
    expect(await waitFor1(refusal(503, "docs_tree_busy", 300))).toEqual({ r: "shown", waits: [], n: 1 });
    expect(await waitFor1(refusal(409, "docs_move_cycle"))).toEqual({ r: "shown", waits: [], n: 1 });
  });

  it("a content write's 503 db_busy (nothing applied, API.md §15 18:3xZ) goes again once; /state's room_store_slow too, after its 5 s", async () => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const api = (answers: ConnectError[]) => {
      const sent: string[] = [];
      const t = { request: async (m: string, p: string) => (sent.push(`${m} ${p}`), answers.length ? Promise.reject(answers.shift()) : { ok: true }) };
      return { sent, api: docsApi(t as unknown as DocsTransport, { unsure: (p) => sent.push(`reread ${p}`) }) };
    };
    const busy = () => refusal(503, "db_busy", 0.25);
    // A restore: refused once with nothing applied, sent again by itself, done; no "may have gone through", no re-read.
    let r = api([busy()]);
    await expect(r.api.restoreVersion("pg1", 3)).resolves.toEqual({ ok: true });
    expect(r.sent).toEqual(["POST /pages/pg1/versions/3/restore", "POST /pages/pg1/versions/3/restore"]);
    // Refused twice: nothing was changed either time, said so; still no re-read.
    r = api([busy(), busy()]);
    const e = await r.api.restoreVersion("pg1", 3).catch((x: ConnectError) => x);
    expect([codeWords(e), r.sent.length, r.sent.some((x) => x.startsWith("reread"))]).toEqual(["Omega Star was too busy, so nothing was changed. Try again in a moment.", 2, false]);
    // Any other write keeps the db_busy rule: never repeated by itself, the page read again.
    r = api([busy()]);
    await expect(r.api.updatePage("pg1", { title: "x" })).rejects.toMatchObject({ code: "db_busy" });
    expect(r.sent).toEqual(["PATCH /pages/pg1", "reread /pages/pg1"]);
    // The stored state not flushed yet: a read, asked once more after its Retry-After.
    const waits: number[] = [];
    let n = 0;
    const flushed = await retryBusy(async () => (n++ ? "stored" : Promise.reject(refusal(503, "room_store_slow", 5))), async (ms) => void waits.push(ms)).catch(() => "shown");
    expect([flushed, waits]).toEqual(["stored", [5000]]);
    expect(codeWords(refusal(503, "room_store_slow"))).toBe("Omega Star couldn't confirm your change was saved. The page now shows what was saved: check it before you try again.");
  });

  it("503 db_busy (candidate A): a read goes again after its 2 s; a write is never repeated by itself (it may have landed)", async () => {
    const e = refusal(503, "db_busy", 2);
    const once = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE") => {
      const waits: number[] = [];
      let n = 0;
      return retryBusy(async () => (n++ ? "ok" : Promise.reject(e)), async (ms) => void waits.push(ms), method).catch(() => "shown").then((r) => ({ r, waits, n }));
    };
    expect(await once("GET")).toEqual({ r: "ok", waits: [2000], n: 2 });
    for (const m of ["POST", "PUT", "PATCH", "DELETE"] as const) expect(await once(m), m).toEqual({ r: "shown", waits: [], n: 1 });
    expect(codeWords(e)).toBe("Omega Star was too busy to finish that, and it may have gone through. The page now shows what was saved: try again if your change isn't there.");
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
