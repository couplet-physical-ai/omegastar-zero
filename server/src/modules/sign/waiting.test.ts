// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import { personApp } from "./test-support.ts";

import { describe, expect, test } from "bun:test";

import type { AppState } from "../../core/index.ts";
import { type Person, document } from "./model.ts";

const { waitingIn } = await import("./documents.ts");
const { openapi } = await import("./openapi.ts");

const SENDER: Person = { person_id: "0190b7a2-6c4e-7a00-8000-0000000000a1", name: "Ada", email: "ada@example.com" };
const PUBLIC = "https://sign.example.org";

function sent(status: string, signing: string): unknown {
  return {
    id: 7,
    title: "v03apps- NDA",
    status,
    updatedAt: "2026-12-20T06:00:00Z",
    recipients: [
      { id: 11, name: "Member", email: "Seed.Member@Example.com", role: "SIGNER", token: "tok-member", signingStatus: signing },
      { id: 12, name: "Other", email: "other@example.net", role: "SIGNER", token: "tok-other", signingStatus: "NOT_SIGNED" },
    ],
  };
}

describe("sign.waiting_list", () => {
  test("a recipient sees their pending document with their own signing link, matched by email in any case", () => {
    const rows = waitingIn(document(sent("PENDING", "NOT_SIGNED"), SENDER, PUBLIC), "seed.member@example.com");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.document_id).toBe("7");
    expect(rows[0]?.title).toBe("v03apps- NDA");
    expect(rows[0]?.recipient_id).toBe("11");
    expect(rows[0]?.url).toBe(`${PUBLIC}/sign/tok-member`);
    expect(rows[0]?.sender.email).toBe("ada@example.com");
  });

  test("a person who is no recipient sees nothing", () => {
    expect(waitingIn(document(sent("PENDING", "NOT_SIGNED"), SENDER, PUBLIC), "nobody@example.com")).toEqual([]);
    expect(waitingIn(document(sent("PENDING", "NOT_SIGNED"), SENDER, PUBLIC), "")).toEqual([]);
  });

  test("a signed, declined, draft or finished document no longer waits", () => {
    expect(waitingIn(document(sent("PENDING", "SIGNED"), SENDER, PUBLIC), "seed.member@example.com")).toEqual([]);
    expect(waitingIn(document(sent("PENDING", "REJECTED"), SENDER, PUBLIC), "seed.member@example.com")).toEqual([]);
    expect(waitingIn(document(sent("DRAFT", "NOT_SIGNED"), SENDER, PUBLIC), "seed.member@example.com")).toEqual([]);
    expect(waitingIn(document(sent("COMPLETED", "SIGNED"), SENDER, PUBLIC), "seed.member@example.com")).toEqual([]);
  });

  test("the route is in the OpenAPI document as sign.waiting_list, so it is an MCP tool and a CLI command", () => {
    const doc = openapi() as unknown as { paths: Record<string, { get?: { operationId?: string } }> };
    expect(doc.paths["/api/v1/sign/waiting"]?.get?.operationId).toBe("sign.waiting_list");
  });
});

// Three more senders after Ada, in `person_id` order, each with their own token.
const SENDERS = [
  { id: "0190b7a2-6c4e-7a00-8000-0000000000b1", name: "Bea", email: "bea@example.com", token: "tok-b1" },
  { id: "0190b7a2-6c4e-7a00-8000-0000000000b2", name: "Cal", email: "cal@example.com", token: "tok-b2" },
  { id: "0190b7a2-6c4e-7a00-8000-0000000000b3", name: "Dot", email: "dot@example.com", token: "tok-b3" },
];

