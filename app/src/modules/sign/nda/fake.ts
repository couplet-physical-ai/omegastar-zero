// The NDA routes of the in-memory Sign API (contract/sign.md, "NDA and MNDA"). Tests only.
import type { FakeAnswer } from "../fake";
import type { SignDocument } from "../types";
import type { NdaDocument, NdaKind, NdaSent, NdaSettings } from "./types";

const STARTER = (kind: NdaKind) => ({
  id: kind === "nda" ? "common-paper-one-way-nda" : "common-paper-mutual-nda-1.0",
  title: kind === "nda" ? "One-Way NDA" : "Mutual Non-Disclosure Agreement",
  work: "Starter",
  license: "CC BY 4.0",
  license_url: "https://creativecommons.org/licenses/by/4.0/",
  attribution:
    kind === "nda"
      ? "Common Paper One-Way Non-Disclosure Agreement free to use under CC BY 4.0."
      : "Common Paper Mutual Non-Disclosure Agreement (Version 1.0) free to use under CC BY 4.0.",
  source_url: "https://commonpaper.com/",
  files: [],
});

export const STARTER_HTML: Record<NdaKind, string> = {
  nda: '<h1>One-Way NDA</h1><p>Discloser: <span data-field="our_company">Our company</span></p><div data-signatures=""></div>',
  mnda: '<h1>Mutual Non-Disclosure Agreement</h1><p>Effective Date: <span data-field="effective_date">Effective date</span></p><div data-signatures=""></div>',
};

const FIELD_KEYS = ["counterparty_name", "counterparty_company", "counterparty_email", "effective_date", "our_signer", "our_company"] as const;

const fail = (status: number, code: string, message: string): FakeAnswer => ({ status, body: { error: { code, message, hint: "" } } });
const ok = (body: unknown, status = 200): FakeAnswer => ({ status, body });

/** The bytes of a small PDF, base64. */
const PDF_BASE64 = btoa("%PDF-1.4\n%%EOF\n");

export interface NdaFake {
  docs: Map<NdaKind, NdaDocument>;
  settings: NdaSettings;
  sent: Map<string, NdaSent>;
  handle: (method: string, parts: string[], body: Record<string, unknown>) => FakeAnswer | null;
}

const doc = (kind: NdaKind, html = STARTER_HTML[kind], starter = true): NdaDocument => ({
  kind,
  title: STARTER(kind).title,
  html,
  fields: FIELD_KEYS.filter((key) => html.includes(`data-field="${key}"`)),
  starter: starter ? STARTER(kind) : null,
  modified: starter && html !== STARTER_HTML[kind],
  version: 1,
  updated_by: "p-1",
  created_at: "2026-12-20T10:00:00.000Z",
  updated_at: "2026-12-20T10:00:00.000Z",
});

/** `addDocument` puts a sent NDA in Sign's document list. */
export function createNdaFake(addDocument: (title: string, recipients: Array<{ name: string; email: string }>) => SignDocument): NdaFake {
  const fake: NdaFake = {
    docs: new Map([
      ["nda", doc("nda")],
      ["mnda", doc("mnda")],
    ]),
    settings: { company: null, signer_name: null, signer_email: null, company_default: "Example Workspace" },
    sent: new Map(),
    handle,
  };

  function update(kind: NdaKind, change: { title?: string; html?: string }): NdaDocument {
    const old = fake.docs.get(kind) as NdaDocument;
    const html = change.html ?? old.html;
    const next = {
      ...old,
      title: change.title ?? old.title,
      html,
      fields: FIELD_KEYS.filter((key) => html.includes(`data-field="${key}"`)),
      modified: old.starter !== null && html !== STARTER_HTML[kind],
      version: old.version + 1,
    };
    fake.docs.set(kind, next);
    return next;
  }

  function handle(method: string, parts: string[], body: Record<string, unknown>): FakeAnswer | null {
    const [head, kindPart, verb] = parts;
    if (head === "nda-settings") {
      if (method === "GET") return ok(fake.settings);
      fake.settings = {
        ...fake.settings,
        company: (body.company as string | null) ?? null,
        signer_name: (body.signer_name as string | null) ?? null,
        signer_email: (body.signer_email as string | null) ?? null,
      };
      return ok(fake.settings);
    }
    if (head === "documents" && verb === "nda" && kindPart) {
      const copy = fake.sent.get(kindPart);
      return copy ? ok(copy) : fail(404, "not_found", "NDA copy not found");
    }
    if (head !== "nda") return null;
    if (!kindPart) {
      if (method === "GET") return ok({ items: [...fake.docs.values()].toSorted((a) => (a.kind === "nda" ? -1 : 1)), fields: [] });
      const kind = body.kind as NdaKind;
      if (fake.docs.has(kind)) return fail(409, "sign_nda_exists", "there is already one");
      const own = typeof body.html === "string";
      fake.docs.set(kind, { ...doc(kind, own ? (body.html as string) : STARTER_HTML[kind], !own), title: own ? kind.toUpperCase() : STARTER(kind).title });
      return ok(fake.docs.get(kind), 201);
    }
    const kind = kindPart as NdaKind;
    if (kind !== "nda" && kind !== "mnda") return fail(404, "not_found", "NDA kind not found");
    const current = fake.docs.get(kind);
    if (verb === "reset" && method === "POST") {
      fake.docs.set(kind, { ...doc(kind), version: (current?.version ?? 0) + 1 });
      return ok(fake.docs.get(kind));
    }
    if (verb === "preview" && method === "POST") return ok({ pdf_base64: PDF_BASE64, pages: 1, fields: [] });
    if (!current) return fail(404, "sign_nda_missing", "there is no such document");
    if (verb === "send" && method === "POST") {
      if (!fake.settings.company && !fake.settings.company_default) return fail(409, "sign_nda_no_company", "our company is not set. Set your company name in Sign > NDAs > Our company first.");
      const name = String(body.counterparty_name ?? "");
      const email = String(body.counterparty_email ?? "");
      const company = String(body.counterparty_company ?? "");
      if (!email.includes("@")) return fail(422, "sign_invalid", "counterparty_email: is not an email address");
      const recipients = kind === "mnda" ? [{ name: "Alice Test", email: "alice@example.com" }, { name, email }] : [{ name, email }];
      const made = addDocument(`${current.title}: ${company}`, recipients);
      const copy: NdaSent = {
        document_id: made.id,
        kind,
        title: made.title,
        html: current.html,
        values: {
          counterparty_name: name,
          counterparty_company: company,
          counterparty_email: email,
          effective_date: "December 20, 2026",
          our_signer: fake.settings.signer_name ?? "Alice Test",
          our_company: fake.settings.company ?? fake.settings.company_default ?? "",
        },
        starter: current.starter?.id ?? null,
        modified: current.modified,
        version: current.version,
        pages: 3,
        pdf_sha256: "ab12",
        sent_by: "p-1",
        sent_at: "2026-12-20T10:05:00.000Z",
      };
      fake.sent.set(made.id, copy);
      return ok({ document: made, sent: copy }, 201);
    }
    if (verb) return fail(404, "not_found", "Not found");
    if (method === "GET") return ok(current);
    if (method === "PATCH") return ok(update(kind, body as { title?: string; html?: string }));
    if (method === "DELETE") {
      fake.docs.delete(kind);
      return { status: 204 };
    }
    return fail(405, "method_not_allowed", "no");
  }

  return fake;
}
