// Test helper: answers API calls as `fakeApi` does, and the photo URL as the server does.
import { useTransport } from "../../api/client";
import { webTransport } from "../../api/transport";
import type { Call, Reply } from "../../ui/form/testing";

/// Ids of the people who uploaded a photo; the rest get generated initials. Tests clear it before each test.
export const PHOTOS = new Set<string>();

/// The server's generated initials picture (server/src/modules/people/photo.ts `initialsSvg`), status 200.
const INITIALS =
  '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" fill="#e5e7eb"/><text x="64" y="68" dominant-baseline="middle" text-anchor="middle" font-family="sans-serif" font-size="48" fill="#374151">LW</text></svg>';

/// The start of a PNG upload: its signature and the IHDR chunk.
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/// Like `fakeApi`; `GET /api/v1/people/{id}/photo` answers the stored PNG for people in `PHOTOS`, else the initials SVG.
/// `handle` may answer later through a promise, so a test can choose which answer arrives first.
export function fakePeopleApi(handle: (call: Call) => Reply | Promise<Reply | undefined> | undefined): Call[] {
  const calls: Call[] = [];
  useTransport({
    ...webTransport,
    request: async (method, path, _headers, body) => {
      const text = body ? decoder.decode(body) : "";
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = text;
      }
      const call = { method, path: path.split("?")[0] ?? path, body: parsed };
      calls.push(call);
      const photo = method === "GET" ? /^\/api\/v1\/people\/([^/]+)\/photo$/.exec(call.path) : null;
      if (photo) {
        const own = PHOTOS.has(photo[1] ?? "");
        return { status: 200, contentType: own ? "image/png" : "image/svg+xml", body: own ? PNG : encoder.encode(INITIALS) };
      }
      const reply = (await handle(call)) ?? { status: 404, body: { error: { code: "not_found", message: `${method} ${call.path} is not faked`, hint: "" } } };
      return { status: reply.status, contentType: "application/json", body: encoder.encode(reply.body === undefined ? "" : JSON.stringify(reply.body)) };
    },
  });
  return calls;
}
