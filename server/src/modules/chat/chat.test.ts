// Tests the chat server against a shared Zulip when configured and a mock Zulip with a real database.

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Actor,
  type AppState,
  type Authenticator,
  Config,
  newId,
  OmzError,
  type PersonRef,
  Secret,
  settings,
  uuidSimple,
} from "../../core/index.ts";
import { TempDb, moduleApp, testState } from "../../core/testing.ts";
import { manageArgv, retiredEmail } from "./accounts.ts";
import { externalHost } from "./api.ts";
import { decodeKey, serverKey } from "./crypto.ts";
import { bootstrap, ChatRole, deactivate, provision, setAvatar, spec } from "./index.ts";
import {
  account,
  findAccount,
  ownerEmail,
  realmName,
  storeOwnerPassword,
  storedOwnerPassword,
} from "./storage.ts";

/** The header the test authenticator reads to pick the request's actor (Rust put the actor in the extensions). */
const ACTOR_HEADER = "x-test-person";

type App = ReturnType<typeof moduleApp>;

/** The chat routes behind an authenticator that answers with the actor registered for the request. */
class Harness {
  private readonly actors = new Map<string, Actor>();

  readonly authenticator: Authenticator = (_state, headers) => {
    const key = headers.get(ACTOR_HEADER);
    return Promise.resolve((key === null ? undefined : this.actors.get(key)) ?? Actor.anonymous());
  };

  /** Registers `caller` and returns the header value that selects it. */
  register(caller: Actor): string {
    const key = newId();
    this.actors.set(key, caller);
    return key;
  }

  /** `call(app, caller, method, uri, body)`: a JSON request as `caller`; `null` sends no body. */
  async call(app: App, caller: Actor, method: string, uri: string, body: unknown): Promise<Response> {
    const init: RequestInit = {
      method,
      headers: { "content-type": "application/json", [ACTOR_HEADER]: this.register(caller) },
    };
    if (body !== null) init.body = JSON.stringify(body);
    return app.request(uri, init);
  }
}

async function responseJson(response: Response): Promise<unknown> {
  return JSON.parse(await response.text());
}

/** `Value::get(key)` on any value; `undefined` for non-objects. */
function get(value: unknown, key: string): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key)) {
    return (value as Record<string, unknown>)[key];
  }
  return undefined;
}

function livePerson(suffix: string): PersonRef {
  const id = newId();
  return { id, email: `chat-live-${suffix}-${uuidSimple(id)}@example.test`, name: `Chat ${suffix}` };
}

function actor(person: PersonRef): Actor {
  return Actor.user({ id: person.id, email: person.email, roles: ["chat:read", "chat:write"] });
}

function liveError(message: string): OmzError {
  return OmzError.domain(
    502,
    "chat_live_test_failed",
    message,
    "Check the shared Zulip service and its test account settings.",
  );
}

function check(condition: boolean, message: string): void {
  if (!condition) throw liveError(message);
}

/** Runs `work` and returns what it threw (or `null`), so cleanup runs before the failure is reported. */
async function settle(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
    return null;
  } catch (error) {
    return error ?? new Error("rejected");
  }
}

function rethrow(error: unknown): void {
  if (error !== null) throw error;
}

// Shared Zulip (runs only when the OMZ_CHAT_TEST_* variables and the database are set)

describe("chat against a shared zulip", () => {
  test(
    "shared_zulip_chat_round_trip_when_configured",
    async () => {
      let found: boolean;
      try {
        found = await runSharedZulipRoundTrip();
      } catch (error) {
        throw new Error(`shared Zulip chat round trip failed: ${String(error)}`, { cause: error });
      }
      if (!found) throw new Error("the second user did not read the sent message");
    },
    300_000,
  );
});

async function runSharedZulipRoundTrip(): Promise<boolean> {
  const env = process.env;
  const zulipUrl = env["OMZ_CHAT_TEST_ZULIP_URL"];
  const owner = env["OMZ_CHAT_TEST_OWNER_EMAIL"];
  const ownerPassword = env["OMZ_CHAT_TEST_OWNER_PASSWORD"];
  const host = env["OMZ_CHAT_TEST_EXTERNAL_HOST"];
  const avatarPath = env["OMZ_CHAT_TEST_AVATAR"];
  if (
    env["OMZ_TEST_DATABASE_URL"] === undefined ||
    zulipUrl === undefined ||
    owner === undefined ||
    ownerPassword === undefined ||
    host === undefined ||
    avatarPath === undefined
  ) {
    return true;
  }
  const temp = await TempDb.create();
  if (temp === null) return true;
  const config = Config.default();
  config.zulip = { url: zulipUrl, adminUser: owner, adminPassword: new Secret(ownerPassword) };
  const harness = new Harness();
  const state = testState([spec()], { config, authenticator: harness.authenticator });
  try {
    await state.attachDb(await temp.connect());
    await settings.set(state.db().pool(), "chat.external_host", host);

    const first = livePerson("first");
    const second = livePerson("second");
    let found = false;
    const result = await settle(async () => {
      found = await liveRoundTrip(state, harness, first, second, avatarPath);
    });
    const firstCleanup = await settle(() => deactivate(state, first));
    const secondCleanup = await settle(() => deactivate(state, second));
    rethrow(firstCleanup);
    rethrow(secondCleanup);
    rethrow(result);
    return found;
  } finally {
    await state.dbIfAttached()?.close();
    await temp.drop();
  }
}

