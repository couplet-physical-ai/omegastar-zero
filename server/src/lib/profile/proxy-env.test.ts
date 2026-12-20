// Outbound proxies come from the environment only, SOCKS proxies are refused before any byte reaches them,
// and SSL_CERT_FILE names the trusted roots. The server certificate is core's test leaf for localhost.

import { describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import tls from "node:tls";

import { HttpClient, ProxyTunnelError } from "../../core/http.ts";
import { fingerprintOf, pinnedClient } from "./tls.ts";

const TESTDATA = join(import.meta.dir, "..", "..", "core", "testdata", "tls");
const GOOD = readFileSync(join(TESTDATA, "good.pem"), "utf8");
const GOOD_PIN = fingerprintOf(new X509Certificate(GOOD).raw);

const PROXY_ENV = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];

/** Runs `build` while the environment holds `env` and no other proxy variable; clients read them when built. */
function withEnv<T>(env: Record<string, string>, build: () => T): T {
  const saved = PROXY_ENV.map((name): [string, string | undefined] => [name, process.env[name]]);
  for (const name of PROXY_ENV) delete process.env[name];
  Object.assign(process.env, env);
  try {
    return build();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function listening(server: net.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
}

/** A TLS server that answers "ok" to anything. */
async function tlsServer() {
  const server = tls.createServer({ cert: GOOD, key: GOOD }, (socket) => {
    socket.on("error", () => undefined);
    socket.on("data", () => socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"));
  });
  server.on("tlsClientError", () => undefined);
  const port = await listening(server);
  return { port, close: () => server.close() };
}

/** A listener that counts connections and the bytes they send; it tunnels CONNECT to 127.0.0.1. */
async function counter() {
  let connections = 0;
  let bytes = 0;
  const heads: string[] = [];
  const server = net.createServer((socket) => {
    connections += 1;
    socket.on("error", () => undefined);
    socket.on("data", (data: Buffer) => (bytes += data.length));
    socket.once("data", (data: Buffer) => {
      const head = data.toString("latin1");
      heads.push(head.split("\r\n")[0] ?? "");
      if (!head.startsWith("CONNECT ")) {
        socket.destroy();
        return;
      }
      const port = Number(head.split(" ")[1]?.split(":").at(-1));
      const upstream = net.connect(port, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on("error", () => socket.destroy());
    });
  });
  const port = await listening(server);
  return { port, heads, connections: () => connections, bytes: () => bytes, close: () => server.close() };
}

async function failure(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("proxy environment", () => {
  test("a host named in NO_PROXY is reached directly, past HTTPS_PROXY", async () => {
    const target = await tlsServer();
    const proxy = await counter();
    const at = `http://127.0.0.1:${proxy.port}`;
    const bypass = withEnv({ HTTPS_PROXY: at, NO_PROXY: "localhost" }, () => pinnedClient(GOOD_PIN));
    const proxied = withEnv({ HTTPS_PROXY: at }, () => pinnedClient(GOOD_PIN));
    try {
      expect(await (await bypass.fetch(`https://localhost:${target.port}/direct`)).text()).toBe("ok");
      expect(proxy.connections()).toBe(0);
      // The same client setup without NO_PROXY goes through the proxy.
      expect(await (await proxied.fetch(`https://localhost:${target.port}/proxied`)).text()).toBe("ok");
      expect(proxy.heads).toEqual([`CONNECT localhost:${target.port} HTTP/1.1`]);
    } finally {
      proxy.close();
      target.close();
    }
  });

  test("a SOCKS proxy is refused and gets no connection", async () => {
    const socks = await counter();
    const target = await tlsServer();
    const cases: [Record<string, string>, string][] = [
      [{ HTTPS_PROXY: `socks5://127.0.0.1:${socks.port}` }, `https://localhost:${target.port}/`],
      [{ HTTPS_PROXY: `socks5h://127.0.0.1:${socks.port}` }, `https://localhost:${target.port}/`],
      [{ HTTPS_PROXY: `socks4://127.0.0.1:${socks.port}` }, `https://localhost:${target.port}/`],
      [{ HTTP_PROXY: `socks5://127.0.0.1:${socks.port}` }, `http://127.0.0.1:${target.port}/`],
    ];
    try {
      for (const [env, url] of cases) {
        const cli = withEnv(env, () => pinnedClient(GOOD_PIN));
        const server = withEnv(env, () => new HttpClient({}));
        try {
          for (const run of [() => cli.fetch(url), () => server.fetch(url)]) {
            const error = await failure(run);
            expect(error).toBeInstanceOf(ProxyTunnelError);
          }
        } finally {
          server.close();
        }
      }
      expect([socks.connections(), socks.bytes()]).toEqual([0, 0]);
    } finally {
      socks.close();
      target.close();
    }
  });
});

describe("trusted roots", () => {
  test("SSL_CERT_FILE names a root the client then trusts", async () => {
    const target = await tlsServer();
    const script = `const { pinnedClient } = await import(${JSON.stringify(join(import.meta.dir, "tls.ts"))});
      const answer = await pinnedClient(null).fetch(process.argv[1]).then((r) => r.text(), (e) => e.code);
      console.log(answer);
      process.exit(0);`;
    const env: Record<string, string | undefined> = { ...process.env, NODE_EXTRA_CA_CERTS: "" };
    for (const name of [...PROXY_ENV, "SSL_CERT_FILE", "SSL_CERT_DIR"]) delete env[name];
    try {
      const outcomes: string[] = [];
      for (const extra of [{}, { SSL_CERT_FILE: join(TESTDATA, "root.pem") }]) {
        const child = Bun.spawn([process.execPath, "-e", script, `https://localhost:${target.port}/`], {
          env: { ...env, ...extra },
          stdout: "pipe",
          timeout: 30_000,
        });
        outcomes.push((await new Response(child.stdout).text()).trim());
      }
      expect(outcomes).toEqual(["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ok"]);
    } finally {
      target.close();
    }
  });
});
