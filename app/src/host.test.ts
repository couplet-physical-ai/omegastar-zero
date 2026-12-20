// The desktop and iPhone app's server check: TLS library errors reach people as plain words.
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { desktop, probeFailure } from "./host";

const WRONG_PIN =
  "the request failed: error sending request for url (https://127.0.0.1:18301/healthz): client error (Connect): " +
  "invalid peer certificate: ApplicationVerificationFailure";
const UNTRUSTED = "the request failed: error sending request for url (https://203.0.113.7/healthz): invalid peer certificate: UnknownIssuer";
const REFUSED = "the request failed: error sending request for url (https://203.0.113.7:7443/healthz): client error (Connect): tcp connect error: Connection refused (os error 61)";

describe("probe errors", () => {
  beforeEach(() => {
    invoke.mockReset();
  });

  it("says the fingerprint does not match, without the TLS text", async () => {
    invoke.mockRejectedValue(WRONG_PIN);
    const failure = await desktop.probe("https://127.0.0.1:18301", "ab".repeat(32)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("This server's certificate does not match the fingerprint. Check the fingerprint with your admin.");
    expect((failure as Error).message).not.toMatch(/peer|ApplicationVerificationFailure/);
    expect((failure as Error).cause).toBe(WRONG_PIN);
  });

  it("without a fingerprint, asks for one", () => {
    expect(probeFailure(UNTRUSTED, "").message).toBe(
      "This device does not trust this server's certificate. Ask your admin for its certificate fingerprint.",
    );
  });

  it("says the server did not answer when nothing listens", () => {
    expect(probeFailure(REFUSED, "ab".repeat(32)).message).toBe("The server did not answer. Check the address and that the server is running.");
  });

  it("keeps other answers as they are", async () => {
    invoke.mockRejectedValue("https://203.0.113.7/healthz answered 502");
    await expect(desktop.probe("https://203.0.113.7", "")).rejects.toThrow("https://203.0.113.7/healthz answered 502");
    invoke.mockResolvedValue({ ok: true, version: "0.3.0", mode: "ready" });
    await expect(desktop.probe("https://203.0.113.7", "")).resolves.toMatchObject({ mode: "ready" });
  });
});
