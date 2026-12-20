// Tests for the Sign request gate.

// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import "./test-support.ts";

import { describe, expect, spyOn, test } from "bun:test";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";

import { testState } from "../../core/testing.ts";

const { open, originFor, pointAt, refused, resolvedPath, signingToken, start } = await import("./gate.ts");

/** Sends `target` to the gate's listener as written and answers the raw HTTP response. */
async function rawGet(address: string, target: string): Promise<string> {
  const [host, port] = address.split(":") as [string, string];
  return new Promise<string>((resolve, reject) => {
    const socket = connect(Number(port), host);
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk.toString("utf8");
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(text));
    socket.write(`GET ${target} HTTP/1.1\r\nHost: sign.example.com\r\nConnection: close\r\n\r\n`);
  });
}

describe("gate", () => {
  test("signing pages name their recipient token", () => {
    expect(signingToken("/sign/abc")).toBe("abc");
    expect(signingToken("/sign/abc/complete")).toBe("abc");
    expect(signingToken("/sign/")).toBeNull();
    expect(signingToken("/d/abc")).toBeNull();
  });

  test("same origin pages under another name pass as the canonical origin", () => {
    const canonical = "https://sign.example.com";
    expect(originFor("https://192.0.2.4:7446", "192.0.2.4:7446", canonical)).toBe(canonical);
    expect(originFor("https://sign.example.com", "sign.example.com", canonical)).toBe(canonical);
    // A cross-site origin stays, so the engine refuses it.
    expect(originFor("https://evil.example.net", "sign.example.com", canonical)).toBe("https://evil.example.net");
    expect(originFor(null, "sign.example.com", canonical)).toBeNull();
  });

  test("recipients reach signing pages and nothing else", () => {
    for (const path of [
      "/sign/n7nUoxt-rmllWvnqYD6QB",
      "/sign/n7nUoxt-rmllWvnqYD6QB/complete",
      "/d/dl1",
      "/api/trpc/field.signFieldWithToken",
      "/assets/app.css",
      "/api/health",
      "/api/files/presigned-get-url",
    ]) {
      expect(open(path), path).toBe(true);
    }
    for (const path of [
      "/",
      "/signin",
      "/signup",
      "/forgot-password",
      "/admin/users",
      "/t/personal_x/documents",
      "/settings/profile",
      "/api/v2/document",
      "/api/v1/documents",
      "/api/auth/email-password/signup",
      "/api/auth/email-password/authorize",
      "/embed/sign/x",
    ]) {
      expect(open(path), path).toBe(false);
    }
  });
});

describe("gate paths", () => {
  // v0.2.5 checked the path text without resolving `.` or `..`. reqwest resolved those segments before sending.
  // Thus `/sign/../admin` passed the check.
  test("the check reads the path as it is written", () => {
    expect(open("/sign/../admin")).toBe(true);
    expect(open("/sign/./x")).toBe(true);
    expect(signingToken("/sign/../admin")).toBe("..");
    expect(open("/admin")).toBe(false);
  });

  // Bun's listener hands the gate the target with dot segments resolved, so `/sign/../admin` arrives as `/admin`.
  test("the listener hands over resolved paths", async () => {
    const address = await start(testState([]));
    const [host, port] = address.split(":") as [string, string];
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), host);
      let text = "";
      socket.on("data", (chunk) => {
        text += chunk.toString("utf8");
      });
      socket.on("error", reject);
      socket.on("close", () => resolve(text));
      socket.write("GET /sign/../admin/users HTTP/1.1\r\nHost: sign.example.com\r\nConnection: close\r\n\r\n");
    });
    expect(answer.startsWith("HTTP/1.1 404")).toBe(true);
    expect(answer.endsWith("Nothing here. Open the signing link you were sent.\n")).toBe(true);
  });

  // Stricter than v0.2.5: the gate also checks the path the engine sees once `.` and `..` are resolved.
  test("paths that resolve to a closed page are refused", () => {
    expect(resolvedPath("/sign/../admin")).toBe("/admin");
    expect(resolvedPath("/sign/%2e%2E/settings")).toBe("/settings");
    expect(resolvedPath("/sign\\..\\signin")).toBe("/signin");
    expect(resolvedPath("/sign/abc/./complete")).toBe("/sign/abc/complete");
    for (const path of [
      "/sign/../admin",
      "/sign/../admin/users",
      "/sign/./../settings/profile",
      "/sign/a/../../api/v2/document",
      "/sign/%2e%2e/signin",
      "/sign/.%2E/api/v1/documents",
      "/sign\\..\\dashboard",
      "/d/..",
      "/sign/..",
      "/admin/../sign/abc",
      "/",
      "/admin",
    ]) {
      expect(refused(path), path).toBe(true);
    }
    for (const path of [
      "/sign/abc",
      "/sign/abc/./complete",
      "/sign/abc/x/../complete",
      "/d/dl1",
      "/api/trpc/field.signFieldWithToken",
      "/sign/..%2fadmin",
    ]) {
      expect(refused(path), path).toBe(false);
    }
  });

  test("the listener answers every closed page the same way", async () => {
    const address = await start(testState([]));
    const closedText = "Nothing here. Open the signing link you were sent.\n";
    for (const target of [
      "/sign/../admin",
      "/sign/%2e%2e/settings",
      "/sign/.%2E/signin?next=/",
      "/sign\\..\\dashboard",
      "/admin",
    ]) {
      const answer = await rawGet(address, target);
      expect(answer.startsWith("HTTP/1.1 404"), target).toBe(true);
      expect(answer.endsWith(closedText), target).toBe(true);
    }
  });
});

