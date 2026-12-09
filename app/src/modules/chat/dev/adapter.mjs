// Local development stand-in for the daemon's chat proxy.
// It lets the Chat UI run against any chat server before, or without, a full install.
// It serves the built web app and answers the few endpoints the shell and Chat use.
// Never ship this: it holds one user's chat key in memory.
//
//   cd app && bun run build
//   OMZ_DEV_CHAT_URL=https://chat.example.test OMZ_DEV_CHAT_CREDENTIALS=you@example.test:API_KEY \
//     NODE_TLS_REJECT_UNAUTHORIZED=0 bun src/modules/chat/dev/adapter.mjs
//
// Then open http://127.0.0.1:5180/chat. OMZ_DEV_CHAT_CREDENTIALS may also be a path to a file holding
// `email:key`. Set OMZ_DEV_PORT to change the port.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, normalize } from "node:path";

const upstream = (process.env.OMZ_DEV_CHAT_URL ?? "").replace(/\/$/, "");
const rawCred = process.env.OMZ_DEV_CHAT_CREDENTIALS ?? "";
const credentials = existsSync(rawCred) ? readFileSync(rawCred, "utf8").trim() : rawCred;
const port = Number(process.env.OMZ_DEV_PORT ?? 5180);
const dist = normalize(join(import.meta.dir, "../../../../dist"));

if (!upstream || !credentials.includes(":")) {
  console.error("Set OMZ_DEV_CHAT_URL and OMZ_DEV_CHAT_CREDENTIALS (email:key or a file holding it).");
  process.exit(1);
}

const auth = `Basic ${btoa(credentials)}`;
const person = {
  id: "00000000-0000-7000-8000-000000000001",
  name: "",
  title: "",
  pronouns: "",
  timezone: "",
  status_text: "",
  status_emoji: "",
};

const json = (body, status = 200) => Response.json(body, { status });

/** Zulip parses form bodies only: strings as-is, every other value JSON-encoded (what the daemon does). */
function jsonToForm(body) {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(body ?? {})) {
    if (value !== undefined) form.set(key, typeof value === "string" ? value : JSON.stringify(value));
  }
  return form;
}

async function forward(request, path) {
  const url = new URL(request.url);
  const headers = { authorization: auth };
  let body;
  const type = request.headers.get("content-type") ?? "";
  if (request.method !== "GET" && request.method !== "HEAD") {
    if (type.includes("application/json")) {
      body = jsonToForm(await request.json());
    } else {
      body = await request.arrayBuffer();
      if (type) headers["content-type"] = type;
    }
  }
  const res = await fetch(`${upstream}${path}${url.search}`, { method: request.method, headers, body, redirect: "manual" });
  const location = res.headers.get("location");
  if (location) {
    const media = /\/(user_uploads|user_avatars)\/(.*)$/.exec(location);
    if (media) return Response.redirect(`/chat/${media[1]}/${media[2]}`, res.status);
    return forward(new Request(new URL(location, upstream).toString(), { headers: request.headers }), new URL(location, upstream).pathname);
  }
  return new Response(res.body, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "application/octet-stream" } });
}

async function chatUser() {
  const res = await fetch(`${upstream}/api/v1/users/me`, { headers: { authorization: auth } });
  return res.json();
}

async function handle(request) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path.startsWith("/api/v1/chat/")) return forward(request, `/api/v1/${path.slice("/api/v1/chat/".length)}`);
  if (path.startsWith("/chat/user_uploads/") || path.startsWith("/chat/user_avatars/")) return forward(request, path.slice("/chat".length));

  if (path === "/healthz") return json({ ok: true, version: "dev", mode: "ready" });
  if (path === "/api/auth/providers") return json({ password: true, google: false });
  if (path === "/api/me") {
    const me = await chatUser();
    person.name ||= me.full_name ?? "Dev user";
    return json({ id: person.id, person_id: person.id, email: me.delivery_email ?? me.email, name: person.name, roles: ["admin"], permissions: [] });
  }
  if (path === "/api/modules") {
    return json({ items: [{ id: "chat", name: "Chat", enabled: true, builtin: true }] });
  }
  const people = /^\/api\/v1\/people\/([^/]+)(\/photo)?$/.exec(path);
  if (people) {
    if (people[2] && request.method === "POST") {
      const form = await request.formData();
      const out = new FormData();
      out.set("file", form.get("file"));
      const res = await fetch(`${upstream}/api/v1/users/me/avatar`, { method: "POST", headers: { authorization: auth }, body: out });
      return json(await res.json(), res.ok ? 200 : 400);
    }
    if (request.method === "PATCH") {
      Object.assign(person, await request.json());
      if (person.name) {
        await fetch(`${upstream}/api/v1/settings`, { method: "PATCH", headers: { authorization: auth }, body: jsonToForm({ full_name: person.name }) });
      }
      if (person.timezone) {
        await fetch(`${upstream}/api/v1/settings`, { method: "PATCH", headers: { authorization: auth }, body: jsonToForm({ timezone: person.timezone }) });
      }
    }
    if (!person.name) person.name = (await chatUser()).full_name ?? "";
    return json(person);
  }
  if (path.startsWith("/api/")) return json({ error: { code: "not_found", message: `dev adapter has no ${path}`, hint: "" } }, 404);

  const file = normalize(join(dist, path));
  if (file.startsWith(dist) && existsSync(file) && statSync(file).isFile()) return new Response(Bun.file(file));
  return new Response(Bun.file(join(dist, "index.html")));
}

Bun.serve({ port, hostname: "127.0.0.1", idleTimeout: 120, fetch: handle });
console.log(`chat dev adapter on http://127.0.0.1:${port}/chat → ${upstream}`);
