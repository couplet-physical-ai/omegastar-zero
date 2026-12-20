import { describe, expect, test } from "bun:test";

import { deserializeJsonText, jsonText } from "../../core/index.ts";

import {
  type FieldInput,
  type FieldType,
  type JsonValue,
  type Person,
  type RecipientInput,
  FieldInputSchema,
  RecipientInputSchema,
  audit,
  checkRecipients,
  document,
  documentStatusEngine,
  documentStatusOf,
  engineField,
  engineRecipients,
  publicLink,
  signingUrl,
  summary,
  template,
} from "./model.ts";

/// What serde_json writes for a value.
const wire = (value: unknown) => jsonText(value);

function owner(): Person {
  return { person_id: null, name: "Ada Lovelace", email: "ada@example.com" };
}

function engineDocument(status: string, order: string): JsonValue {
  return {
    id: 7,
    title: "Mutual NDA",
    status,
    source: "DOCUMENT",
    templateId: null,
    createdAt: "2026-12-16T10:00:00.000Z",
    updatedAt: "2026-12-16T11:00:00.000Z",
    completedAt: null,
    documentMeta: { signingOrder: order, distributionMethod: "NONE", subject: null, message: "hi" },
    user: { id: 3, name: "Ada Lovelace", email: "ada@example.com" },
    recipients: [
      {
        id: 2,
        name: "Cy",
        email: "cy@example.net",
        role: "APPROVER",
        signingOrder: 2,
        signingStatus: "NOT_SIGNED",
        readStatus: "NOT_OPENED",
        token: "tok-cy",
      },
      {
        id: 1,
        name: "Bob",
        email: "bob@example.net",
        role: "SIGNER",
        signingOrder: 1,
        signingStatus: "NOT_SIGNED",
        readStatus: "OPENED",
        token: "tok-bob",
      },
      {
        id: 3,
        name: "Dee",
        email: "dee@example.net",
        role: "CC",
        signingOrder: 3,
        signingStatus: "NOT_SIGNED",
        readStatus: "NOT_OPENED",
        token: "tok-dee",
      },
    ],
    fields: [
      {
        id: 11,
        recipientId: 1,
        type: "CHECKBOX",
        page: 2,
        positionX: "15.5",
        positionY: 76,
        width: "30",
        height: "6",
        inserted: true,
        customText: "I agree",
        fieldMeta: {
          type: "checkbox",
          required: false,
          label: "Terms",
          values: [{ id: 1, checked: true, value: "I agree" }],
        },
      },
    ],
  };
}

function input(kind: FieldType): FieldInput {
  return {
    id: null,
    recipient_id: "1",
    recipient_email: null,
    type: kind,
    page: 1n,
    x: 10,
    y: 20,
    width: 30,
    height: 5,
    required: null,
    label: "Choose",
    placeholder: null,
    options: ["A", " ", "B"],
  };
}

function message(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected an error");
}

function recipientAt(email: string): RecipientInput {
  return { id: null, name: "N", email, role: "signer", order: null };
}

// `serde_json::from_value` as the Rust test reads them: the parsed value, or `REFUSED` (the wording is not pinned).
const REFUSED = Symbol("refused");
const read = (schema: Parameters<typeof deserializeJsonText>[1], value: unknown): unknown => {
  try {
    return deserializeJsonText(JSON.stringify(value), schema);
  } catch {
    return REFUSED;
  }
};

