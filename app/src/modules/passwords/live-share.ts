// Live check against a real Vaultwarden, run by hand. It registers four people.
// It shares an item with a file through the Shared organization, and decrypts both as another person.
// Then a member made an admin of Shared lets a fourth person in.
// (POST /api/v1/passwords/shared-admin makes passwords admins admins of Shared.)
//
//   OMZ_VAULT_ADMIN_TOKEN=… bun src/modules/passwords/live-share.ts <vaultwarden base> [client base]
//
// <vaultwarden base> is Vaultwarden itself (e.g. http://127.0.0.1:8280/vault); invites and registration go there.
// [client base] is where everything else goes, e.g. the server's proxy https://host:7443/vault (default: the first).

import { type Http, VaultApi } from "./bitwarden";
import { SymmetricKey, decryptBuffer, encrypt, encryptBuffer, encryptText } from "./crypto";
import { SHARED_ORG, VaultSession, emptyItem } from "./vault";

declare const process: { argv: string[]; env: Record<string, string | undefined>; exitCode?: number };

const [vaultBase = "", clientBase = vaultBase] = process.argv.slice(2);
const adminToken = process.env.OMZ_VAULT_ADMIN_TOKEN ?? "";
if (!vaultBase || !adminToken) throw new Error("usage: OMZ_VAULT_ADMIN_TOKEN=… bun live-share.ts <vaultwarden base> [client base]");

