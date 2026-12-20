// @vitest-environment happy-dom
import { act, useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { api, useTransport } from "../api/client";
import { webTransport } from "../api/transport";
import { ModuleNotReady, NoAccess } from "../ui";
import { render, settle, unmount } from "../ui/form/testing";
import { forgetGates, keptGates, useGate } from "./gate";
import { type Me, SessionProvider, useSession } from "./session";

const ME: Me = { id: "p1", email: "a@example.org", name: "A", roles: ["member"], permissions: [], photo_url: null };

type Reply = { status: number; body: unknown } | "network";

/** A server at `base` whose `/api/v1/demo/status` answers are held until the test sends the next one; records each path. */
function server(base = "https://one.example") {
  const asked: string[] = [];
  const waiting: ((reply: Reply) => void)[] = [];
  const encoder = new TextEncoder();
  useTransport({
    ...webTransport,
    url: (path) => `${base}${path}`,
    request: (_method, path) => {
      asked.push(path);
      if (path !== "/api/v1/demo/status") return Promise.resolve({ status: 200, contentType: "application/json", body: encoder.encode(JSON.stringify({ items: [] })) });
      return new Promise((resolve, reject) =>
        waiting.push((reply) =>
          reply === "network" ? reject(new Error("offline")) : resolve({ status: reply.status, contentType: "application/json", body: encoder.encode(JSON.stringify(reply.body)) }),
        ),
      );
    },
  });
  return {
    asked,
    async answer(reply: Reply) {
      const next = waiting.shift();
      if (!next) throw new Error("no status request is waiting");
      await act(async () => next(reply));
      await settle();
    },
  };
}

/** A module page shaped like the real ones: its gate, then the shared states, else its work (which asks for data). */
function Demo() {
  const gate = useGate("demo", () => api.get<{ ready: boolean; title: string }>("/api/v1/demo/status"), "status", (data) => data.ready);
  const lost = gate.error?.status === 0 && gate.kept;
  if (gate.error && gate.data === undefined && !lost) {
    if (gate.error.status === 403) return <NoAccess title="Demo" permission="Demo access" />;
    if (gate.error.code === "demo_not_installed") return <ModuleNotReady title="Demo" state="not_installed" admin={false} />;
    return <p className="demo-error">Demo could not be loaded.</p>;
  }
  // The kept marker paints the work's shell; its title waits for this visit's answer.
  if (gate.data === undefined) return gate.kept ? <Work title={null} /> : <p className="demo-loading">Loading</p>;
  if (!gate.data.ready) return <ModuleNotReady title="Demo" state="starting" admin={false} />;
  return <Work title={gate.data.title} />;
}

function Work({ title }: { title: string | null }) {
  useEffect(() => {
    void api.get("/api/v1/demo/items");
  }, []);
  return (
    <div className="demo-work">
      <h1>Demo</h1>
      {title === null ? <p className="demo-skeleton">Loading the title</p> : <p className="demo-title">{title}</p>}
    </div>
  );
}

const session: { signOut?: () => Promise<void> } = {};
function Exit() {
  const { signOut } = useSession();
  useEffect(() => {
    session.signOut = signOut;
  }, [signOut]);
  return null;
}

const page = (me: Me = ME) => (
  <SessionProvider me={me} onSignOut={() => Promise.resolve()}>
    <Demo />
    <Exit />
  </SessionProvider>
);

async function leave() {
  await unmount();
  document.body.innerHTML = "";
}

const READY = { status: 200, body: { ready: true, title: "Quarterly plan" } };
const text = () => document.body.textContent ?? "";

/** A session whose signed-in person changes in place, as App's boot does when the session is refreshed. */
const refresh: { to?: (me: Me) => void } = {};
function Refreshing() {
  const [me, setMe] = useState(ME);
  useEffect(() => {
    refresh.to = setMe;
  }, []);
  return (
    <SessionProvider me={me} onSignOut={() => Promise.resolve()}>
      <Demo />
    </SessionProvider>
  );
}
const state = () => document.querySelector(".ui-state h2")?.textContent ?? null;

beforeEach(() => forgetGates());
afterEach(async () => {
  await leave();
  useTransport(webTransport);
});

describe("a module's gate", () => {
  it("waits for the gate on a first visit, then shows the work", async () => {
    const fake = server();
    await render(page());
    expect(document.querySelector(".demo-loading")).not.toBeNull();
    expect(fake.asked).not.toContain("/api/v1/demo/items");
    await fake.answer(READY);
    expect(document.querySelector(".demo-work")).not.toBeNull();
  });

  it("paints the work's shell at once on a second visit, with no data, and asks the gate again behind it", async () => {
    const fake = server();
    await render(page());
    await fake.answer(READY);
    expect(text()).toContain("Quarterly plan");
    await leave();
    fake.asked.length = 0;
    await render(page());
    expect(document.querySelector(".demo-work")).not.toBeNull();
    expect(document.querySelector(".demo-skeleton")).not.toBeNull();
    expect(text()).not.toContain("Quarterly plan");
    // The work's own request and the gate went out together.
    expect(fake.asked.toSorted()).toEqual(["/api/modules", "/api/v1/demo/items", "/api/v1/demo/status"]);
    await fake.answer({ status: 200, body: { ready: true, title: "Second plan" } });
    expect(text()).toContain("Second plan");
  });

  it("switches to the starting, not-installed and no-access pages when the gate now says so", async () => {
    const cases: [Reply, string][] = [
      [{ status: 200, body: { ready: false, title: "Quarterly plan" } }, "Demo is starting…"],
      [{ status: 404, body: { error: { code: "demo_not_installed", message: "no" } } }, "Demo is not installed yet"],
      [{ status: 403, body: { error: { code: "forbidden", message: "no" } } }, "You have no access to Demo yet"],
    ];
    for (const [reply, title] of cases) {
      const fake = server();
      await render(page());
      await fake.answer(READY);
      await leave();
      await render(page());
      expect(document.querySelector(".demo-work")).not.toBeNull();
      expect(text()).not.toContain("Quarterly plan");
      await fake.answer(reply);
      expect(state()).toBe(title);
      expect(text()).not.toContain("Quarterly plan");
      await leave();
      // Not content: the next visit waits for the gate again.
      await render(page());
      expect(document.querySelector(".demo-loading")).not.toBeNull();
      await fake.answer(READY);
      await leave();
      forgetGates();
    }
  });

  it("forgets an answer that was a refusal, so the next visit waits again", async () => {
    const fake = server();
    await render(page());
    await fake.answer(READY);
    await leave();
    await render(page());
    await fake.answer({ status: 403, body: { error: { code: "forbidden", message: "no" } } });
    await leave();
    await render(page());
    expect(document.querySelector(".demo-loading")).not.toBeNull();
    await fake.answer(READY);
  });

  it("keeps the marker, and no data, when the request did not reach the server", async () => {
    const fake = server();
    await render(page());
    await fake.answer(READY);
    await leave();
    await render(page());
    await fake.answer("network");
    expect(document.querySelector(".demo-work")).not.toBeNull();
    expect(text()).not.toContain("Quarterly plan");
    expect(keptGates()).toHaveLength(1);
  });

  it("keeps nothing for another person", async () => {
    const fake = server();
    await render(page());
    await fake.answer(READY);
    await leave();
    await render(page({ ...ME, id: "p2" }));
    expect(document.querySelector(".demo-loading")).not.toBeNull();
    await fake.answer(READY);
  });

  it("forgets every answer on sign-out", async () => {
    const fake = server();
    await render(page());
    await fake.answer(READY);
    await act(async () => {
      await session.signOut?.();
    });
    await leave();
    await render(page());
    expect(document.querySelector(".demo-loading")).not.toBeNull();
    await fake.answer(READY);
  });

  it("keeps only the content marker, keyed by person, server and module", async () => {
    const fake = server("https://one.example");
    await render(page());
    await fake.answer(READY);
    expect(keptGates()).toEqual([["p1\nhttps://one.example/\ndemo\nstatus", "content"]]);
    expect(JSON.stringify(keptGates())).not.toContain("Quarterly plan");
  });

  it("forgets every answer when the session refresh signs in another person", async () => {
    const fake = server();
    await render(<Refreshing />);
    await fake.answer(READY);
    expect(keptGates()).toHaveLength(1);
    await act(async () => refresh.to?.({ ...ME, id: "p2" }));
    expect(document.querySelector(".demo-loading")).not.toBeNull();
    expect(text()).not.toContain("Quarterly plan");
    expect(keptGates()).toEqual([]);
    await fake.answer({ status: 200, body: { ready: true, title: "Their plan" } });
    expect(keptGates().map(([key]) => key.split("\n")[0])).toEqual(["p2"]);
    // Back to the first person: their marker went with the switch.
    await act(async () => refresh.to?.(ME));
    expect(document.querySelector(".demo-loading")).not.toBeNull();
    expect(keptGates()).toEqual([]);
    await fake.answer(READY);
  });

  it("forgets every answer when the app talks to another server", async () => {
    const fake = server("https://one.example");
    await render(page());
    await fake.answer(READY);
    await leave();
    const other = server("https://two.example");
    await render(page());
    expect(document.querySelector(".demo-loading")).not.toBeNull();
    expect(keptGates()).toEqual([]);
    await other.answer(READY);
    await leave();
    // Back on the first server, nothing of it was kept either.
    const back = server("https://one.example");
    await render(page());
    expect(document.querySelector(".demo-loading")).not.toBeNull();
    await back.answer(READY);
    expect(fake.asked.length).toBeGreaterThan(0);
  });
});