async function liveRoundTrip(
  state: AppState,
  harness: Harness,
  first: PersonRef,
  second: PersonRef,
  avatarPath: string,
): Promise<boolean> {
  await bootstrap(state);
  await bootstrap(state);
  await provision(state, first, ChatRole.Member);
  await provision(state, second, ChatRole.Member);
  const secondId = Number((await account(state, second.id)).zulipUserId);
  const app = moduleApp(state);
  const content = `Chat integration ${newId()}`;
  const sent = await harness.call(app, actor(first), "POST", "/api/v1/chat-send", {
    to: { type: "user", user_id: secondId },
    content,
  });
  check(sent.status === 200, "sending a message through the chat operation failed");
  const sentValue = await responseJson(sent);
  check(get(get(sentValue, "body"), "result") === "success", "Zulip did not accept the chat message");

  const proxyContent = `Chat JSON proxy ${newId()}`;
  const proxySent = await harness.call(app, actor(first), "POST", "/api/v1/chat/messages", {
    type: "direct",
    to: [secondId],
    content: proxyContent,
  });
  check(proxySent.status === 200, "JSON chat proxy body was not accepted");

  const read = await harness.call(
    app,
    actor(second),
    "GET",
    "/api/v1/chat/messages?anchor=newest&num_before=100&num_after=0&narrow=%5B%5D",
    null,
  );
  check(read.status === 200, "reading messages through the chat proxy failed");
  const readValue = await responseJson(read);
  const found = JSON.stringify(readValue).includes(content);

  let avatar: Uint8Array;
  try {
    avatar = new Uint8Array(await Bun.file(avatarPath).arrayBuffer());
  } catch {
    throw liveError("the test avatar could not be read");
  }
  await setAvatar(state, first.id, avatar, "image/png");
  return found;
}

// Mock Zulip with a real database

describe("chat against a mock zulip", () => {
  test(
    "chat_server_round_trip_with_mock_zulip_when_database_configured",
    async () => {
      if (process.env["OMZ_CHAT_TEST_ZULIP_URL"] !== undefined) return;
      if (process.env["OMZ_TEST_DATABASE_URL"] === undefined) return;
      try {
        await runMockZulipRoundTrip();
      } catch (error) {
        throw new Error(`mock Zulip chat round trip failed: ${describeError(error)}`, { cause: error });
      }
    },
    120_000,
  );

  // Multiple Zulip Set-Cookie headers reach the client separately through both proxies.
  // Rust's hyper HeaderMap keeps each repeated header value.
  test(
    "proxied_answers_keep_every_set_cookie_header",
    async () => {
      const temp = await TempDb.create();
      if (temp === null) return;
      const mock = new MockZulip();
      const server = mock.serve();
      const config = Config.default();
      config.zulip = {
        url: `http://127.0.0.1:${server.port}`,
        adminUser: "owner@example.test",
        adminPassword: new Secret("owner-password"),
      };
      const harness = new Harness();
      const state = testState([spec()], { config, authenticator: harness.authenticator });
      try {
        await state.attachDb(await temp.connect());
        await settings.set(state.db().pool(), "chat.external_host", "chat.example.test:7444");
        const person = livePerson("cookies");
        await bootstrap(state);
        await provision(state, person, ChatRole.Member);
        const app = moduleApp(state);
        for (const path of ["/chat/user_uploads/cookies", "/chat/user_avatars/cookies", "/api/v1/chat/cookies"]) {
          const response = await harness.call(app, actor(person), "GET", path, null);
          expect(response.status).toBe(200);
          expect(response.headers.getSetCookie()).toEqual(MOCK_COOKIES);
          await response.arrayBuffer();
        }
      } finally {
        await state.dbIfAttached()?.close();
        await temp.drop();
        await server.stop(true);
      }
    },
    60_000,
  );
});

