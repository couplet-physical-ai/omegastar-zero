// @vitest-environment happy-dom
// The PDF engine starts when a PDF opens, before its editor mounts: the frame calls the editor's `warm`.
// It fetches pdfium's wasm and imports the worker engine at once, then makes the engine the editor takes.
import { afterEach, describe, expect, it, vi } from "vitest";

const made = vi.hoisted(() => ({ engines: 0, imports: 0 }));

vi.mock("@embedpdf/engines/pdfium-worker-engine", () => {
  made.imports += 1;
  return {
    createPdfiumEngine: () => {
      made.engines += 1;
      return { closeAllDocuments: () => ({ wait: (done: () => void) => done() }), destroy: () => undefined };
    },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the PDF engine", () => {
  it("starts with the file's open, before the editor mounts: one wasm fetch, one worker engine, made once", async () => {
    const fetches: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetches.push(String(url));
        return new Response(new Uint8Array([0, 97, 115, 109]));
      }),
    );
    const { warmEngine } = await import("./index");
    expect(fetches).toHaveLength(0);
    const warm = warmEngine();
    // Both start at once, without waiting for each other or for an editor.
    expect(fetches).toHaveLength(1);
    expect(fetches[0]).toMatch(/pdfium.*\.wasm/);
    await warm;
    expect(made.engines).toBe(1);
    expect(made.imports).toBe(1);
    // A second open while the first engine waits for its editor reuses it.
    await warmEngine();
    expect(fetches).toHaveLength(1);
    expect(made.engines).toBe(1);
  });
});
