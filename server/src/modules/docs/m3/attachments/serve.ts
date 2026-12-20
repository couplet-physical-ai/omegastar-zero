/**
 * Downloads: the page is checked again on every request, then the bytes are served with the attachment's own type
 * and name, `nosniff` and a sandboxing CSP.
 */
import { type AppState, NIL_UUID } from "../../../../core/index.ts";
import { load } from "../../blobs.ts";
import { type Caller, Level } from "../../caller.ts";
import { auditBreakGlass, cacheHeaders, notModified, page as pageAccess, type PageAccess } from "../../db/acl.ts";
import { hidden, notFound } from "./index.ts";
import { inline, OCTETS } from "./kind.ts";
import type { ContentQuery } from "./query.ts";

const SANDBOX = "sandbox; default-src 'none'";

/** Which bytes a download asks for. */
export type Wanted =
  /** An attachment by its id. */
  | { kind: "Attachment"; id: string }
  /** The live attachment of a page by its file id. */
  | { kind: "File"; page: string; file: string };

/** What a download serves, access already checked. */
export interface Opened {
  file: string;
  filename: string;
  mime: string;
}

interface Row {
  page_id: string;
  blob_id: string;
  filename: string;
  mime: string;
}

export async function open(state: AppState, caller: Caller, wanted: Wanted): Promise<Opened> {
  const pool = state.db().sql;
  let rows: Row[];
  if (wanted.kind === "Attachment") {
    rows = (await pool.unsafe(
      "SELECT page_id, blob_id, filename, mime FROM omz.docs_page_attachments \
WHERE id = $1 AND deleted_at IS NULL",
      [wanted.id],
    )) as unknown as Row[];
  } else {
    rows = (await pool.unsafe(
      "SELECT page_id, blob_id, filename, mime FROM omz.docs_page_attachments \
WHERE page_id = $1 AND blob_id = $2 AND deleted_at IS NULL ORDER BY id DESC LIMIT 1",
      [wanted.page, wanted.file],
    )) as unknown as Row[];
  }
  const row = rows[0] ?? null;
  const page = wanted.kind === "Attachment" ? (row?.page_id ?? NIL_UUID) : wanted.page;
  let access: PageAccess;
  try {
    access = await pageAccess(state, caller, page);
    access.require(Level.View);
  } catch (error) {
    throw hidden(error);
  }
  if (row === null) {
    throw notFound();
  }
  await auditBreakGlass(state, caller, access);
  return { file: row.blob_id, filename: row.filename, mime: row.mime };
}

/** `HeaderValue::from_str` accepts it: visible ASCII, space, tab and obs-text. */
function headerSafe(value: string): boolean {
  for (const byte of Buffer.from(value, "utf8")) {
    if ((byte < 32 && byte !== 9) || byte === 127) {
      return false;
    }
  }
  return true;
}

export async function serve(
  state: AppState,
  opened: Opened,
  query: ContentQuery,
  request: Headers,
): Promise<Response> {
  const loaded = await load(state.db().sql, state, opened.file);
  if (loaded === null) {
    throw notFound();
  }
  const [file, bytes] = loaded;
  const tag = `"${Buffer.from(file.sha256).toString("hex")}"`;
  if (notModified(request, tag)) {
    return new Response(null, { status: 304, headers: new Headers(cacheHeaders(tag)) });
  }
  // HeaderValue::from_str sends the text's UTF-8 bytes; a Fetch header carries one byte per (latin1) char.
  const shown = headerSafe(opened.mime) ? Buffer.from(opened.mime, "utf8").toString("latin1") : OCTETS;
  const shownAs: Shown = query.download || !inline(opened.mime) ? "Attachment" : "Inline";
  const headers = new Headers();
  headers.append("content-type", shown);
  headers.append("content-disposition", disposition(opened.filename, shownAs));
  headers.append("x-content-type-options", "nosniff");
  headers.append("content-security-policy", SANDBOX);
  for (const [name, value] of cacheHeaders(tag)) {
    headers.append(name, value);
  }
  return new Response(bytes, { status: 200, headers });
}

/** How a browser shows a download. */
export type Shown = "Inline" | "Attachment";

/** `inline` or `attachment` with an ASCII `filename` and the exact UTF-8 name as `filename*` (RFC 6266). */
export function disposition(filename: string, shown: Shown): string {
  const kind = shown === "Attachment" ? "attachment" : "inline";
  const ascii = [...filename]
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      const graphic = code >= 0x21 && code <= 0x7e;
      return (graphic && ch !== '"' && ch !== "\\") || ch === " " ? ch : "_";
    })
    .join("");
  // `form_urlencoded::byte_serialize` (URLSearchParams' serializer: `*-._` and alphanumerics kept, space `+`).
  const encoded = new URLSearchParams({ f: filename }).toString().slice("f=".length).replaceAll("+", "%20");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
