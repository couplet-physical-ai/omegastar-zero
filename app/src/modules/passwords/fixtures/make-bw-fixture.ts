// Regenerates bw-cli.json: items encrypted by the official Bitwarden CLI (`bw`), read back raw from Vaultwarden.
// Not part of the test suite; needs `bw` on PATH and a Vaultwarden whose admin token you hold.
//
//   OMZ_VAULT_ADMIN_TOKEN=… bun src/modules/passwords/fixtures/make-bw-fixture.ts <vaultwarden base> <https base for bw>
//
// `bw` only talks HTTPS, so the second base is the same Vaultwarden behind TLS, such as the server's /vault proxy.

import { type Http, VaultApi } from "../bitwarden";
import type { Kdf } from "../crypto";
import { VaultSession, makeRegistration } from "../vault";

declare const process: { argv: string[]; env: Record<string, string | undefined> };
declare const Bun: {
  spawnSync(command: string[], options: { env: Record<string, string | undefined>; stdin?: Uint8Array }): {
    exitCode: number;
    stdout: Uint8Array;
    stderr: Uint8Array;
  };
  write(path: string, data: string): Promise<number>;
};

const [base = "", bwBase = ""] = process.argv.slice(2);
const adminToken = process.env.OMZ_VAULT_ADMIN_TOKEN ?? "";
if (!base || !bwBase || !adminToken) throw new Error("usage: OMZ_VAULT_ADMIN_TOKEN=… bun make-bw-fixture.ts <vaultwarden base> <https base for bw>");

const http: Http = async (method, path, headers, body) => {
  const response = await fetch(`${base}${path}`, { method, headers, body });
  return { status: response.status, text: await response.text() };
};

const login = await fetch(`${base}/admin`, {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ token: adminToken }).toString(),
});
const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
if (!cookie.startsWith("VW_ADMIN=")) throw new Error(`admin sign-in failed: ${login.status}`);
const admin = (method: string, path: string, body?: unknown) =>
  fetch(`${base}/admin${path}`, { method, headers: { Cookie: cookie, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });

async function clean(): Promise<void> {
  const users = (await admin("GET", "/users").then((r) => r.json())) as { id: string; email: string; organizations: { id: string }[] }[];
  for (const user of users.filter((u) => u.email.startsWith("fixture-"))) {
    for (const org of user.organizations) await admin("POST", `/organizations/${org.id}/delete`);
    await admin("POST", `/users/${user.id}/delete`);
  }
}
await clean();

const appdata = `/tmp/omz-bw-fixture-${Date.now()}`;
function bw(args: string[], stdin?: string): string {
  const result = Bun.spawnSync(["bw", ...args], {
    env: { ...process.env, BITWARDENCLI_APPDATA_DIR: appdata, BW_NOINTERACTION: "true", NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    stdin: stdin === undefined ? undefined : new TextEncoder().encode(stdin),
  });
  const out = new TextDecoder().decode(result.stdout).trim();
  if (result.exitCode !== 0) throw new Error(`bw ${args[0]} failed: ${new TextDecoder().decode(result.stderr)}`);
  return out;
}

const accounts: { email: string; password: string; kdf: Kdf }[] = [
  { email: "fixture-pbkdf2@example.com", password: "fixture master password 1", kdf: { type: "pbkdf2", iterations: 600_000 } },
  { email: "fixture-argon2@example.com", password: "fixture master password 2", kdf: { type: "argon2id", iterations: 3, memory: 64, parallelism: 4 } },
];

const login1 = { name: "Mail server", username: "postmaster", password: "S3cret!-from-bw", uri: "https://mail.example.com/login", notes: "Created by bw" };
const note = { name: "Wifi", notes: "SSID: guest\nKey: correct horse battery staple" };
const sharedLogin = { name: "Shared printer", username: "admin", password: "printer-pw-42", uri: "https://printer.example.com", notes: "" };

bw(["config", "server", bwBase]);
const fixtures = [];
for (const account of accounts) {
  await admin("POST", "/invite", { email: account.email });
  const direct = new VaultApi(http, "Authorization");
  await direct.register(await makeRegistration(account.email, "Fixture", account.password, account.kdf));
  const session = await VaultSession.unlock(direct, account.email, account.password, { deviceId: crypto.randomUUID(), deviceName: "fixture" });
  const orgId = account.kdf.type === "pbkdf2" ? await session.createSharedOrganization() : null;

  const bwSession = bw(["login", account.email, account.password, "--raw"]);
  const run = (args: string[], stdin?: string) => bw([...args, "--session", bwSession], stdin);
  run(["sync"]);
  const item = (body: object) => run(["create", "item", run(["encode"], JSON.stringify(body))]);
  item({ type: 1, name: login1.name, notes: login1.notes, login: { username: login1.username, password: login1.password, uris: [{ uri: login1.uri, match: null }] } });
  item({ type: 2, name: note.name, notes: note.notes, secureNote: { type: 0 } });
  if (orgId) {
    const created = JSON.parse(
      item({ type: 1, name: sharedLogin.name, login: { username: sharedLogin.username, password: sharedLogin.password, uris: [{ uri: sharedLogin.uri, match: null }] } }),
    ) as { id: string };
    run(["sync"]);
    const collections = JSON.parse(run(["list", "org-collections", "--organizationid", orgId])) as { id: string }[];
    run(["move", created.id, orgId, run(["encode"], JSON.stringify(collections.map((c) => c.id)))]);
  }
  bw(["logout"]);

  const sync = await direct.sync();
  fixtures.push({
    email: account.email,
    password: account.password,
    kdf: account.kdf,
    profile: {
      key: sync.profile.key,
      privateKey: sync.profile.privateKey,
      organizations: sync.profile.organizations.map((org) => ({ id: org.id, name: org.name, key: org.key, type: org.type, status: org.status })),
    },
    collections: sync.collections.map((c) => ({ id: c.id, organizationId: c.organizationId, name: c.name })),
    ciphers: sync.ciphers,
    expected: [login1, note, ...(orgId ? [sharedLogin] : [])],
  });
}

await clean();
await Bun.write(new URL("./bw-cli.json", import.meta.url).pathname, `${JSON.stringify({ _source: `bw ${bw(["--version"])}`, accounts: fixtures }, null, 1)}\n`);
console.log(`wrote bw-cli.json: ${fixtures.map((f) => `${f.email} ${f.ciphers.length} ciphers`).join(", ")}`);
