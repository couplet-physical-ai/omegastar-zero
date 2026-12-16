import { afterEach, describe, expect, it, vi } from "vitest";

import { type Claim, claimHandoff, type Handoff } from "../api/auth";
import { ApiError, useTransport } from "../api/client";
import { type RawResponse, type Transport, webTransport } from "../api/transport";
import { expiryOf, pollHandoff, transient } from "./handoff";

const handoff: Handoff = { id: "h1", url: "https://work.example.com/kc/x", poll_token: "pt", expires_at: "2026-12-16T12:10:00Z" };

/** A clock that only moves when the poller sleeps, so tests never wait for real time. */
function clock(start = 0) {
  let now = start;
  const slept: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => {
      slept.push(ms);
      now += ms;
    },
    slept,
  };
}

function answers(...steps: Array<Claim | Error>) {
  const calls = { count: 0 };
  const claim = async (): Promise<Claim> => {
    const step = steps[Math.min(calls.count, steps.length - 1)];
    calls.count += 1;
    if (step instanceof Error) throw step;
    return step as Claim;
  };
  return { claim, calls };
}

const pending: Claim = { status: "pending" };

describe("pollHandoff", () => {
  it("asks until the browser finished and returns the session", async () => {
    const time = clock();
    const { claim, calls } = answers(pending, pending, { status: "signed_in", answer: { session: "omz_s_1" } });
    const result = await pollHandoff({ claim, expiresAt: 60_000, intervalMs: 1500, now: time.now, sleep: time.sleep });
    expect(result).toEqual({ status: "signed_in", answer: { session: "omz_s_1" } });
    expect(calls.count).toBe(3);
    expect(time.slept).toEqual([1500, 1500]);
  });

  it("stops when the server says the handoff expired", async () => {
    const time = clock();
    const { claim } = answers(pending, { status: "expired" });
    expect(await pollHandoff({ claim, expiresAt: 60_000, now: time.now, sleep: time.sleep })).toEqual({ status: "expired" });
  });

  it("stops at the expiry time without asking again", async () => {
    const time = clock();
    const { claim, calls } = answers(pending);
    const result = await pollHandoff({ claim, expiresAt: 4000, intervalMs: 1500, now: time.now, sleep: time.sleep });
    expect(result).toEqual({ status: "expired" });
    expect(calls.count).toBe(3);
  });

  it("returns cancelled once the signal aborts, even mid-request", async () => {
    const controller = new AbortController();
    const time = clock();
    const claim = async (): Promise<Claim> => {
      controller.abort();
      return { status: "signed_in", answer: { session: "late" } };
    };
    expect(await pollHandoff({ claim, expiresAt: 60_000, signal: controller.signal, now: time.now, sleep: time.sleep })).toEqual({ status: "cancelled" });
  });

  it("does not start when already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const { claim, calls } = answers(pending);
    expect(await pollHandoff({ claim, expiresAt: 60_000, signal: controller.signal })).toEqual({ status: "cancelled" });
    expect(calls.count).toBe(0);
  });

  it("rides out a short run of network and server errors", async () => {
    const time = clock();
    const { claim } = answers(
      new ApiError(0, "network_error", "offline"),
      new ApiError(503, "service_starting", "starting"),
      { status: "signed_in", answer: { session: "omz_s_2" } },
    );
    const result = await pollHandoff({ claim, expiresAt: 60_000, now: time.now, sleep: time.sleep });
    expect(result.status).toBe("signed_in");
  });

  it("gives up after too many failures in a row", async () => {
    const time = clock();
    const { claim, calls } = answers(new ApiError(502, "bad_gateway", "down"));
    await expect(pollHandoff({ claim, expiresAt: 600_000, maxFailures: 3, now: time.now, sleep: time.sleep })).rejects.toThrow("down");
    expect(calls.count).toBe(3);
  });

  it("throws a refusal at once instead of retrying it", async () => {
    const time = clock();
    const { claim, calls } = answers(new ApiError(401, "unauthorized", "wrong poll token"));
    await expect(pollHandoff({ claim, expiresAt: 60_000, now: time.now, sleep: time.sleep })).rejects.toThrow("wrong poll token");
    expect(calls.count).toBe(1);
  });
});

describe("transient", () => {
  it.each([
    [new ApiError(0, "network_error", ""), true],
    [new ApiError(429, "rate_limited", ""), true],
    [new ApiError(500, "internal", ""), true],
    [new ApiError(400, "bad_request", ""), false],
    [new ApiError(403, "forbidden", ""), false],
    [new TypeError("fetch failed"), true],
  ])("%s → %s", (failure, expected) => {
    expect(transient(failure)).toBe(expected);
  });
});

describe("expiryOf", () => {
  it("reads the server's time and allows ten minutes when it is unreadable", () => {
    expect(expiryOf(handoff)).toBe(Date.parse("2026-12-16T12:10:00Z"));
    expect(expiryOf({ expires_at: "soon" }, 1000)).toBe(1000 + 600_000);
  });
});

function answering(status: number, body: unknown): { calls: Array<{ path: string; body: string }> } {
  const calls: Array<{ path: string; body: string }> = [];
  const transport: Transport = {
    request: async (_method, path, _headers, raw): Promise<RawResponse> => {
      calls.push({ path, body: new TextDecoder().decode(raw) });
      return { status, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify(body)) };
    },
    stream: () => () => undefined,
    url: (path) => `https://server.test${path}`,
  };
  useTransport(transport);
  return { calls };
}

describe("claimHandoff", () => {
  afterEach(() => useTransport(webTransport));

  it("posts the poll token and reads 202 as pending", async () => {
    const { calls } = answering(202, { status: "pending" });
    expect(await claimHandoff(handoff)).toEqual({ status: "pending" });
    expect(calls[0]).toEqual({ path: "/api/auth/handoff/h1/claim", body: JSON.stringify({ poll_token: "pt" }) });
  });

  it("reads 200 with a session as signed in", async () => {
    answering(200, { session: "omz_s_9", user: { id: "u" } });
    const claim = await claimHandoff(handoff);
    expect(claim.status).toBe("signed_in");
    expect(claim.status === "signed_in" && claim.answer.session).toBe("omz_s_9");
  });

  it("reads 410 as expired", async () => {
    answering(410, { error: { code: "handoff_expired", message: "expired" } });
    expect(await claimHandoff(handoff)).toEqual({ status: "expired" });
  });

  it("passes other failures on", async () => {
    answering(400, { error: { code: "bad_request", message: "nope" } });
    await expect(claimHandoff(handoff)).rejects.toThrow("nope");
  });

  it("is used by the poller end to end", async () => {
    answering(200, { session: "omz_s_3" });
    const sleep = vi.fn(async () => undefined);
    const result = await pollHandoff({ claim: () => claimHandoff(handoff), expiresAt: Number.MAX_SAFE_INTEGER, sleep });
    expect(result).toEqual({ status: "signed_in", answer: { session: "omz_s_3" } });
    expect(sleep).not.toHaveBeenCalled();
  });
});