function describeError(error: unknown): string {
  if (error instanceof OmzError) return `${error.code ?? ""}: ${error.message}`;
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function runMockZulipRoundTrip(): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const mock = new MockZulip();
  const server = mock.serve();
  const address = `127.0.0.1:${server.port}`;
  const config = Config.default();
  config.zulip = {
    url: `http://${address}`,
    adminUser: "owner@example.test",
    adminPassword: new Secret("owner-password"),
  };
  const harness = new Harness();
  const state = testState([spec()], { config, authenticator: harness.authenticator });
  try {
    await state.attachDb(await temp.connect());
    const pool = state.db().pool();
    await pool.unsafe("DELETE FROM omz.chat_accounts");
    await pool.unsafe("DELETE FROM omz.settings WHERE key LIKE 'chat.%'");
    await settings.set(pool, "chat.external_host", "chat.example.test:7444");
    const configuredHost = await externalHost(state);
    check(configuredHost === "chat.example.test:7444", "chat.external_host was not used");
    await pool.unsafe("DELETE FROM omz.settings WHERE key = 'chat.external_host'");
    const fallbackHost = await externalHost(state);
    check(fallbackHost === address, "chat external host did not fall back to the Zulip URL");
    await settings.set(pool, "chat.external_host", "chat.example.test:7444");
    await storeOwnerPassword(state, "owner-password");
    check((await storedOwnerPassword(state)) === "owner-password", "the temporary chat owner password was not stored");
    await pool.unsafe("DELETE FROM omz.settings WHERE key = 'chat.owner_password'");
    const encodedKey = await settings.get<string>(pool, "chat.encryption_key");
    if (encodedKey === undefined) throw liveError("the server encryption key was not initialized");
    const storedKey = decodeKey(encodedKey);
    const currentKey = await serverKey(state);
    check(
      Buffer.from(currentKey).equals(Buffer.from(storedKey)) &&
        !currentKey.every((byte) => byte === 0) &&
        !currentKey.every((byte) => byte === 1),
      "the server encryption key was not loaded from settings",
    );
    const first = livePerson("mock-first");
    const second = livePerson("mock-second");
    const result = await settle(() => mockRoundTrip(state, harness, mock, first, second));
    const firstCleanup = await settle(() => deactivate(state, first));
    const secondCleanup = await settle(() => deactivate(state, second));
    const repeatedCleanup = await settle(() => deactivate(state, first));
    const deactivated = mock.deactivated.length;
    const [{ count: remainingAccounts }] = (await pool.unsafe("SELECT count(*) FROM omz.chat_accounts")) as unknown as [
      { count: number | string },
    ];
    await pool.unsafe("DELETE FROM omz.settings WHERE key LIKE 'chat.%'");
    rethrow(firstCleanup);
    rethrow(secondCleanup);
    rethrow(repeatedCleanup);
    check(deactivated === 2 && Number(remainingAccounts) === 0, "chat deactivation did not remove both accounts");
    rethrow(result);
  } finally {
    await state.dbIfAttached()?.close();
    await temp.drop();
    await server.stop(true);
  }
}

