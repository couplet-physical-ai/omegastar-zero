// @vitest-environment jsdom
// Lookup cache: a failed load is "couldn't load" (never "not found") and retries; includes revalidate on open.
import "../testing/setup";
import { describe, expect, it } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import { DocStatic } from "../DocStatic";
import type { DocServices } from "../types";

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const settled = async (el: HTMLElement) => {
  await waitFor(() => expect(el.querySelectorAll(".os-include-notice").length + Number(!el.textContent!.includes("…"))).toBe(2));
  await flush();
};
const srcDoc = (t: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });
const doc = (n: string) => ({
  type: "doc",
  content: [
    { type: "paragraph", content: [{ type: "text", text: "see " }, { type: "pageLink", attrs: { pageId: `0198a8f2-0000-7000-8000-b0000000000${n}`, targetBlockId: null } }] },
    { type: "include", attrs: { blockId: `inc${n}aaaaaa`.slice(0, 10), pageId: `0198a8f2-0000-7000-8000-c0000000000${n}`, targetBlockId: null } },
    { type: "childPages", attrs: { blockId: `chl${n}aaaaaa`.slice(0, 10), pageId: null, depth: 1 } },
  ],
});

function flaky() {
  const net = { online: false, calls: 0 };
  const fail = () => Promise.reject(new Error("offline"));
  const call = <T,>(v: T) => (net.calls++, net.online ? Promise.resolve(v) : fail());
  const services = {
    resolvePage: () => call({ title: "Budget", space: "Fin" }),
    getPage: () => call({ title: "C", doc: srcDoc("Body of C") }),
    childPages: () => call([{ id: "k1", title: "Child one" }]),
    openPage: () => {},
  } as unknown as DocServices;
  return { net, services };
}

const view = (n: string, services: DocServices) => render(<DocStatic doc={doc(n)} width="narrow" services={services} pageId={`pg-A${n}`} />);

describe("lookup cache failures", () => {
  it("shows a rejected load as couldn't load, never not found or deleted, and retries on reopen", async () => {
    const { net, services } = flaky();
    const r1 = view("1", services);
    await settled(r1.container);
    const text = r1.container.textContent!;
    expect(text).toContain("Couldn't load");
    expect(text).not.toMatch(/not found|deleted|No child pages yet/);
    r1.unmount();
    net.online = true;
    const r2 = view("1", services);
    await waitFor(() => expect(r2.container.textContent).toContain("Body of C"));
    expect(r2.container.textContent).toContain("Budget");
    expect(r2.container.textContent).toContain("Body of C");
    expect(r2.container.textContent).toContain("Child one");
    r2.unmount();
  });

  it("retries a failed load when the browser comes back online", async () => {
    const { net, services } = flaky();
    const r = view("2", services);
    await settled(r.container);
    const before = net.calls;
    net.online = true;
    await act(async () => void window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(r.container.textContent).toContain("Child one"));
    expect(net.calls).toBe(before + 3);
    expect(r.container.textContent).toContain("Budget");
    expect(r.container.textContent).toContain("Child one");
    r.unmount();
  });

  it("does not refetch a loaded value on re-render", async () => {
    let gets = 0;
    const services = { getPage: async () => (gets++, { title: "E", doc: srcDoc("E body") }), openPage: () => {} } as unknown as DocServices;
    const d = { type: "doc", content: [{ type: "include", attrs: { blockId: "inc3aaaaaa", pageId: "0198a8f2-0000-7000-8000-e00000000000", targetBlockId: null } }] };
    const r = render(<DocStatic doc={d} width="narrow" services={services} pageId="pg-A3" />);
    await waitFor(() => expect(r.container.textContent).toContain("E body"));
    r.rerender(<DocStatic doc={d} width="wide" services={services} pageId="pg-A3" />);
    await flush();
    expect(gets).toBe(1);
    r.unmount();
  });
});

describe("include revalidation", () => {
  it("shows the cached content at once and the source's current content after reopen", async () => {
    let version = "v1 of page D";
    const services = { getPage: async () => ({ title: "D", doc: srcDoc(version) }), openPage: () => {} } as unknown as DocServices;
    const d = { type: "doc", content: [{ type: "include", attrs: { blockId: "inc4aaaaaa", pageId: "0198a8f2-0000-7000-8000-d00000000000", targetBlockId: null } }] };
    const r1 = render(<DocStatic doc={d} width="narrow" services={services} pageId="pg-A4" />);
    await waitFor(() => expect(r1.container.textContent).toContain("v1 of page D"));
    r1.unmount();
    version = "v2 of page D";
    const r2 = render(<DocStatic doc={d} width="narrow" services={services} pageId="pg-A4" />);
    expect(r2.container.textContent).toContain("v1 of page D");
    await waitFor(() => expect(r2.container.textContent).toContain("v2 of page D"));
    r2.unmount();
  });
});

describe("page events and missing pages", () => {
  it("an open page link, include and child pages update in place when the host says the page changed", async () => {
    const page = "0198a8f2-0000-7000-8000-f00000000001";
    let v = 1;
    const subs = new Map<string, Set<() => void>>();
    const services = {
      resolvePage: async () => ({ title: `Title ${v}`, space: "S" }),
      getPage: async () => ({ title: "F", doc: srcDoc(`Body ${v}`) }),
      childPages: async () => [{ id: "k1", title: `Kid ${v}` }],
      subscribePage: (id: string, fn: () => void) => {
        const s = subs.get(id) ?? new Set();
        subs.set(id, s.add(fn));
        return () => void s.delete(fn);
      },
      openPage: () => {},
    } as unknown as DocServices;
    const d = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: page, targetBlockId: null } }] },
        { type: "include", attrs: { blockId: "inc5aaaaaa", pageId: page, targetBlockId: null } },
        { type: "childPages", attrs: { blockId: "chl5aaaaaa", pageId: page, depth: 1 } },
      ],
    };
    const r = render(<DocStatic doc={d} width="narrow" services={services} pageId="0198a8f2-0000-7000-8000-f00000000002" />);
    await waitFor(() => expect(r.container.textContent).toMatch(/Title 1.*Body 1.*Kid 1/s));
    v = 2;
    act(() => subs.get(page)?.forEach((fn) => fn()));
    await waitFor(() => expect(r.container.textContent).toMatch(/Title 2.*Body 2.*Kid 2/s));
    r.unmount();
    expect([...subs.values()].every((s) => s.size === 0)).toBe(true);
  });

  it("the host's null is \"Page not found\"; a rejection stays \"Couldn't load page\"", async () => {
    const gone = "0198a8f2-0000-7000-8000-f00000000003";
    const down = "0198a8f2-0000-7000-8000-f00000000004";
    const services = { resolvePage: async (id: string) => (id === gone ? null : Promise.reject(new Error("x"))), openPage: () => {} } as unknown as DocServices;
    const link = (id: string) => ({ type: "pageLink", attrs: { pageId: id, targetBlockId: null } });
    const d = { type: "doc", content: [{ type: "paragraph", content: [link(gone), { type: "text", text: " " }, link(down)] }] };
    const r = render(<DocStatic doc={d} width="narrow" services={services} pageId="0198a8f2-0000-7000-8000-f00000000005" />);
    await waitFor(() => expect(r.container.textContent).toMatch(/Page not found.*Couldn't load page/s));
    const tips = [...r.container.querySelectorAll(".os-pagelink a")].map((a) => a.getAttribute("title"));
    expect(tips).toEqual(["This page was deleted or isn't available to you", "Couldn't load this page's title right now"]);
    r.unmount();
  });
});