describe("gate disconnect", () => {
  // hyper dropped the handler future when the recipient disconnected.
  // That cancelled the engine call and the read of its answer.
  test("a recipient who goes away cancels the request to the engine", async () => {
    const seen = { aborted: 0 };
    const { promise: first, resolve: arrived } = Promise.withResolvers<void>();
    const engine = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch(request) {
        arrived();
        return new Promise<Response>((resolve) => {
          request.signal.addEventListener("abort", () => {
            seen.aborted += 1;
            resolve(new Response("gone"));
          });
        });
      },
    });
    try {
      const address = await start(testState([]));
      pointAt(`127.0.0.1:${engine.port}`, "https://sign.example.com");
      const [host, port] = address.split(":") as [string, string];
      let log = "";
      const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
        log += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array);
        return true;
      });
      try {
        const socket = connect(Number(port), host);
        socket.on("error", () => {});
        socket.write("GET /sign/n7nUoxt-rmllWvnqYD6QB HTTP/1.1\r\nHost: sign.example.com\r\n\r\n");
        await first;
        socket.destroy();
        const deadline = Date.now() + 5000;
        while (seen.aborted === 0 && Date.now() < deadline) await Bun.sleep(10);
        // The gate's catch runs on the same abort; a few turns later it has run.
        await Bun.sleep(100);
      } finally {
        spy.mockRestore();
      }
      expect(seen.aborted).toBe(1);
      // hyper's dropped future logged nothing for a recipient who left.
      expect(log).not.toContain("the signing engine");
    } finally {
      engine.stop(true);
    }
  });

  test("a recipient who stays gets the engine's answer", async () => {
    const engine = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => new Response(`page ${new URL(request.url).pathname}`, { headers: { "x-engine": "1" } }),
    });
    try {
      const address = await start(testState([]));
      pointAt(`127.0.0.1:${engine.port}`, "https://sign.example.com");
      const answer = await rawGet(address, "/sign/n7nUoxt-rmllWvnqYD6QB");
      expect(answer.startsWith("HTTP/1.1 200")).toBe(true);
      expect(answer.toLowerCase()).toContain("x-engine: 1");
      expect(answer.endsWith("page /sign/n7nUoxt-rmllWvnqYD6QB")).toBe(true);
    } finally {
      engine.stop(true);
    }
  });
});

describe("gate client", () => {
  // The client disables redirects and gzip decoding, and forwards browser headers without adding its own headers.
  // Redirects return to the browser. Compressed responses pass through unchanged.
  // Tests do not assert header order, casing or the library's connection line.
  test("the engine gets the browser's headers and its redirect passes back undecoded", async () => {
    const packed = Bun.gzipSync(new TextEncoder().encode("page"));
    const heads: string[] = [];
    const sockets = new Set<Socket>();
    const engine = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      let buffer = "";
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("latin1");
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        heads.push(buffer.slice(0, end));
        buffer = "";
        socket.write(
          "HTTP/1.1 302 Found\r\nlocation: /sign/elsewhere\r\ncontent-encoding: gzip\r\n" +
            `content-length: ${packed.length}\r\n\r\n`,
        );
        socket.write(packed);
      });
    });
    await new Promise<void>((resolve) => engine.listen(0, "127.0.0.1", resolve));
    const port = (engine.address() as AddressInfo).port;
    try {
      const address = await start(testState([]));
      pointAt(`127.0.0.1:${port}`, "https://sign.example.com");
      const [host, gatePort] = address.split(":") as [string, string];
      const answer = await new Promise<Buffer>((resolve, reject) => {
        const socket = connect(Number(gatePort), host);
        const chunks: Buffer[] = [];
        socket.on("data", (chunk: Buffer) => chunks.push(chunk));
        socket.on("error", reject);
        socket.on("close", () => resolve(Buffer.concat(chunks)));
        socket.write(
          "GET /sign/n7nUoxt-rmllWvnqYD6QB HTTP/1.1\r\nHost: sign.example.com\r\nAccept-Encoding: gzip\r\n" +
            "Connection: close\r\n\r\n",
        );
      });
      const split = answer.indexOf("\r\n\r\n");
      const head = answer.subarray(0, split).toString("latin1").toLowerCase();
      expect(head.startsWith("http/1.1 302")).toBe(true);
      expect(head).toContain("location: /sign/elsewhere");
      expect(head).toContain("content-encoding: gzip");
      expect(Buffer.from(answer.subarray(split + 4)).equals(Buffer.from(packed))).toBe(true);
      expect(heads.length).toBe(1);
      const [line, ...lines] = (heads[0] ?? "").split("\r\n");
      const sent = lines.map((header) => {
        const colon = header.indexOf(":");
        return [header.slice(0, colon).trim().toLowerCase(), header.slice(colon + 1).trim()] as const;
      });
      const values = (name: string) => sent.filter(([key]) => key === name).map(([, value]) => value);
      expect(line).toBe("GET /sign/n7nUoxt-rmllWvnqYD6QB HTTP/1.1");
      expect(values("accept-encoding")).toEqual(["gzip"]);
      expect(values("x-forwarded-host")).toEqual(["sign.example.com"]);
      expect(values("host")).toEqual([`127.0.0.1:${port}`]);
      expect(values("user-agent")).toEqual([]);
    } finally {
      engine.close();
      for (const socket of sockets) socket.destroy();
    }
  });
});
