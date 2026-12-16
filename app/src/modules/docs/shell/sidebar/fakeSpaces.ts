// Tests: POST /spaces as the server does it (key rules, taken keys, your personal space made once, with its home
// page) and GET /me making and naming your personal space, as the server does for a person.

import { SCHEMA_VERSION } from "../../schema/spec";
import { ConnectError } from "../../host/connect";
import type { FakeDocsServer } from "../../data/fake";
import type * as T from "../../data/types";

const KEY = /^[A-Z][A-Z0-9]{1,15}$/;
/** What the server says under every refusal that names its fields: for API callers, never shown to people. */
export const FIELDS_HINT = "Fix the fields named in error.fields and send the request again.";

function made(s: FakeDocsServer, key: string, name: string, description = ""): T.DocSpace {
  const sp = s.addSpace(key, name);
  sp.description = description;
  if (sp.kind === "personal") sp.owner = s.me;
  sp.home_page_id = s.addPage(key, "Overview").id;
  s.emit("space", { space_id: sp.id, space_key: key, op: "created" });
  return sp;
}

const make = (s: FakeDocsServer) => (key: string, name: string) => made(s, key, name);

function createSpace(s: FakeDocsServer, b: Record<string, unknown>): T.DocSpace {
  if (b.kind === "personal") return s.ownSpace(make(s));
  const key = String(b.key ?? "");
  if (!KEY.test(key)) throw new ConnectError({ status: 400, code: "docs_space_key_invalid", message: "Use 2 to 16 characters", hint: FIELDS_HINT, fields: { key: "Use 2 to 16 characters" } });
  if (s.spaces.has(key)) throw new ConnectError({ status: 400, code: "docs_space_key_taken", message: "Another space uses this key", hint: FIELDS_HINT, fields: { key: "Another space uses this key" } });
  return made(s, key, String(b.name ?? key), String(b.description ?? ""));
}

function me(s: FakeDocsServer): T.Me {
  return {
    person: { ...s.me, department: "Software", team: null, title: null }, agent: null, principals: ["everyone", `person:${s.me.email}`], super_admin: false, schema_version: SCHEMA_VERSION,
    ...s.personalOfMe(make(s)),
    counts: { unread_notifications: s.notifications.filter((x) => !x.read_at).length, starred: s.stars.size, spaces: s.listedSpaces().length },
    ...s.meLimits(),
  };
}

export function installSpacesRoutes(s: FakeDocsServer) {
  s.on("POST", /^\/spaces$/, (_m, b) => createSpace(s, b));
  s.on("GET", /^\/me$/, () => me(s));
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