/** A pending document of one sender where Ada still has to sign, all sent at the same moment. */
function pending(id: number, forAda: boolean): Record<string, unknown> {
  const ada = { id: id * 10, name: "Ada", email: "ada@example.com", role: "SIGNER", token: `tok-${id}`, signingStatus: "NOT_SIGNED" };
  const other = { id: id * 10 + 1, name: "Other", email: "other@example.net", role: "SIGNER", token: `tok-o${id}`, signingStatus: "NOT_SIGNED" };
  return {
    id,
    title: `Doc ${id}`,
    status: "PENDING",
    updatedAt: "2026-12-20T06:00:00Z",
    recipients: forAda ? [ada, other] : [other],
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("sign.waiting_list across senders", () => {
  test.skipIf(process.env.OMZ_TEST_DATABASE_URL === undefined)(
    "keeps sender, page and document order when senders answer out of order, and a webhook clears the kept answer",
    async () => {
      // Each sender's pages of pending documents. Bea is the slowest and answers last.
      const pages: Record<string, Record<string, unknown>[][]> = {
        api_tok: [[]],
        "tok-b1": [[pending(101, true), pending(102, false)], [pending(103, true)]],
        "tok-b2": [[pending(201, true)]],
        "tok-b3": [[pending(301, true), pending(302, true)]],
      };
      const delay: Record<string, number> = { api_tok: 5, "tok-b1": 60, "tok-b2": 0, "tok-b3": 25 };
      let failing = false;
      let running = 0;
      let most = 0;
      let calls = 0;
      const engine = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          calls += 1;
          running += 1;
          most = Math.max(most, running);
          try {
            const token = (request.headers.get("authorization") ?? "").replace("Bearer ", "");
            const url = new URL(request.url);
            await sleep(delay[token] ?? 0);
            if (failing && token === "tok-b1") return new Response("boom", { status: 500 });
            if (failing && token === "tok-b3") return new Response("busy", { status: 409 });
            const list = pages[token] ?? [[]];
            if (url.pathname === "/api/v2/document") {
              const page = Number(url.searchParams.get("page"));
              return Response.json({ data: list[page - 1] ?? [], totalPages: list.length });
            }
            const id = Number(url.pathname.split("/").at(-1));
            const found = list.flat().find((doc) => doc["id"] === id);
            return found === undefined ? new Response("{}", { status: 404 }) : Response.json(found);
          } finally {
            running -= 1;
          }
        },
      });
      const signed = await personApp(`127.0.0.1:${engine.port}`);
      try {
        expect(signed).not.toBeNull();
        if (signed === null) return;
        const { state, app } = signed;
        const sql = state.db().sql;
        const { putSecret } = (await import("../services/index.ts")) as {
          putSecret: (app: AppState, module: string, name: string, value: string) => Promise<void>;
        };
        const { secretName } = await import("./people.ts");
        for (const [index, sender] of SENDERS.entries()) {
          await sql.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [sender.id, sender.email, sender.name]);
          await sql.unsafe(
            "INSERT INTO omz.sign_people (person_id, engine_user, engine_team, email, active) VALUES ($1, $2, $2, $3, true)",
            [sender.id, index + 2, sender.email],
          );
          await putSecret(state, "sign", secretName(sender.id), sender.token);
        }
        await putSecret(state, "sign", "HOOK_SECRET", "s3cret");
        const waiting = async (): Promise<[number, { items?: { document_id: string; sender: Person; url: string }[]; error?: { code: string; message: string } }]> => {
          const res = await app.request("/api/v1/sign/waiting");
          return [res.status, (await res.json()) as never];
        };

        // Bea's error wins over Dot's, though Dot fails first: a loop over senders reaches Bea first.
        failing = true;
        const [failed, refused] = await waiting();
        expect(failed).toBe(502);
        expect(refused.error?.code).toBe("sign_engine");
        expect(refused.error?.message).toBe("the signing engine answered 500: boom");
        failing = false;

        const [status, body] = await waiting();
        expect(status).toBe(200);
        expect(body.items?.map((item) => item.document_id)).toEqual(["101", "103", "201", "301", "302"]);
        const bySender = [0, 0, 1, 2, 2].map((index) => SENDERS[index]?.id ?? "");
        expect(body.items?.map((item) => item.sender.person_id)).toEqual(bySender);
        expect(body.items?.[0]?.url).toBe("https://sign.example.com/sign/tok-101");
        expect(most).toBeGreaterThan(1);

        // A repeat within 30 s reuses the answer: the engine is not asked again.
        pages["tok-b2"] = [[pending(201, true), pending(202, true)]];
        const before = calls;
        expect(await waiting()).toEqual([status, body]);
        expect(calls).toBe(before);

        // Any authentic webhook forgets it, even one about a document of nobody here.
        const hook = await app.request("/api/v1/sign/hooks", {
          method: "POST",
          headers: { "x-documenso-secret": "s3cret", "content-type": "application/json" },
          body: JSON.stringify({ event: "DOCUMENT_SIGNED", payload: { id: 999, teamId: 999 } }),
        });
        expect(hook.status).toBe(200);
        const [, fresh] = await waiting();
        expect(fresh.items?.map((item) => item.document_id)).toEqual(["101", "103", "201", "202", "301", "302"]);
        expect(calls).toBeGreaterThan(before);
      } finally {
        engine.stop(true);
        await signed?.close();
      }
    },
    // A new database and four senders take a while on a busy machine.
    30_000,
  );
});

describe("sign.info's kept counts", () => {
  test("a person's counts are reused for 30 s under the same engine, and any document change forgets them", async () => {
    const { forgetWaiting, keepCounts, keptCounts, waitingGeneration } = await import("./waiting.ts");
    const counts = { DRAFT: 1, PENDING: 2 };
    const since = waitingGeneration();
    keepCounts("p1", "engine-a", since, counts, 1_000);
    expect(keptCounts("p1", "engine-a", 1_000 + 29_999)).toEqual(counts);
    expect(keptCounts("p1", "engine-a", 1_000 + 30_000)).toBeNull();
    expect(keptCounts("p1", "engine-b", 1_001)).toBeNull();
    expect(keptCounts("p2", "engine-a", 1_001)).toBeNull();
    forgetWaiting();
    expect(keptCounts("p1", "engine-a", 1_001)).toBeNull();
    // Counts read across a change are not kept.
    const before = waitingGeneration();
    forgetWaiting();
    keepCounts("p1", "engine-a", before, counts, 2_000);
    expect(keptCounts("p1", "engine-a", 2_001)).toBeNull();
  });
});
