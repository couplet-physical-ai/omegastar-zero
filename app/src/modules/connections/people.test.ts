import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../../api/client";
import { type RawResponse, webTransport } from "../../api/transport";
import { approverGroups, lookupPerson, photoPath, searchPeople, shortId } from "./people";

const json = (status: number, body: unknown): RawResponse => ({
  status,
  contentType: "application/json",
  body: new TextEncoder().encode(JSON.stringify(body)),
});

function serve(answer: (path: string) => RawResponse): string[] {
  const asked: string[] = [];
  useTransport({
    request: async (_method, path) => {
      asked.push(path);
      return answer(path);
    },
    stream: () => () => undefined,
    url: (path) => path,
  });
  return asked;
}

afterEach(() => useTransport(webTransport));

describe("connections people lookup", () => {
  it("resolves an id to a name and photo once, however often it is shown", async () => {
    const asked = serve(() => json(200, { id: "p-1", name: "Ada Example", email: "ada@example.com", title: "x" }));
    const [first, second] = await Promise.all([lookupPerson("p-1"), lookupPerson("p-1")]);
    expect(first).toEqual({ id: "p-1", name: "Ada Example", email: "ada@example.com", photo_url: "/api/v1/people/p-1/photo", title: "x" });
    expect(second).toEqual(first);
    expect(asked).toEqual(["/api/v1/people/p-1"]);
  });

  it("gives null for someone the directory does not know", async () => {
    serve(() => json(404, { error: { code: "not_found", message: "person not found" } }));
    expect(await lookupPerson("gone")).toBeNull();
  });

  it("searches active people by name or email, asking for more than it shows so ranking can choose", async () => {
    const asked = serve(() => json(200, { items: [{ id: "p-2", name: "Mara", email: "mara@example.com" }], next_cursor: null }));
    expect(await searchPeople("mar")).toEqual([
      { id: "p-2", name: "Mara", email: "mara@example.com", photo_url: photoPath("p-2"), title: null },
    ]);
    expect(asked).toEqual(["/api/v1/people?q=mar&active=true&limit=25"]);
  });

  it("offers groups people belong to, not the folders above them", () => {
    const groups = [
      { id: "t", name: "teams", path: "/teams", parent_id: null },
      { id: "m", name: "Mobile", path: "/teams/Mobile", parent_id: "t" },
      { id: "o", name: "Owners", path: "/Owners", parent_id: null },
    ];
    expect(approverGroups(groups).map((group) => group.id)).toEqual(["m", "o"]);
  });

  it("shortens unknown ids", () => {
    expect(shortId("0190a1b2-c3d4")).toBe("0190a1b2…");
    expect(shortId("abc")).toBe("abc");
  });
});
