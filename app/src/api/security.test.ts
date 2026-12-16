import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "./client";
import { registerPasskey } from "./security";
import { type Transport, webTransport } from "./transport";

function capture(): { transport: Transport; bodies: unknown[] } {
  const bodies: unknown[] = [];
  const transport: Transport = {
    request: async (_method, _path, _headers, body) => {
      bodies.push(body ? JSON.parse(new TextDecoder().decode(body)) : undefined);
      return { status: 200, contentType: "application/json", body: new TextEncoder().encode('{"url":"https://kc.test/x"}') };
    },
    stream: () => () => undefined,
    url: (path) => `https://server.test${path}`,
  };
  return { transport, bodies };
}

afterEach(() => useTransport(webTransport));

describe("registerPasskey", () => {
  it("sends the return path when there is one, and an empty body otherwise", async () => {
    const { transport, bodies } = capture();
    useTransport(transport);
    expect(await registerPasskey("/settings/security")).toEqual({ url: "https://kc.test/x" });
    await registerPasskey(null);
    expect(bodies).toEqual([{ return: "/settings/security" }, {}]);
  });
});