async function mockRoundTrip(
  state: AppState,
  harness: Harness,
  mock: MockZulip,
  first: PersonRef,
  second: PersonRef,
): Promise<void> {
  await bootstrap(state);
  check((await realmName(state)) === "Mock Realm", "the realm name was not stored during bootstrap");
  await bootstrap(state);
  await provision(state, first, ChatRole.Member);
  await provision(state, second, ChatRole.Member);
  await provision(state, first, ChatRole.Member);
  const passwords = [...mock.generatedPasswords];
  check(
    passwords.length === 2 && passwords[0] !== passwords[1],
    "new chat account passwords were not independently generated",
  );
  check(
    mock.roles.size === 2 && [...mock.roles.values()].every((role) => role === 400),
    "Zulip roles were not mapped to the member role",
  );
  check((await realmName(state)) === "Mock Realm", "the Zulip realm name was not stored");
  check((await ownerEmail(state)) === "owner@example.test", "the service owner email was not stored");
  check(
    (await settings.get<string>(state.db().pool(), "chat.owner_password")) === undefined,
    "the temporary chat owner password was retained",
  );

  const app = moduleApp(state);
  const call = (who: PersonRef, method: string, uri: string, body: unknown): Promise<Response> =>
    harness.call(app, actor(who), method, uri, body);
  const firstAccount = await account(state, first.id);
  const secondId = Number((await account(state, second.id)).zulipUserId);
  const info = await responseJson(await call(first, "GET", "/api/v1/chat-info", null));
  check(
    get(info, "zulip_user_id") === Number(firstAccount.zulipUserId) &&
      get(info, "realm_name") === "Mock Realm" &&
      get(info, "email") === first.email,
    "chat-info did not return the caller's chat account",
  );

  const channelSend = await call(first, "POST", "/api/v1/chat-send", {
    to: { type: "channel", name: "general" },
    topic: "Mock topic",
    content: "channel message",
  });
  check(channelSend.status === 200, "the channel send operation failed");
  const directSend = await call(first, "POST", "/api/v1/chat-send", {
    to: { type: "user", user_id: secondId },
    content: "direct message",
  });
  check(directSend.status === 200, "the direct message operation failed");

  const proxySend = await call(first, "POST", "/api/v1/chat/messages", {
    type: "direct",
    to: [secondId],
    content: "JSON proxy message",
  });
  check(proxySend.status === 200, "JSON proxy body was not converted to a Zulip form");
  const proxyValue = await responseJson(proxySend);
  check(get(proxyValue, "result") === "success", "the raw JSON chat proxy did not return the Zulip result");

  const convenienceSend = await call(first, "POST", "/api/v1/chat-request", {
    method: "POST",
    path: "/messages",
    body: { type: "direct", to: [secondId], content: "MCP proxy message" },
  });
  check(convenienceSend.status === 200, "chat.request did not send an object body as a form");
  const jsonSend = await call(first, "POST", "/api/v1/chat-request", {
    method: "POST",
    path: "/user_settings",
    body: "unchanged",
  });
  check(
    jsonSend.status === 200 && get(get(await responseJson(jsonSend), "body"), "received") === "unchanged",
    "non-object chat.request bodies did not remain JSON",
  );

  const failedRequest = await call(first, "POST", "/api/v1/chat-request", { method: "GET", path: "/fail" });
  check(failedRequest.status === 502, "Zulip error responses were not rejected");

  const channels = await responseJson(await call(first, "GET", "/api/v1/chat-channels", null));
  check(get(get(channels, "body"), "streams") !== undefined, "chat.channels did not return streams");
  const messages = await responseJson(
    await call(second, "POST", "/api/v1/chat-messages", { narrow: "[]", anchor: "newest", num: 10 }),
  );
  const receivedMessages = get(get(messages, "body"), "messages");
  if (!Array.isArray(receivedMessages)) throw liveError("chat.messages did not return messages");
  for (const expected of ["channel message", "direct message", "JSON proxy message", "MCP proxy message"]) {
    check(
      receivedMessages.some((message: unknown) => get(message, "content") === expected),
      "chat.messages omitted a previously sent message",
    );
  }
  const rawMessages = await call(
    second,
    "GET",
    "/api/v1/chat/messages?anchor=newest&num_before=100&num_after=0&narrow=%5B%5D",
    null,
  );
  check(rawMessages.status === 200, "raw chat messages were not proxied");
  await rawMessages.arrayBuffer();
  const rawRedirect = await call(first, "GET", "/api/v1/chat/redirect", null);
  check(
    rawRedirect.status === 200 &&
      rawRedirect.headers.get("location") === "https://chat.example.test:7444/user_avatars/mock/avatar.png",
    "the raw API proxy changed a media redirect",
  );
  await rawRedirect.arrayBuffer();
  const booting = await call(first, "GET", "/api/v1/chat/booting", null);
  check(
    booting.status === 503 &&
      booting.headers.get("retry-after") === "5" &&
      get(get(await responseJson(booting), "error"), "code") === "chat_starting",
    "a starting Zulip did not answer chat_starting",
  );
  const event = await call(first, "GET", "/api/v1/chat/events?foo=bar", null);
  check(event.status === 200, "the Zulip event endpoint did not long-poll");
  await event.arrayBuffer();

  await setAvatar(state, first.id, new TextEncoder().encode("mock png bytes"), "image/png");
  check(mock.avatarSet, "the caller's avatar was not sent as multipart");
  const boundary = "chat-test-boundary";
  const multipart = `--${boundary}\nContent-Disposition: form-data; name="file"; filename="avatar.png"\nContent-Type: image/png\n\nmock png bytes\n--${boundary}--\n`;
  const rawAvatar = await app.request("/api/v1/chat/users/me/avatar", {
    method: "POST",
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      "content-length": String(Buffer.byteLength(multipart)),
      [ACTOR_HEADER]: harness.register(actor(first)),
    },
    body: multipart,
  });
  check(rawAvatar.status === 200, "multipart chat API bodies were not passed through");
  await rawAvatar.arrayBuffer();
  const profile = await responseJson(
    await call(first, "POST", "/api/v1/chat-request", { method: "GET", path: "/users/me" }),
  );
  check(
    typeof get(get(profile, "body"), "avatar_url") === "string",
    "the avatar was not visible in the caller profile",
  );

  const avatarMedia = await call(first, "GET", "/chat/user_avatars/mock/avatar.png", null);
  check(avatarMedia.status === 200, "the caller's avatar did not stream");
  await avatarMedia.arrayBuffer();
  const redirectedMedia = await call(first, "GET", "/chat/user_uploads/redirect", null);
  check(
    redirectedMedia.status === 200 && redirectedMedia.headers.get("location") === "/chat/user_uploads/renamed.png",
    "chat media redirect was not rewritten",
  );
  await redirectedMedia.arrayBuffer();
  check((await findAccount(state, first.id)) !== null, "the first provisioned chat account was not stored");
}

// Zulip keeps a deactivated user's email. Provisioning that email again brings a service module's account back,
// moves a person's old account out of the way, and never takes over an active user.

