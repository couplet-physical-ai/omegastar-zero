// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import "./test-support.ts";

import { describe, expect, test } from "bun:test";

import { HttpClient, OmzError } from "../../core/index.ts";
import type { UpdateBody } from "./documents.ts";
import { type Document, type FieldInput, type Person, type RecipientInput, document } from "./model.ts";

const { counts, engineFields, meta, number, planRecipients, unsendable, updateBodyDefault } = await import("./documents.ts");
const { Caller } = await import("./api.ts");
const { Documenso } = await import("./documenso.ts");

function input(id: string | null, email: string): RecipientInput {
  return { id, name: "N", email, role: "signer", order: null };
}

function body(change: Partial<UpdateBody>): UpdateBody {
  return { ...updateBodyDefault(), ...change };
}

function field(recipientId: string | null, email: string | null): FieldInput {
  return {
    id: null,
    recipient_id: recipientId,
    recipient_email: email,
    type: "signature",
    page: 1n,
    x: 10.0,
    y: 10.0,
    width: 20.0,
    height: 5.0,
    required: null,
    label: null,
    placeholder: null,
    options: [],
  };
}

function doc(fields: unknown): Document {
  const owner: Person = { person_id: null, name: "A", email: "a@example.com" };
  return document(
    {
      id: 1,
      status: "DRAFT",
      recipients: [
        { id: 1, name: "Bob", email: "b@example.net", role: "SIGNER" },
        { id: 2, name: "Cy", email: "c@example.net", role: "VIEWER" },
      ],
      fields,
    },
    owner,
    null,
  );
}

function message(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected an error");
}

describe("documents", () => {
  test("recipients are updated, added and removed by id", () => {
    const current = [
      { id: 1, email: "a@example.com" },
      { id: 2, email: "b@example.com" },
    ];
    const [updates, adds, removed] = planRecipients(current, [
      input("2", "b2@example.com"),
      input(null, "c@example.com"),
    ]);
    expect(updates.length).toBe(1);
    expect(updates[0]?.id).toBe(2);
    expect(updates[0]?.email).toBe("b2@example.com");
    expect(adds.length).toBe(1);
    expect(adds[0]?.signingOrder).toBe(2);
    expect(removed).toEqual([1]);
    const [, unknown] = planRecipients(current, [input("99", "d@example.com")]);
    // an unknown id is a new recipient
    expect(unknown.length).toBe(1);
  });

  test("fields find their recipient by id or email", () => {
    const recipients = [
      { id: 4, email: "Bob@Example.net", role: "SIGNER" },
      { id: 5, email: "cc@example.net", role: "CC" },
    ];
    const fields = engineFields(recipients, [field("4", null), field(null, "bob@example.net")]) as Array<
      Record<string, unknown>
    >;
    expect(fields[0]?.recipientId).toBe(4);
    expect(fields[1]?.recipientId).toBe(4);
    const nobody = message(() => engineFields(recipients, [field("9", null)]));
    expect(nobody).toContain("fields[0].recipient_id");
    // cc fills nothing
    expect(() => engineFields(recipients, [field("5", null)])).toThrow();
  });

  test("settings become the engine's meta", () => {
    const m = meta(
      body({
        subject: "Please sign",
        signing_order: "sequential",
        distribution: "email",
        redirect_url: "https://example.com/thanks",
        remind_every_days: 3,
      }),
    ) as Record<string, any>;
    expect(m.subject).toBe("Please sign");
    expect(m.signingOrder).toBe("SEQUENTIAL");
    expect(m.distributionMethod).toBe("EMAIL");
    expect(m.reminderSettings.repeatEvery.amount).toBe(3);
    const off = meta(body({ remind_every_days: 0 })) as Record<string, any>;
    expect(off.reminderSettings.sendAfter.disabled).toBe(true);
    expect(() => meta(body({ redirect_url: "javascript:x" }))).toThrow();
    expect(meta(updateBodyDefault())).toEqual({});
    // serde_json's map writes its keys sorted
    expect(JSON.stringify(m)).toBe(
      '{"distributionMethod":"EMAIL","redirectUrl":"https://example.com/thanks",' +
        '"reminderSettings":{"repeatEvery":{"amount":3,"unit":"day"},"sendAfter":{"amount":3,"unit":"day"}},' +
        '"signingOrder":"SEQUENTIAL","subject":"Please sign"}',
    );
  });

  test("a draft goes out only with a field for every signer", () => {
    expect(unsendable(doc([]))).toBe("place at least one field for Bob");
    const ready = doc([{ id: 9, recipientId: 1, type: "SIGNATURE", page: 1 }]);
    expect(ready.status).toBe("draft");
    expect(unsendable(ready)).toBeNull();
    const empty = document({ id: 1, status: "DRAFT" }, ready.sender, null);
    expect(unsendable(empty)).toBe("add at least one recipient");
  });

  test("ids are positive numbers", () => {
    expect(number("42")).toBe(42);
    expect(() => number("0")).toThrow();
    expect(() => number("abc")).toThrow();
  });
});

/** An engine whose count for each status takes `delay` ms, and answers `fail` with that status code. */
function countingEngine(delay: Record<string, number>, fail: Record<string, number>) {
  let running = 0;
  let most = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      running += 1;
      most = Math.max(most, running);
      const status = new URL(request.url).searchParams.get("status") ?? "";
      await new Promise((resolve) => setTimeout(resolve, delay[status] ?? 0));
      running -= 1;
      const code = fail[status];
      if (code !== undefined) return new Response(`${status} failed`, { status: code });
      return Response.json({ count: status.length });
    },
  });
  const who = new Caller({
    person: "0190b7a2-6c4e-7a00-8000-0000000000a1",
    account: {} as never,
    engine: new Documenso(new HttpClient({}), `http://127.0.0.1:${server.port}`, "tok"),
    publicUrl: null,
  });
  return { server, who, most: () => most };
}

describe("counts", () => {
  test("the five statuses are counted at once and keyed in sorted order", async () => {
    const delay = { DRAFT: 40, PENDING: 30, COMPLETED: 20, REJECTED: 10, CANCELLED: 0 };
    const engine = countingEngine(delay, {});
    try {
      const found = await counts(engine.who);
      expect(Object.keys(found)).toEqual(["completed", "declined", "draft", "pending", "voided"]);
      expect(found).toEqual({ completed: 9, declined: 8, draft: 5, pending: 7, voided: 9 });
      expect(engine.most()).toBe(5);
    } finally {
      engine.server.stop(true);
    }
  });

  test("the first failing status in order gives the error, as when they were counted one by one", async () => {
    const engine = countingEngine({ PENDING: 40 }, { PENDING: 500, REJECTED: 409 });
    try {
      const error = await counts(engine.who).then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(OmzError);
      expect((error as OmzError).message).toBe("the signing engine answered 500: PENDING failed");
    } finally {
      engine.server.stop(true);
    }
  });
});
