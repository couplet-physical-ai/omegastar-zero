import { afterAll, describe as group, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { force } from "./local.ts";
import { ApiError } from "./errors.ts";
import { type DomainStep, describe, domainStepBody, follow, milestone, percent, run, settled } from "./setup_cmd.ts";

/** A server in setup mode whose zulip step failed: `POST /api/setup/retry` puts it back in line once. */
const calls: { method: string; path: string; body: unknown }[] = [];
let zulip = "failed";
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const { pathname } = new URL(req.url);
    const body: unknown = req.method === "POST" ? await req.json() : undefined;
    calls.push({ method: req.method, path: pathname, body });
    const asked = (body as { step?: string } | undefined)?.step;
    if (pathname !== "/api/setup/retry" || asked !== "zulip" || zulip !== "failed") {
      const error = { code: "step_not_failed", message: "the step has not failed", hint: "" };
      return Response.json({ error }, { status: 409 });
    }
    zulip = "pending";
    return Response.json({ phase: "services", steps: [{ id: "zulip", status: zulip }], needs: null, done: false });
  },
});
afterAll(() => server.stop(true));

/** Runs `body` against the stand-in server with no saved profile, collecting standard output. */
async function againstServer(body: () => Promise<void>): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), "omz-setup-cmd-"));
  const saved = { url: process.env.OMZ_URL, config: process.env.XDG_CONFIG_HOME, local: process.env.OMZ_LOCAL };
  const write = process.stdout.write.bind(process.stdout);
  let out = "";
  process.env.OMZ_URL = `http://127.0.0.1:${server.port}`;
  process.env.XDG_CONFIG_HOME = home;
  delete process.env.OMZ_LOCAL;
  // Never this machine's own server: no `--local` left over from another test file in this process.
  force(false);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    await body();
  } finally {
    process.stdout.write = write;
    for (const [name, value] of [["OMZ_URL", saved.url], ["XDG_CONFIG_HOME", saved.config], ["OMZ_LOCAL", saved.local]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
  return out;
}

/// A setup state with one step, `images`, as the server answers it.
function at(status: string, progress: number, detail: string, needs: string | null = null): unknown {
  return { needs, done: false, steps: [{ id: "images", label: "Images", status, progress, detail }] };
}

function step(domain: string | undefined, noMeetings: boolean): DomainStep {
  return domain === undefined ? { skip: true, noMeetings } : { domain, skip: false, noMeetings };
}

group("setup_cmd", () => {
  test("the domain step keeps meetings on unless told", () => {
    expect(domainStepBody(step("work.example.com", false))).toEqual({ domain: "work.example.com" });
    expect(domainStepBody(step("work.example.com", true))).toEqual({
      domain: "work.example.com",
      meetings: false,
    });
    const skipped = domainStepBody(step(undefined, false));
    expect(skipped).toEqual({ domain: null });
    expect(skipped.domain).toBeNull();
    expect(Object.keys(skipped)).toEqual(["domain"]);
  });

  test("progress and description", () => {
    const state = {
      phase: "services",
      steps: [
        { id: "images", label: "Download images", status: "done", progress: 100, detail: "" },
        { id: "db", label: "Database", status: "running", progress: 50, detail: "migrating" },
        { id: "kc", label: "Keycloak", status: "pending", progress: 0, detail: "" },
      ],
      needs: "database",
      done: false,
    };
    expect(percent(state)).toBe(50);
    expect(describe(state)).toBe(
      "Setup 50%, waiting for: database (omzero setup database …)\n" +
        " ✓ Download images              100%\n" +
        " … Database                      50%  migrating\n" +
        " · Keycloak                       0%",
    );
    expect(percent({ steps: [] })).toBe(0);
    expect(percent({ steps: [{ progress: 400 }, { progress: 0 }] })).toBe(50);
    expect(describe({ steps: [], done: true })).toBe("Setup 0%, done");
    expect(describe({ steps: [{ label: "Pull", status: "failed", progress: 5, detail: "no space" }] })).toBe(
      "Setup 5%\n ✗ Pull                           5%  no space",
    );
  });

  test("--wait prints again on a new status, need or ten percent, not on a detail that ticks", () => {
    const first = milestone(at("running", 33, "pulling keycloak 1s"));
    expect(milestone(at("running", 34, "pulling keycloak 2s"))).toBe(first);
    expect(
      [at("running", 40, "x"), at("done", 33, "x"), at("running", 33, "x", "database")].map((one) => milestone(one) === first),
    ).toEqual([false, false, false]);
  });

  test("--wait, stepped by hand: prints the first state, each new status or ten percent once, and ends when done", async () => {
    // One answer per poll; the clock never moves and each sleep returns at once, so nothing races real time.
    const answers: unknown[] = [
      at("running", 1, "pulling keycloak 1s"),
      at("running", 2, "pulling keycloak 2s"), // a 1% tick and a new detail: nothing
      at("running", 9, "pulling keycloak 9s"), // still under 10%: nothing
      at("running", 10, "pulling keycloak 10s"), // a ten percent step: printed
      at("running", 10, "pulling keycloak 11s"), // the same again: nothing
      at("done", 100, ""), // a new status: printed
      { needs: null, done: true, steps: [{ id: "images", label: "Images", status: "done", progress: 100, detail: "" }] },
      at("running", 1, "never asked"),
    ];
    let polls = 0;
    const sleeps: number[] = [];
    const pace = { now: () => 0, sleep: async (ms: number) => void sleeps.push(ms) };
    const write = process.stdout.write.bind(process.stdout);
    let out = "";
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      await follow(async () => answers[polls++], "UntilSettled", 1800, "Human", pace);
    } finally {
      process.stdout.write = write;
    }
    // Settled at the seventh answer, as v0.2.5 did on `done` (returns, exit 0); the eighth is never fetched.
    expect(polls).toBe(7);
    expect(sleeps).toEqual([2000, 2000, 2000, 2000, 2000, 2000]);
    expect(out).toBe(
      [
        describe(answers[0]),
        describe(answers[3]),
        describe(answers[5]),
        describe(answers[6]),
      ].join("\n") + "\n",
    );
  });

  test("settles on input, done or failure", () => {
    const cases: [unknown, boolean][] = [
      [{ needs: null, done: false, steps: [{ status: "running" }] }, false],
      [{ needs: "admin", done: false, steps: [] }, true],
      [{ needs: null, done: true, steps: [] }, true],
      [{ needs: null, done: false, steps: [{ status: "failed" }] }, true],
    ];
    for (const [state, expected] of cases) {
      expect(settled(state)).toBe(expected);
    }
  });

  test("retry posts the step to the setup API and answers like the other steps", async () => {
    calls.length = 0;
    zulip = "failed";
    expect(await againstServer(() => run({ kind: "Retry", step: "zulip" }, "Human"))).toBe("ok\n");
    expect(calls).toEqual([{ method: "POST", path: "/api/setup/retry", body: { step: "zulip" } }]);

    // A step that has not failed: the server's refusal reaches the caller, nothing printed.
    let refused: unknown;
    const out = await againstServer(async () => {
      try {
        await run({ kind: "Retry", step: "zulip" }, "Json");
      } catch (error) {
        refused = error;
      }
    });
    expect(out).toBe("");
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).status).toBe(409);
    expect((refused as ApiError).code).toBe("step_not_failed");
    expect(calls).toHaveLength(2);
  });

  test("retry --json prints the setup progress the server answers", async () => {
    zulip = "failed";
    const out = await againstServer(() => run({ kind: "Retry", step: "zulip" }, "Json"));
    expect(JSON.parse(out)).toMatchObject({ steps: [{ id: "zulip", status: "pending" }], done: false });
  });
});