/** A command the fake runtime ran in the Zulip container: its argv there and what it read on standard input. */
interface Ran {
  argv: string[];
  stdin: string;
}

/** A fake `k3s` that records every `exec`, and the mock Zulip that sees its `manage.py` commands. */
async function withReclaim(body: (state: AppState, mock: MockZulip, ran: Ran[]) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const directory = mkdtempSync(join(tmpdir(), "chat-reclaim-"));
  const program = join(directory, "k3s");
  writeFileSync(
    program,
    `#!/bin/sh\nn=$(date +%s%N)\nprintf '%s\\037' "$@" > ${directory}/$n.argv\n` +
      `case " $* " in *" -i "*) cat > ${directory}/$n.stdin ;; esac\n`,
  );
  chmodSync(program, 0o700);
  const ran: Ran[] = [];
  const seen = new Set<string>();
  const record = (): void => {
    for (const name of readdirSync(directory).filter((f) => f.endsWith(".argv")).toSorted()) {
      if (seen.has(name)) continue;
      seen.add(name);
      const all = readFileSync(join(directory, name), "utf8").split("\u001f").slice(0, -1);
      const stdin = join(directory, name.replace(/\.argv$/, ".stdin"));
      ran.push({ argv: all.slice(all.indexOf("--") + 1), stdin: existsSync(stdin) ? readFileSync(stdin, "utf8") : "" });
    }
  };
  const mock = new MockZulip();
  mock.commands = () => {
    const before = ran.length;
    record();
    return ran.slice(before).map(({ argv, stdin }) => [...argv.slice(argv.indexOf("./manage.py") + 1), stdin]);
  };
  const server = mock.serve();
  const config = Config.default();
  config.zulip = {
    url: `http://127.0.0.1:${server.port}`,
    adminUser: "owner@example.test",
    adminPassword: new Secret("owner-password"),
  };
  config.runtime.k3s = program;
  const state = testState([spec()], { config });
  try {
    await state.attachDb(await temp.connect());
    await settings.set(state.db().pool(), "chat.external_host", "chat.example.test:7444");
    await bootstrap(state);
    await body(state, mock, ran);
  } finally {
    await state.dbIfAttached()?.close();
    await temp.drop();
    await server.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("a chat account whose email Zulip already holds", () => {
  test("a_service_module_installed_again_gets_its_deactivated_account_back", async () => {
    await withReclaim(async (state, mock, ran) => {
      const email = "hello@service.invalid";
      const before: PersonRef = { id: newId(), email, name: "Hello" };
      await provision(state, before, ChatRole.Member, "service");
      const old = (await findAccount(state, before.id))?.zulipUserId;
      await deactivate(state, before);
      const after: PersonRef = { id: newId(), email, name: "Hello again" };
      await provision(state, after, ChatRole.Member, "service");
      expect((await findAccount(state, after.id))?.zulipUserId).toBe(old ?? -1n);
      expect(mock.users.get(Number(old))).toEqual({ email, name: "Hello again", active: true });
      expect(ran.map((r) => r.argv)).toEqual([
        ["runuser", "-u", "zulip", "--", "env", "-C", "/home/zulip/deployments/current", "./manage.py",
          "change_password", "--realm=", email],
      ]);
      expect(manageArgv(["change_password", "--realm=", email])).toEqual(ran[0]?.argv ?? []);
      const [first, second, rest] = (ran[0]?.stdin ?? "").split("\n");
      expect([first === second, (first ?? "").length >= 32, rest]).toEqual([true, true, ""]);
      expect(ran[0]?.argv.join(" ")).not.toContain(first ?? "?");
    });
  }, 60_000);

  test("a_person_invited_again_gets_a_new_account_and_the_old_one_moves_away", async () => {
    await withReclaim(async (state, mock, ran) => {
      const email = "ada@example.test";
      const before: PersonRef = { id: newId(), email, name: "Ada" };
      await provision(state, before, ChatRole.Member);
      const old = (await findAccount(state, before.id))?.zulipUserId ?? -1n;
      await deactivate(state, before);
      const after: PersonRef = { id: newId(), email, name: "Ada Two" };
      await provision(state, after, ChatRole.Member);
      const fresh = (await findAccount(state, after.id))?.zulipUserId ?? -1n;
      expect(fresh).not.toBe(old);
      expect(retiredEmail(old)).toBe(`deleted-${old}@omz.invalid`);
      expect(mock.users.get(Number(old))).toEqual({ email: retiredEmail(old), name: "Ada", active: false });
      expect(mock.users.get(Number(fresh))).toEqual({ email, name: "Ada Two", active: true });
      expect(ran).toEqual([
        {
          argv: ["runuser", "-u", "zulip", "--", "env", "-C", "/home/zulip/deployments/current", "./manage.py",
            "change_user_email", "--realm=", email, retiredEmail(old)],
          stdin: "",
        },
      ]);
    });
  }, 60_000);

  test("an_active_user_with_the_email_is_never_taken_over", async () => {
    await withReclaim(async (state, mock, ran) => {
      const email = "grace@example.test";
      const holder: PersonRef = { id: newId(), email, name: "Grace" };
      await provision(state, holder, ChatRole.Member);
      const id = (await findAccount(state, holder.id))?.zulipUserId ?? -1n;
      // The stored account is gone but the Zulip user is still active.
      await state.db().pool().unsafe("DELETE FROM omz.chat_accounts");
      for (const kind of ["person", "service"] as const) {
        const other: PersonRef = { id: newId(), email, name: "Someone" };
        await expect(provision(state, other, ChatRole.Member, kind)).rejects.toThrow("Email is already in use.");
        expect(await findAccount(state, other.id)).toBeNull();
      }
      expect(mock.users.get(Number(id))).toEqual({ email, name: "Grace", active: true });
      expect(ran).toEqual([]);
    });
  }, 60_000);
});

// The mock Zulip (an axum router in Rust; Bun.serve on 127.0.0.1:0 here)

/** The two cookies the `cookies` mock routes set (beyond the Rust mock). */
const MOCK_COOKIES = ["first=1; Path=/", "second=2; Path=/; HttpOnly"];

type Fields = Map<string, string>;

class MockZulip {
  nextUserId = 0;
  readonly roles = new Map<number, number>();
  readonly messages: Record<string, string>[] = [];
  avatarSet = false;
  readonly deactivated: number[] = [];
  readonly userPasswords = new Map<string, string>();
  readonly generatedPasswords: string[] = [];
  /** Every user by id, as Zulip keeps them: a deactivated one keeps its email. */
  readonly users = new Map<number, { email: string; name: string; active: boolean }>();
  /** Applies the `manage.py` commands the fake runtime ran since the last request, if it is wired. */
  commands: () => string[][] = () => [];

  serve(): ReturnType<typeof Bun.serve> {
    return Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: (request) => this.route(request) });
  }

  /** The router: axum answers 404 for an unknown path and 405 for a known path with another method. */
  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    this.applyCommands();
    const on = (allowed: Record<string, () => Promise<Response> | Response>): Promise<Response> | Response => {
      const handler = allowed[method] ?? (method === "HEAD" ? allowed["GET"] : undefined);
      if (handler === undefined) return new Response(null, { status: 405, headers: { allow: Object.keys(allowed).join(",") } });
      return handler();
    };
    switch (path) {
      case "/api/v1/server_settings":
        return on({ GET: () => mockServerSettings(request.headers) });
      case "/api/v1/fetch_api_key":
        return on({ POST: () => withForm(request, (fields) => this.fetchApiKey(request.headers, fields)) });
      case "/api/v1/users":
        return on({ POST: () => withForm(request, (fields) => this.createUser(request.headers, fields)) });
      case "/api/v1/users/me":
        return on({ GET: () => mockUserMe(request.headers) });
      case "/api/v1/users/me/avatar":
        return on({ POST: () => this.setAvatar(request) });
      case "/api/v1/user_settings":
        return on({ POST: () => mockJsonRequest(request) });
      case "/api/v1/fail":
        return on({ GET: () => mockZulipError(request.headers) });
      case "/api/v1/redirect":
        return on({ GET: () => mockRawRedirect(request.headers) });
      case "/api/v1/booting":
        return on({ GET: () => mockBooting() });
      case "/api/v1/messages":
        return on({
          GET: () => this.listMessages(request.headers, url.searchParams),
          POST: () => withForm(request, (fields) => this.sendMessage(request.headers, fields)),
        });
      case "/api/v1/streams":
        return on({ GET: () => mockStreams(request.headers) });
      case "/api/v1/events":
        return on({ GET: () => mockEvents(request.headers, url.searchParams) });
      case "/api/v1/cookies":
        return on({ GET: () => mockCookies(request.headers) });
    }
    const reactivate = /^\/api\/v1\/users\/(\d+)\/reactivate$/.exec(path);
    if (reactivate !== null) {
      return on({ POST: () => this.reactivateUser(Number(reactivate[1]), request.headers) });
    }
    const user = /^\/api\/v1\/users\/([^/]+)$/.exec(path);
    if (user !== null && decodeURIComponent(user[1] ?? "").includes("@")) {
      return on({ GET: () => this.userByEmail(decodeURIComponent(user[1] ?? ""), request.headers) });
    }
    if (user !== null) {
      const userId = Number(user[1]);
      if (!/^[+-]?\d+$/.test(user[1] ?? "")) return new Response("Invalid URL", { status: 400 });
      return on({
        PATCH: () => withForm(request, (fields) => this.setRole(userId, request.headers, fields)),
        DELETE: () => this.deactivateUser(userId, request.headers),
      });
    }
    for (const prefix of ["/user_avatars/", "/user_uploads/"]) {
      if (path.startsWith(prefix) && path.length > prefix.length) {
        return on({ GET: () => mockMedia(decodeURIComponent(path.slice(prefix.length)), request.headers) });
      }
    }
    return new Response(null, { status: 404 });
  }

  private fetchApiKey(headers: Headers, fields: Fields): Response {
    const rejected = mockCheckRequest(headers, false);
    if (rejected !== null) return rejected;
    const email = fields.get("username");
    if (email === undefined) return mockRejected(400);
    const expectedPassword = email === "owner@example.test" ? "owner-password" : this.userPasswords.get(email);
    if (fields.get("password") !== expectedPassword) return mockRejected(401);
    const holder = [...this.users.values()].find((u) => u.email.toLowerCase() === email.toLowerCase());
    if (holder?.active === false) return mockRejected(401);
    return mockSuccess({ result: "success", email, api_key: `key-${email}` });
  }

  private createUser(headers: Headers, fields: Fields): Response {
    const rejected = mockCheckRequest(headers, true);
    if (rejected !== null) return rejected;
    const email = fields.get("email");
    if (email === undefined) return mockRejected(400);
    if (!fields.has("full_name")) return mockRejected(400);
    const password = fields.get("password");
    if (password === undefined) return mockRejected(400);
    if (Buffer.byteLength(password) < 32) return mockRejected(400);
    if ([...this.users.values()].some((u) => u.email.toLowerCase() === email.toLowerCase())) {
      return Response.json({ result: "error", msg: "Email is already in use.", code: "BAD_REQUEST" }, { status: 400 });
    }
    this.userPasswords.set(email, password);
    this.generatedPasswords.push(password);
    this.nextUserId += 1;
    this.users.set(this.nextUserId, { email, name: fields.get("full_name") ?? "", active: true });
    return mockSuccess({ result: "success", user_id: this.nextUserId });
  }

  private setRole(userId: number, headers: Headers, fields: Fields): Response {
    const rejected = mockCheckRequest(headers, true);
    if (rejected !== null) return rejected;
    const name = fields.get("full_name");
    const known = this.users.get(userId);
    if (name !== undefined && fields.size === 1 && known !== undefined) {
      known.name = name;
      return mockSuccess({ result: "success" });
    }
    const role = fields.get("role");
    if (role === undefined || !/^\+?\d+$/.test(role) || Number(role) > 65_535) return mockRejected(400);
    this.roles.set(userId, Number(role));
    return mockSuccess({ result: "success" });
  }

  private deactivateUser(userId: number, headers: Headers): Response {
    const rejected = mockCheckRequest(headers, true);
    if (rejected !== null) return rejected;
    this.deactivated.push(userId);
    const known = this.users.get(userId);
    if (known !== undefined) known.active = false;
    return mockSuccess({ result: "success" });
  }

  /** `GET /users/{email}`: deactivated users included; "No such user" is a 400. */
  private userByEmail(email: string, headers: Headers): Response {
    const rejected = mockCheckRequest(headers, true);
    if (rejected !== null) return rejected;
    for (const [id, u] of this.users) {
      if (u.email.toLowerCase() === email.toLowerCase()) {
        return mockSuccess({ result: "success", user: { user_id: id, is_active: u.active, email: u.email } });
      }
    }
    return Response.json({ result: "error", msg: "No such user", code: "BAD_REQUEST" }, { status: 400 });
  }

  private reactivateUser(userId: number, headers: Headers): Response {
    const rejected = mockCheckRequest(headers, true);
    if (rejected !== null) return rejected;
    const known = this.users.get(userId);
    if (known === undefined) return mockRejected(400);
    known.active = true;
    return mockSuccess({ result: "success" });
  }

  /** What `manage.py change_password` and `change_user_email` do, as the fake runtime recorded them. */
  private applyCommands(): void {
    for (const [command, ...args] of this.commands()) {
      if (command === "change_password") {
        const [, email = "", stdin = ""] = args;
        const [first, second] = stdin.split("\n");
        if (first !== undefined && first === second) this.userPasswords.set(email, first);
      } else if (command === "change_user_email") {
        const [, from = "", to = ""] = args;
        for (const u of this.users.values()) if (u.email.toLowerCase() === from.toLowerCase()) u.email = to;
      }
    }
  }

  private async setAvatar(request: Request): Promise<Response> {
    const rejected = mockCheckRequest(request.headers, true);
    if (rejected !== null) return rejected;
    const contentType = request.headers.get("content-type");
    let body: Buffer;
    try {
      body = Buffer.from(await request.arrayBuffer());
    } catch {
      return mockRejected(400);
    }
    const valid =
      contentType !== null &&
      contentType.startsWith("multipart/form-data") &&
      body.includes('filename="avatar.png"') &&
      body.includes("mock png bytes");
    if (!valid) return mockRejected(400);
    this.avatarSet = true;
    return mockSuccess({ result: "success", avatar_url: "/user_avatars/mock/avatar.png" });
  }

  private sendMessage(headers: Headers, fields: Fields): Response {
    const rejected = mockCheckRequest(headers, true);
    if (rejected !== null) return rejected;
    const contentType = headers.get("content-type");
    const contentLength = headers.get("content-length");
    if (
      fields.size === 0 ||
      contentType === null ||
      !contentType.startsWith("application/x-www-form-urlencoded") ||
      contentLength === null ||
      !/^\+?\d+$/.test(contentLength)
    ) {
      return mockRejected(400);
    }
    this.messages.push(Object.fromEntries(fields));
    return mockSuccess({ result: "success", id: 1 });
  }

  private listMessages(headers: Headers, query: URLSearchParams): Response {
    const rejected = mockCheckRequest(headers, true);
    if (rejected !== null) return rejected;
    if (!query.has("anchor")) return mockRejected(400);
    return mockSuccess({ result: "success", messages: [...this.messages] });
  }
}

