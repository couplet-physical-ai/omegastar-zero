import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
  isTauri: () => true,
  Channel: Object,
}));

const { tauriTransport } = await import("./tauri");
const { toBase64 } = await import("./transport");

const answer = (status: number, text: string, contentType = "image/png") => ({
  status,
  content_type: contentType,
  body: toBase64(new TextEncoder().encode(text)),
});

const requestedPaths = () =>
  invoke.mock.calls.map((call) => (call[1] as { request: { path: string } }).request.path);

beforeEach(() => {
  invoke.mockReset();
});

describe("tauriTransport.blobUrl", () => {
  it("fetches a file through the pinned client into an object URL with its bytes and type", async () => {
    invoke.mockResolvedValue(answer(200, "png-bytes"));
    const transport = tauriTransport(() => "https://server.test");
    const url = await transport.blobUrl?.("/api/v1/people/1/photo");
    expect(url).toMatch(/^blob:/);
    expect(invoke).toHaveBeenCalledWith("omz_request", {
      request: { method: "GET", path: "/api/v1/people/1/photo", headers: {}, body: null },
    });
    const blob = await (await fetch(url ?? "")).blob();
    expect(blob.type).toBe("image/png");
    expect(await blob.text()).toBe("png-bytes");
  });

  it("caches by path and shares one request between concurrent callers", async () => {
    invoke.mockImplementation(async (_cmd: string, args: { request: { path: string } }) => answer(200, args.request.path));
    const transport = tauriTransport(() => "https://server.test");
    const [a1, a2] = await Promise.all([transport.blobUrl?.("/a.png"), transport.blobUrl?.("/a.png")]);
    const a3 = await transport.blobUrl?.("/a.png");
    const b = await transport.blobUrl?.("/b.png");
    expect(a1).toBe(a2);
    expect(a3).toBe(a1);
    expect(b).not.toBe(a1);
    expect(requestedPaths()).toEqual(["/a.png", "/b.png"]);
  });

  it("rejects on an error status and tries again next time", async () => {
    invoke.mockResolvedValueOnce(answer(404, "{}", "application/json")).mockResolvedValueOnce(answer(200, "ok"));
    const transport = tauriTransport(() => "https://server.test");
    await expect(transport.blobUrl?.("/gone.png")).rejects.toThrow("404");
    await expect(transport.blobUrl?.("/gone.png")).resolves.toMatch(/^blob:/);
    expect(requestedPaths()).toEqual(["/gone.png", "/gone.png"]);
  });
});
