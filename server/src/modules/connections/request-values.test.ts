// Request values follow Rust normalization. `Uuid` accepts forms supported by `Uuid::parse_str` and returns lowercase hyphenated ids.
// `DateTime<Utc>` accepts RFC 3339 offsets and returns the UTC instant. Wire precision is nanoseconds; sqlx truncates stored values to microseconds.
//
// Missing `Option` keys become `None`. The schemas have no zod transforms because core's serde layer does not run them.
// Core's `uuid()` and `datetime()` produce canonical values, and handlers read options with `?? null`.

import { describe, expect, test } from "bun:test";

import { Actor, Db, deserializeJson, newId } from "../../core/index.ts";
import { moduleApp, TempDb, testState } from "../../core/testing.ts";
import { cacheGroupsForTest } from "./access.ts";
import { spec } from "./index.ts";
import { ApprovalInput, ApproverSet, GrantInput } from "./types.ts";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const UPPER = "0190F0E8-7C4B-7D2E-9A6B-3F1C2D4E5F60";
const LOWER = "0190f0e8-7c4b-7d2e-9a6b-3f1c2d4e5f60";

describe("request values", () => {
  test("grant_input_reads_uuids_and_times_as_their_canonical_values", () => {
    const input = deserializeJson(
      bytes(
        `{"connection_slug":"files","target_kind":"person","target_id":"${UPPER}","level":"read","expires_at":"2030-01-01T12:00:00.5+02:00"}`,
      ),
      GrantInput,
    );
    expect(input.expires_at).toBe("2030-01-01T10:00:00.500Z");
    expect(input.target_id).toBe(LOWER);
    const braced = deserializeJson(
      bytes(`{"connection_slug":"f","target_kind":"group","target_id":"{${UPPER}}","level":"write"}`),
      GrantInput,
    );
    expect(braced.target_id).toBe(LOWER);
    expect(braced.expires_at ?? null).toBeNull();
  });

  test("approval_input_reads_an_offset_time_in_utc", () => {
    const input = deserializeJson(bytes('{"expires_at":"2030-06-01T00:30:00-01:30"}'), ApprovalInput);
    expect(input.expires_at).toBe("2030-06-01T02:00:00Z");
    expect(input.level ?? null).toBeNull();
  });

  test("approver_set_reads_every_uuid_form_as_hyphenated_lower_case", () => {
    const simple = UPPER.replaceAll("-", "");
    const set = deserializeJson(bytes(`{"people":["${UPPER}","urn:uuid:${UPPER}"],"groups":["${simple}"]}`), ApproverSet);
    expect(set.people).toEqual([LOWER, LOWER]);
    expect(set.groups).toEqual([LOWER]);
  });

  test("postgres_missing_option_keys_are_none", async () => {
    await withConnection(async (h) => {
      // Missing `auth_parameter` is `None` and is stored as NULL; `withConnection` confirms it.
      // Missing `expires_at` is `null` in both the response and audit data.
      const forever = await h.send(
        "POST",
        "/api/v1/connections/grants",
        '{"connection_slug":"files","target_kind":"group","target_id":"0190f0e8-7c4b-7d2e-9a6b-000000000001","level":"write"}',
      );
      expect(forever.status).toBe(201);
      expect(((await forever.json()) as Json).expires_at).toBeNull();
      expect(await h.auditData("connections.grant.create")).toEqual([
        {
          connection: "files",
          expires_at: null,
          level: "write",
          target_id: "0190f0e8-7c4b-7d2e-9a6b-000000000001",
          target_kind: "group",
        },
      ]);
      // An approval without `level` or `expires_at`: the stored level, no expiry.
      const requestId = await h.request("read");
      const approved = await h.send("POST", `/api/v1/connections/requests/${requestId}/approve`, "{}");
      expect(approved.status).toBe(200);
      expect(await h.auditData("connections.request.approve")).toEqual([
        { expires_at: null, grant_id: expect.any(String), level: "read" },
      ]);
    });
  });

  test("postgres_approvers_answer_and_audit_hyphenated_lower_case_ids", async () => {
    await withConnection(async (h) => {
      const approvers = await h.send("PUT", "/api/v1/connections/files/approvers", `{"people":["${UPPER}"],"groups":[]}`);
      expect(approvers.status).toBe(200);
      expect(((await approvers.json()) as Json).items).toEqual([{ target_kind: "person", target_id: LOWER }]);
      expect(await h.auditData("connections.approvers.set")).toEqual([{ groups: [], people: [LOWER] }]);
    });
  });

  test("postgres_grant_times_are_truncated_where_stored_and_exact_in_the_audit", async () => {
    await withConnection(async (h) => {
      // sqlx truncates this offset timestamp to microseconds. PostgreSQL alone would round it up.
      // The audit retains chrono's nanosecond text.
      const grant = await h.send(
        "POST",
        "/api/v1/connections/grants",
        `{"connection_slug":"files","target_kind":"person","target_id":"${LOWER}","level":"read","expires_at":"2030-01-01T12:00:00.1234567+02:00"}`,
      );
      expect(grant.status).toBe(201);
      expect(((await grant.json()) as Json).expires_at).toBe("2030-01-01T10:00:00.123456Z");
      const [data] = await h.auditData("connections.grant.create");
      expect(data.expires_at).toBe("2030-01-01T10:00:00.123456700Z");
    });
  });

  test("postgres_grant_audits_the_target_id_as_uuid_displays_it", async () => {
    await withConnection(async (h) => {
      const grant = await h.send(
        "POST",
        "/api/v1/connections/grants",
        `{"connection_slug":"files","target_kind":"person","target_id":"${UPPER}","level":"read"}`,
      );
      expect(grant.status).toBe(201);
      expect(((await grant.json()) as Json).target_id).toBe(LOWER);
      const [data] = await h.auditData("connections.grant.create");
      expect(data.target_id).toBe(LOWER);
    });
  });

  test("postgres_approval_takes_an_offset_time_in_utc", async () => {
    await withConnection(async (h) => {
      const requestId = await h.request("write");
      const approved = await h.send(
        "POST",
        `/api/v1/connections/requests/${requestId}/approve`,
        '{"expires_at":"2030-01-02T00:00:00-05:00"}',
      );
      expect(approved.status).toBe(200);
      const [approval] = await h.auditData("connections.request.approve");
      expect(approval.level).toBe("write");
      expect(approval.expires_at).toBe("2030-01-02T05:00:00Z");
      const grants = await h.state.db().sql.unsafe("SELECT expires_at FROM omz.connections_grants");
      expect((grants[0] as Json).expires_at).toBe("2030-01-02T05:00:00Z");
    });
  });
});