/** axum's `Form<HashMap<String, String>>`: a form body, or a 415 rejection for another content type. */
async function withForm(request: Request, handler: (fields: Fields) => Response): Promise<Response> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    return new Response("Form requests must have `Content-Type: application/x-www-form-urlencoded`", {
      status: 415,
    });
  }
  const fields: Fields = new Map(new URLSearchParams(await request.text()));
  return handler(fields);
}

function mockSuccess(value: object): Response {
  return Response.json(value);
}

function mockRejected(status: number): Response {
  return Response.json({ result: "error", msg: "mock rejected request" }, { status });
}

function mockHostIsValid(headers: Headers): boolean {
  return headers.get("host") === "chat.example.test:7444";
}

function mockHasValidAuth(headers: Headers): boolean {
  return headers.get("authorization")?.startsWith("Basic ") ?? false;
}

function mockCheckRequest(headers: Headers, authRequired: boolean): Response | null {
  if (!mockHostIsValid(headers)) return mockRejected(400);
  if (authRequired && !mockHasValidAuth(headers)) return mockRejected(401);
  return null;
}

function mockServerSettings(headers: Headers): Response {
  return mockCheckRequest(headers, false) ?? mockSuccess({ result: "success", realm_name: "Mock Realm" });
}

function mockUserMe(headers: Headers): Response {
  return (
    mockCheckRequest(headers, true) ??
    mockSuccess({ result: "success", email: "mock@example.test", avatar_url: "/user_avatars/mock/avatar.png" })
  );
}