describe("model", () => {
  test("a sequential document shows who waits and their links", () => {
    const doc = document(engineDocument("PENDING", "SEQUENTIAL"), owner(), "https://sign.example.com/");
    expect(doc.id).toBe("7");
    expect(doc.status).toBe("pending");
    expect(doc.recipients.map((r) => r.name)).toEqual(["Bob", "Cy", "Dee"]);
    expect(doc.recipients.map((r) => r.status)).toEqual(["viewed", "waiting", "waiting"]);
    expect(doc.recipients[0]?.signing_url).toBe("https://sign.example.com/sign/tok-bob");
    // a copy gets no link
    expect(doc.recipients[2]?.signing_url).toBeNull();
    expect(doc.message).toBe("hi");
    const field = doc.fields[0];
    if (field === undefined) throw new Error("no field");
    expect(field.type).toBe("checkbox");
    expect([field.page, wire(field.x), wire(field.y)]).toEqual([2, "15.5", "76.0"]);
    expect(field.options).toEqual(["I agree"]);
    expect(field.value).toBe("I agree");
    expect(field.required).toBe(false);
    expect(field.label).toBe("Terms");
  });

  test("drafts have no links and parallel documents nobody waiting", () => {
    const draft = document(engineDocument("DRAFT", "PARALLEL"), owner(), "https://s");
    expect(draft.recipients.every((r) => r.signing_url === null)).toBe(true);
    expect(draft.recipients.every((r) => r.status === "draft")).toBe(true);
    const sent = summary(engineDocument("PENDING", "PARALLEL"), owner());
    expect(sent.recipients.filter((r) => r.role !== "cc").every((r) => r.status !== "waiting")).toBe(true);
    expect(sent.source).toBe("upload");
    expect(sent.sender.email).toBe("ada@example.com");
    for (const [engine, status] of [
      ["COMPLETED", "completed"],
      ["REJECTED", "declined"],
      ["CANCELLED", "voided"],
    ] as const) {
      expect(documentStatusOf(engine)).toBe(status);
      expect(documentStatusEngine(status)).toBe(engine);
    }
    expect(signingUrl(null, "t")).toBeNull();
    expect(signingUrl("https://a", "")).toBeNull();
  });

  test("templates carry their public link", () => {
    const value: JsonValue = {
      id: 4,
      title: "Volunteer form",
      templateMeta: { signingOrder: "SEQUENTIAL" },
      directLink: { token: "dl1", enabled: true, directTemplateRecipientId: 9 },
      recipients: [{ id: 9, name: "", email: "", role: "SIGNER", signingOrder: 1 }],
      fields: [],
    };
    const t = template(value, "https://sign.example.com");
    const link = t.public_link;
    if (link === null) throw new Error("no public link");
    expect(link.url).toBe("https://sign.example.com/d/dl1");
    expect(link.enabled).toBe(true);
    expect(link.recipient_id).toBe("9");
    expect(t.recipients[0]?.role).toBe("signer");
    expect(publicLink({ directLink: null }, null)).toBeNull();
  });

  test("audit entries read as sentences", () => {
    const entry = audit(
      {
        type: "DOCUMENT_RECIPIENT_COMPLETED",
        createdAt: "t",
        name: "Bob",
        email: "bob@example.net",
        ipAddress: "203.0.113.9",
        data: { recipientName: "Bob Ray" },
      },
      owner(),
    );
    expect(entry.summary).toBe("Bob Ray completed their part");
    expect(entry.ip).toBe("203.0.113.9");
    const other = audit({ type: "SOMETHING_NEW", createdAt: "t" }, owner());
    expect(other.summary).toBe("Someone: something new");
    const created = audit({ type: "DOCUMENT_CREATED", createdAt: "t", userId: 3, name: null }, owner());
    expect(created.summary).toBe("Ada Lovelace created the document");
  });

  test("fields go to the engine with their choices and are checked", () => {
    const radio = engineField(input("radio"), 5, 0) as Record<string, JsonValue>;
    const radioMeta = radio.fieldMeta as Record<string, JsonValue>;
    expect(radio.type).toBe("RADIO");
    expect(radio.recipientId).toBe(5);
    expect((radioMeta.values as Array<Record<string, JsonValue>>)[1]?.value).toBe("B");
    expect(radioMeta.required).toBe(true);
    const dropdown = engineField(input("dropdown"), 5, 0) as Record<string, JsonValue>;
    expect((dropdown.fieldMeta as Record<string, JsonValue>).values).toEqual([{ value: "A" }, { value: "B" }]);
    const empty = { ...input("checkbox"), options: [] };
    expect(message(() => engineField(empty, 5, 3))).toContain("fields[3].options");
    const off = { ...input("signature"), x: 90 };
    expect(message(() => engineField(off, 5, 0))).toContain("edge");
    const zero = { ...input("text"), height: 0 };
    expect(() => engineField(zero, 5, 0)).toThrow();
    const page = { ...input("date"), page: 0n };
    expect(() => engineField(page, 5, 0)).toThrow();
  });

  test("recipients are checked and numbered", () => {
    expect(() => checkRecipients([recipientAt("a@example.com"), recipientAt("b@example.com")])).not.toThrow();
    expect(() => checkRecipients([recipientAt("a@example.com"), recipientAt("A@example.com")])).toThrow();
    expect(() => checkRecipients([recipientAt("nope")])).toThrow();
    const engine = engineRecipients([recipientAt("a@example.com"), recipientAt("b@example.com")]) as Array<Record<string, JsonValue>>;
    expect(engine[1]?.signingOrder).toBe(2);
    expect(engine[0]?.role).toBe("SIGNER");
  });

  test("white space is the built-in trim's: U+FEFF is trimmed, U+0085 kept (EDGE: Rust's str::trim did the reverse)", () => {
    const [bom] = engineRecipients([recipientAt("\ufeffa@example.com\ufeff")]) as Array<Record<string, JsonValue>>;
    expect(bom?.email).toBe("a@example.com");
    const [nel] = engineRecipients([recipientAt("\u0085a@example.com")]) as Array<Record<string, JsonValue>>;
    expect(nel?.email).toBe("\u0085a@example.com");
    expect(() => checkRecipients([{ ...recipientAt("a@example.com"), name: "\ufeff \u3000" }])).toThrow();
    expect(() => checkRecipients([{ ...recipientAt("a@example.com"), name: "\u0085" }])).not.toThrow();
  });

  test("inputs read as serde reads them", () => {
    expect(read(RecipientInputSchema, { name: "N", email: "n@example.com", role: "cc" })).toEqual({
      name: "N",
      email: "n@example.com",
      role: "cc",
    });
    expect(read(RecipientInputSchema, { name: "N", email: "e", role: "cc", extra: 1 })).toBe(REFUSED);
    expect(read(RecipientInputSchema, { name: "N", email: "e", role: "cc", order: 1.5 })).toBe(REFUSED);
    const field = read(FieldInputSchema, { type: "text", page: 1, x: 1, y: 2, width: 3, height: 4, required: null }) as {
      options: string[];
      required?: boolean | null;
      recipient_id?: string | null;
    };
    expect([field.options, field.required ?? null, field.recipient_id ?? null]).toEqual([[], null, null]);
    expect(read(FieldInputSchema, { type: "text", page: 1, x: 1, y: 2, width: 3, height: 4, options: null })).toBe(REFUSED);
  });
});
