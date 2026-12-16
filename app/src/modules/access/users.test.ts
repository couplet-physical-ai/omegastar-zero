import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../../api/client";
import { type Transport, webTransport } from "../../api/transport";
import { accountRef, searchAccessUsers } from "./users";

const GRACE = { id: "kc-1", email: "grace@example.org", name: "Grace Hopper", enabled: true };
const ADA = { id: "kc-2", email: "ada@example.org", name: "Ada Lovelace", enabled: true };
const ROOT = { id: "kc-3", email: "root@example.org", name: "", enabled: false };
const users = [GRACE, ADA, ROOT];

function answering(items: unknown[]): { transport: Transport; paths: string[] } {
  const paths: string[] = [];
  const transport: Transport = {
    request: async (_method, path) => {
      paths.push(path);
      return { status: 200, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify({ items })) };
    },
    stream: () => () => undefined,
    url: (path) => `https://server.test${path}`,
  };
  return { transport, paths };
}

afterEach(() => useTransport(webTransport));

describe("accountRef", () => {
  it("names an account by its email when it has no name and marks it disabled", () => {
    expect(accountRef(ROOT)).toEqual({
      id: "kc-3",
      name: "root@example.org",
      email: "root@example.org",
      photo_url: "/api/v1/people/kc-3/photo",
      title: "Disabled",
    });
    expect(accountRef(GRACE).title).toBeNull();
  });
});

describe("searchAccessUsers", () => {
  it("asks Keycloak for the longest word and ranks every word", async () => {
    const { transport, paths } = answering(users);
    useTransport(transport);
    const found = await searchAccessUsers("ada lovelace");
    expect(paths).toEqual(["/api/v1/access/users?search=lovelace&max=25"]);
    expect(found.map((person) => person.id)).toEqual(["kc-2"]);
  });

  it("asks nothing for an empty query", async () => {
    const { transport, paths } = answering(users);
    useTransport(transport);
    expect(await searchAccessUsers("   ")).toEqual([]);
    expect(paths).toEqual([]);
  });
});
