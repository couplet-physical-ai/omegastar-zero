import { describe, expect, test } from "bun:test";
import { SQL } from "bun";

import { pgStore } from "../src/store";

const base = process.env.OMZ_TEST_DATABASE_URL;

describe.skipIf(!base)("pgStore against PostgreSQL", () => {
  test("makes its table in its schema and keeps greetings newest first", async () => {
    const admin = new SQL(base as string);
    const schema = `hello_${crypto.randomUUID().slice(0, 8)}`;
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    try {
      const store = await pgStore(base as string, schema);
      const ada = crypto.randomUUID();
      const mara = crypto.randomUUID();
      const first = await store.add({ from_id: ada, from_name: "Ada", to_id: mara, to_name: "Mara", message: "one" });
      expect(first).toMatchObject({ from_id: ada, to_name: "Mara", message: "one" });
      expect(first.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      await store.add({ from_id: mara, from_name: "Mara", to_id: mara, to_name: "Mara", message: "two" });
      expect((await store.list(ada, 10)).map((g) => g.message)).toEqual(["one"]);
      expect((await store.list(null, 10)).map((g) => g.message)).toEqual(["two", "one"]);
      expect((await store.list(null, 1)).map((g) => g.message)).toEqual(["two"]);
      await (await pgStore(base as string, schema)).close();
      await store.close();
    } finally {
      await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
      await admin.close();
    }
  });

  test("refuses a schema name that is not one", async () => {
    await expect(pgStore(base as string, "x; DROP")).rejects.toThrow("not a schema name");
  });
});
