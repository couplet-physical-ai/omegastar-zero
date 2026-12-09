/**
 * A stand-in for the daemon's setup API over HTTPS with a self-signed certificate, replaying dev/scenario.ts.
 *   bun dev/fake-daemon.ts [--port 7443] [--kind success|failure] [--speed 1] [--dir .fake] [--web app/dist]
 *                          [--drop-at SECONDS] [--hosts a,b] [--code-port 7443]
 * Writes <dir>/fake.env with the OMZ_TUI_* variables for omzero-tui. Needs `openssl` for the certificate.
 */
import { createHash, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { DEMO_TOKEN, pairingCode } from "./demo";
import { end, type Kind, stateAt } from "./scenario";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "7443" },
    kind: { type: "string", default: "success" },
    speed: { type: "string", default: "1" },
    dir: { type: "string", default: ".fake" },
    web: { type: "string" },
    "drop-at": { type: "string" },
    hosts: { type: "string", default: "203.0.113.7,10.0.0.5" },
    "code-port": { type: "string" },
  },
});

const dir = resolve(values.dir ?? ".fake");
mkdirSync(dir, { recursive: true });
const certFile = join(dir, "cert.pem");
const keyFile = join(dir, "key.pem");
if (!existsSync(certFile)) {
  const config = join(dir, "leaf.cnf");
  writeFileSync(config, "[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=omzero self signed\n[ext]\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n");
  const made = Bun.spawnSync(
    ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "30", "-config", config, "-extensions", "ext"],
    { stderr: "pipe" },
  );
  if (made.exitCode !== 0) throw new Error(`openssl failed: ${made.stderr.toString()}`);
}
const der = new X509Certificate(readFileSync(certFile)).raw;
const fingerprint = createHash("sha256").update(der).digest("hex");
const port = Number(values.port);
const kind = values.kind as Kind;
const speed = Number(values.speed);
const code = pairingCode((values.hosts ?? "").split(","), Number(values["code-port"] ?? port), DEMO_TOKEN, fingerprint);
const start = Date.now();
const dropAt = values["drop-at"] ? Number(values["drop-at"]) : null;
const finish = end(kind);

const elapsed = () => Math.min(finish + 0.5, ((Date.now() - start) / 1000) * speed);
const current = (withCode: boolean) => {
  const state = stateAt(elapsed(), kind, code);
  if (!withCode) delete state.pairing_code;
  return state;
};

const clients = new Set<{ send: (text: string) => void; close: () => void; withCode: boolean }>();
let last = "";
const encoder = new TextEncoder();
let dropped = false;

setInterval(() => {
  const t = elapsed();
  if (dropAt !== null && !dropped && t >= dropAt) {
    dropped = true;
    for (const client of clients) client.close();
    clients.clear();
    server.stop(true);
    setTimeout(() => {
      server = listen();
    }, 3000 / speed);
    return;
  }
  const text = JSON.stringify(current(true));
  if (text === last) return;
  last = text;
  for (const client of clients) client.send(JSON.stringify(current(client.withCode)));
}, 100);

const authorized = (request: Request) => request.headers.get("authorization") === `Setup ${DEMO_TOKEN}`;

function sse(request: Request): Response {
  const withCode = authorized(request);
  let client: { send: (text: string) => void; close: () => void; withCode: boolean } | null = null;
  let keepAlive: ReturnType<typeof setInterval> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enqueue = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          if (client) clients.delete(client);
        }
      };
      client = {
        withCode,
        send: (text) => enqueue(`data: ${text}\n\n`),
        close: () => {
          if (keepAlive) clearInterval(keepAlive);
          try {
            controller.close();
          } catch {
            // already closed
          }
        },
      };
      clients.add(client);
      client.send(JSON.stringify(current(withCode)));
      keepAlive = setInterval(() => enqueue(":\n\n"), 15_000);
    },
    cancel() {
      if (client) clients.delete(client);
      if (keepAlive) clearInterval(keepAlive);
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

async function web(path: string): Promise<Response> {
  const root = values.web ? resolve(values.web) : null;
  if (!root) return Response.json({ error: { code: "not_found", message: "no route" } }, { status: 404 });
  const file = Bun.file(join(root, path));
  if (!path.includes("..") && path !== "/" && (await file.exists())) return new Response(file);
  return new Response(Bun.file(join(root, "index.html")), { headers: { "content-type": "text/html" } });
}

function listen() {
  return Bun.serve({
    port,
    hostname: "0.0.0.0",
    idleTimeout: 0,
    tls: { cert: Bun.file(certFile), key: Bun.file(keyFile) },
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/healthz") return Response.json({ ok: true, version: "0.1.0", mode: "setup" });
      if (url.pathname === "/api/setup/state") return Response.json(current(authorized(request)));
      if (url.pathname === "/api/setup/events") return sse(request);
      if (url.pathname.startsWith("/api/")) return Response.json({ error: { code: "not_found", message: "no route" } }, { status: 404 });
      return web(url.pathname);
    },
  });
}

let server = listen();
const env = `OMZ_TUI_URL=https://127.0.0.1:${port}\nOMZ_TUI_FINGERPRINT=${fingerprint}\nOMZ_TUI_SETUP_TOKEN=${DEMO_TOKEN}\n`;
writeFileSync(join(dir, "fake.env"), env);
console.log(`fake daemon on https://127.0.0.1:${port} (${kind}, ${speed}x, ends at ${finish.toFixed(0)} s)\n${env}`);