interface Harness {
  state: ReturnType<typeof testState>;
  send(method: string, uri: string, body: string): Promise<Response>;
  auditData(action: string): Promise<Json[]>;
  /** A pending request of a new person for `files` at `level`; its id. */
  request(level: string): Promise<string>;
}

/** A database with the `files` service (made without `auth_parameter`), the requests made by an admin. */
async function withConnection(run: (h: Harness) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const adminId = newId();
  await cacheGroupsForTest(adminId, []);
  const admin = Actor.user({ id: adminId, email: `${adminId}@example.test`, roles: ["admin"] });
  let current = admin;
  const state = testState([spec()], { authenticator: () => Promise.resolve(current) });
  await state.attachDb(await Db.connect(temp.url));
  const app = moduleApp(state, [spec()]);
  const send = (method: string, uri: string, body: string): Promise<Response> =>
    Promise.resolve(app.request(uri, { method, headers: { "content-type": "application/json" }, body }));
  const h: Harness = {
    state,
    send,
    auditData: async (action) =>
      (await state.db().sql.unsafe("SELECT data FROM omz.audit_log WHERE action = $1 ORDER BY at, id", [action])).map(
        (row) => (row as Json).data,
      ),
    request: async (level) => {
      const requesterId = newId();
      await cacheGroupsForTest(requesterId, []);
      current = Actor.user({ id: requesterId, email: `${requesterId}@example.test`, roles: ["connections:read"] });
      try {
        const asked = await send("POST", "/api/v1/connections/requests", `{"connection_slug":"files","level":"${level}","reason":"Reports"}`);
        expect(asked.status).toBe(201);
        return ((await asked.json()) as Json).id as string;
      } finally {
        current = admin;
      }
    },
  };
  try {
    const created = await send(
      "POST",
      "/api/v1/connections",
      '{"name":"Files","slug":"files","description":"Shared files","base_url":"https://files.example.test","auth_kind":"none"}',
    );
    expect(created.status).toBe(201);
    expect(((await created.json()) as Json).auth_parameter).toBeNull();
    await run(h);
  } finally {
    await state.db().close();
    await temp.drop();
  }
}
