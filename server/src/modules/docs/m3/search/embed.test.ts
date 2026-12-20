import { describe, expect, test } from "bun:test";

import { DIMS, EmbedError, Embedder, Endpoint, fake, normalise, readResponse } from "./embed.ts";

// f32 dot product, as `a.iter().zip(b).map(|(x, y)| x * y).sum::<f32>()`.
function dot(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    sum = Math.fround(sum + Math.fround((a[i] ?? 0) * (b[i] ?? 0)));
  }
  return sum;
}

describe("embed", () => {
  test("fake vectors are unit length and shared words are nearer", () => {
    const a = fake("release train");
    expect(a.length).toBe(DIMS);
    expect(Math.abs(dot(a, a) - 1.0)).toBeLessThan(1e-4);
    const near = fake("release checklist");
    const far = fake("lunch menu");
    expect(dot(a, near)).toBeGreaterThan(dot(a, far) + 0.2);
  });

  test("normalising keeps direction and leaves zero alone", () => {
    expect(normalise([3.0, 4.0])).toEqual([Math.fround(0.6), Math.fround(0.8)]);
    expect(normalise([0.0, 0.0])).toEqual([0.0, 0.0]);
  });

  test("off embeds nothing and the key is optional", async () => {
    expect(await Embedder.embed(Embedder.Off, "x")).toBeNull();
    const endpoint = Endpoint.fromJson({ url: "http://127.0.0.1:9/v1/embeddings", model: "m" });
    expect(endpoint.api_key).toBeNull();
  });

  // Beyond the Rust tests: the body read as serde reads `Response`, the HTTP call and its cancellation.
  test("an embedding of integral floats reads as numbers", () => {
    expect(readResponse('{"data":[{"embedding":[1.0,0.0,-2.0,0.5]}],"model":"m"}')).toEqual([
      1, 0, -2, 0.5,
    ]);
    expect(readResponse('{"data":[]}')).toBeNull();
    expect(() => readResponse('{"data":[{"embedding":["1.0"]}]}')).toThrow(EmbedError);
    // `serde_json::from_slice` refuses a byte order mark and a repeated field.
    expect(() => readResponse('\uFEFF{"data":[]}')).toThrow(EmbedError);
    expect(() => readResponse('{"data":[],"data":[]}')).toThrow(EmbedError);
  });

  test("the endpoint is called with the model, the key and the dimensions", async () => {
    let seen: { auth: string | null; body: unknown; headers?: [string, string][] } | null = null;
    const { promise: hold, resolve: release } = Promise.withResolvers<void>();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const body = (await request.json()) as { input: string };
        seen = { auth: request.headers.get("authorization"), body, headers: [...request.headers.entries()] };
        if (body.input === "slow") await hold;
        const vector = Array.from({ length: DIMS }, () => "1.0").join(",");
        return new Response(`{"data":[{"embedding":[${vector}]}]}`, { headers: { "content-type": "application/json" } });
      },
    });
    try {
      const url = ` http://127.0.0.1:${server.port}/v1/embeddings `;
      const http = Embedder.Http({ url, model: " m ", api_key: "k" });
      const vector = (await Embedder.embed(http, "release"))!;
      expect(vector.length).toBe(DIMS);
      expect(vector.every((x) => x === Math.fround(1 / 32))).toBe(true);
      expect({ auth: seen!.auth, body: seen!.body }).toEqual({
        auth: "Bearer k",
        body: { model: "m", input: "release", dimensions: DIMS, encoding_format: "float" },
      });
      // reqwest's headers: no User-Agent, `accept: */*`, the JSON content type and the bearer key.
      const names = new Map(seen!.headers);
      expect(names.has("user-agent")).toBe(false);
      expect(names.get("accept")).toBe("*/*");
      expect(names.get("content-type")).toBe("application/json");
      const keyless = Embedder.Http({ url, model: "m", api_key: "" });
      await Embedder.embed(keyless, "x");
      expect(seen!.auth).toBeNull();

      // A request whose client went away stops the call: its reason, never an EmbedError.
      const gone = new AbortController();
      const call = Embedder.embed(http, "slow", gone.signal);
      await Bun.sleep(50);
      gone.abort(new Error("client gone"));
      await expect(call).rejects.toThrow("client gone");
    } finally {
      release();
      await server.stop(true);
    }
  });
});