async function mockJsonRequest(request: Request): Promise<Response> {
  const rejected = mockCheckRequest(request.headers, true);
  if (rejected !== null) return rejected;
  if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) return mockRejected(400);
  let value: unknown;
  try {
    value = JSON.parse(await request.text());
  } catch {
    return mockRejected(400);
  }
  if (value !== "unchanged") return mockRejected(400);
  return mockSuccess({ result: "success", received: value });
}

function mockRawRedirect(headers: Headers): Response {
  return (
    mockCheckRequest(headers, true) ??
    new Response(null, {
      status: 200,
      headers: { location: "https://chat.example.test:7444/user_avatars/mock/avatar.png" },
    })
  );
}

function mockBooting(): Response {
  return new Response("<html>502 Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } });
}

function mockZulipError(headers: Headers): Response {
  return mockCheckRequest(headers, true) ?? mockSuccess({ result: "error", msg: "mock failure" });
}

function mockStreams(headers: Headers): Response {
  return (
    mockCheckRequest(headers, true) ??
    mockSuccess({ result: "success", streams: [{ name: "general", stream_id: 1 }] })
  );
}

function mockEvents(headers: Headers, query: URLSearchParams): Response {
  const rejected = mockCheckRequest(headers, true);
  if (rejected !== null) return rejected;
  if (query.get("foo") !== "bar") return mockRejected(400);
  return mockSuccess({ result: "success", events: [] });
}

function cookieResponse(): Response {
  const headers = new Headers({ "content-type": "application/json" });
  for (const cookie of MOCK_COOKIES) headers.append("set-cookie", cookie);
  return new Response('{"result":"success"}', { status: 200, headers });
}

function mockCookies(headers: Headers): Response {
  return mockCheckRequest(headers, true) ?? cookieResponse();
}

function mockMedia(path: string, headers: Headers): Response {
  const rejected = mockCheckRequest(headers, true);
  if (rejected !== null) return rejected;
  if (path === "redirect") {
    return new Response(null, {
      status: 200,
      headers: { location: "https://chat.example.test:7444/user_uploads/renamed.png" },
    });
  }
  if (path === "cookies") return cookieResponse();
  return new Response("mock image", { status: 200, headers: { "content-type": "image/png" } });
}