const viaProxy = clientBase !== vaultBase;
const log = (step: string, detail: unknown = "") => console.log(`${step.padEnd(44)} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);

function fetchHttp(base: string): Http {
  return async (method, path, headers, body) => {
    const response = await fetch(`${base}${path}`, { method, headers, body });
    return { status: response.status, text: await response.text() };
  };
}

async function admin(): Promise<(method: string, path: string, body?: unknown) => Promise<Response>> {
  const login = await fetch(`${vaultBase}/admin`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: adminToken }).toString(),
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  if (!cookie.startsWith("VW_ADMIN=")) throw new Error(`admin sign-in failed: ${login.status}`);
  return (method, path, body) =>
    fetch(`${vaultBase}/admin${path}`, {
      method,
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
}

const run = Date.now().toString(36);
const people = ["alice", "bob", "carol", "dave"].map((name) => ({ name, email: `${name}-${run}@example.com`, password: `${name} correct horse ${run}` }));
const [alice, bob, carol, dave] = people;
if (!alice || !bob || !carol || !dave) throw new Error("unreachable");

const adminCall = await admin();
log("admin sign-in", "ok");
for (const person of people) {
  const response = await adminCall("POST", "/invite", { email: person.email });
  log(`invite ${person.email}`, response.status);
}
const direct = new VaultApi(fetchHttp(vaultBase), "Authorization");
for (const person of people) {
  await VaultSession.register(direct, person.email, person.name, person.password);
  log(`register ${person.name} (client-side keys)`, "ok");
}

const clientApi = () => new VaultApi(fetchHttp(clientBase), viaProxy ? "X-Vault-Authorization" : "Authorization");
const device = { deviceId: crypto.randomUUID(), deviceName: "live-share" };
const a = await VaultSession.unlock(clientApi(), alice.email, alice.password, device);
log(`unlock alice${viaProxy ? " via proxy" : ""}`, "ok");
const orgId = await a.createSharedOrganization();
let data = await a.sync();
const shared = data.organizations.find((org) => org.id === orgId);
const collection = data.collections.find((c) => c.organizationId === orgId);
log("alice created the Shared org", { name: shared?.name, ownerType: shared?.type, collection: collection?.name });
if (shared?.name !== SHARED_ORG || !collection) throw new Error("Shared organization missing after sync");

const secret = { ...emptyItem("login"), name: `Router admin ${run}`, username: "root", password: `pw-${crypto.randomUUID()}`, uris: ["https://192.0.2.1"], notes: "rotate yearly" };
await a.save(secret);
await a.save({ ...emptyItem("note"), name: `Alice private ${run}`, notes: "only alice" });
data = await a.sync();
const personal = data.items.find((item) => item.name === secret.name);
if (!personal?.id) throw new Error("personal item missing after sync");
log("alice saved a personal login", { id: personal.id, organizationId: personal.organizationId });

const authHeader = viaProxy ? "X-Vault-Authorization" : "Authorization";
const vaultCall = (session: VaultSession, method: string, path: string, init: { body?: BodyInit; json?: unknown } = {}) =>
  fetch(`${clientBase}${path}`, {
    method,
    headers: { [authHeader]: `Bearer ${session.api.accessToken ?? ""}`, ...(init.json === undefined ? {} : { "Content-Type": "application/json" }) },
    body: init.json === undefined ? init.body : JSON.stringify(init.json),
  });
const fileText = `router backup ${run}`;
const fileKey = SymmetricKey.generate();
const sealedFile = await encryptBuffer(new TextEncoder().encode(fileText), fileKey);
const personalKey = a.keyFor(null);
const slot = (await (
  await vaultCall(a, "POST", `/api/ciphers/${personal.id}/attachment/v2`, {
    json: { key: await encrypt(fileKey.bytes(), personalKey), fileName: await encryptText("backup.txt", personalKey), fileSize: sealedFile.length, adminRequest: false },
  })
).json()) as { attachmentId: string };
const form = new FormData();
form.append("data", new Blob([new Uint8Array(sealedFile)]), "backup.txt");
const uploaded = await vaultCall(a, "POST", `/api/ciphers/${personal.id}/attachment/${slot.attachmentId}`, { body: form });
log("alice attached a file to it", uploaded.status);
const withFile = (await a.sync()).items.find((item) => item.id === personal.id);
if (!withFile?.attachments[0]?.key) throw new Error("the attachment did not come back with its key");
await a.share(withFile, orgId, [collection.id]);
log("alice moved it to Shared", "ok");

const confirmed = await a.admit(orgId, [bob.email], [collection.id]);
log("alice admitted bob (invite + confirm)", { confirmed });

const b = await VaultSession.unlock(clientApi(), bob.email, bob.password, device);
const bobs = await b.sync();
const got = bobs.items.find((item) => item.name === secret.name);
log("bob sees", bobs.items.map((item) => `${item.name} [${item.organizationId ? "Shared" : "personal"}]`));
const same = got && got.username === secret.username && got.password === secret.password && got.notes === secret.notes && got.uris[0] === secret.uris[0];
log("bob decrypted alice's shared login", same ? `ok (password ${got.password.slice(0, 7)}…)` : "MISMATCH");
const leaked = bobs.items.some((item) => item.name.startsWith("Alice private"));
log("bob cannot see alice's personal note", leaked ? "LEAKED" : "ok");

let fileOk = false;
const bobFile = got?.attachments[0];
if (got?.id && bobFile?.key) {
  const link = (await (await vaultCall(b, "GET", `/api/ciphers/${got.id}/attachment/${bobFile.id}`)).json()) as { url: string };
  const bytes = new Uint8Array(await (await fetch(link.url)).arrayBuffer());
  const opened = new TextDecoder().decode(await decryptBuffer(bytes, SymmetricKey.fromBytes(bobFile.key)));
  fileOk = opened === fileText && bobFile.fileName === "backup.txt";
}
log("bob opened the file moved to Shared", fileOk ? `ok (${bobFile?.fileName})` : "FAILED");

await a.admit(orgId, [carol.email], [collection.id]);
const c = await VaultSession.unlock(clientApi(), carol.email, carol.password, device);
await c.sync();
await c.api.invite(orgId, [dave.email], [collection.id]).catch(() => undefined);
const blocked = await c.admit(orgId, [dave.email], [collection.id]).then(
  () => "allowed",
  (error: unknown) => `refused (${error instanceof Error ? error.message : String(error)})`,
);
log("carol as a plain member of Shared confirms dave", blocked);
const carolId = ((await adminCall("GET", "/users").then((r) => r.json())) as { id: string; email: string }[]).find((u) => u.email === carol.email)?.id;
const promoted = await adminCall("POST", "/users/org_type", { user_type: "1", user_uuid: carolId, org_uuid: orgId });
log("the server makes carol an admin of Shared", promoted.status);
await c.sync();
const confirmedByCarol = await c.admit(orgId, [dave.email], [collection.id]);
const d = await VaultSession.unlock(clientApi(), dave.email, dave.password, device);
const daves = await d.sync();
const daveGot = daves.items.find((item) => item.name === secret.name);
const adminConfirmOk = confirmedByCarol === 1 && daveGot?.password === secret.password;
log("carol, now an admin, let dave in; dave decrypts", adminConfirmOk ? "ok" : `FAILED (confirmed ${confirmedByCarol})`);

const notified = await new Promise<string>((resolve) => {
  const url = `${clientBase.replace(/^http/, "ws")}/notifications/hub?access_token=${b.api.accessToken ?? ""}`;
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  const timer = setTimeout(() => resolve("timeout"), 15_000);
  let frames = 0;
  socket.addEventListener("open", () => socket.send('{"protocol":"messagepack","version":1}\u001e'));
  socket.addEventListener("message", async (event) => {
    frames += 1;
    if (frames === 1 && got) await a.save({ ...got, notes: "rotated" });
    else if (frames > 1) {
      clearTimeout(timer);
      socket.close();
      resolve(`ok (${(event.data as ArrayBuffer).byteLength}-byte update after the handshake)`);
    }
  });
  socket.addEventListener("error", () => resolve("error"));
});
log(`bob's live notifications${viaProxy ? " via proxy WebSocket" : ""}`, notified);

const users = (await adminCall("GET", "/users").then((r) => r.json())) as { id: string; email: string; organizations: { id: string }[] }[];
const ours = users.filter((u) => /^(alice|bob|carol|dave)-[a-z0-9]+@example\.com$/.test(u.email));
const orgs = new Set([orgId, ...ours.flatMap((u) => u.organizations.map((org) => org.id))]);
for (const org of orgs) await adminCall("POST", `/organizations/${org}/delete`);
for (const user of ours) await adminCall("POST", `/users/${user.id}/delete`);
log("cleanup", `${ours.length} test users and ${orgs.size} organizations deleted`);
for (const session of [a, b, c, d]) session.lock();
if (!same || leaked || !notified.startsWith("ok") || !fileOk || !adminConfirmOk || blocked === "allowed") process.exitCode = 1;
