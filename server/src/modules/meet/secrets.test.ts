import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";

import { MeetError } from "./error.ts";
import { Secrets } from "./secrets.ts";

describe("tests", () => {
  test("secrets_are_made_once_private_and_never_printed", () => {
    const data = mkdtempSync(join(tmpdir(), "omz-meet-"));
    try {
      const first = Secrets.loadOrCreate(data);
      expect(first.jwt.length).toBe(64);
      expect(first.jicofo.length).toBe(48);
      expect(first.jvb.length).toBe(48);
      expect(first.turn.length).toBe(48);
      expect(first.jicofo).not.toBe(first.jvb);
      const path = join(data, "meet/secrets.json");
      const mode = statSync(path).mode;
      expect(mode & 0o777).toBe(0o600);
      const dir = statSync(join(data, "meet")).mode;
      expect(dir & 0o777).toBe(0o700);
      expect(Secrets.loadOrCreate(data)).toEqual(first);
      expect(inspect(first)).toBe("Secrets(***)");
      expect(String(first)).toBe("Secrets(***)");
      writeFileSync(path, "{");
      let caught: unknown;
      try {
        Secrets.loadOrCreate(data);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(MeetError);
      expect((caught as MeetError).kind).toBe("Json");
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  test("the_secrets_file_is_read_as_serde_reads_the_struct", () => {
    const data = mkdtempSync(join(tmpdir(), "omz-meet-"));
    try {
      Secrets.loadOrCreate(data);
      const path = join(data, "meet/secrets.json");
      const load = (text: string): Secrets | string => {
        writeFileSync(path, text);
        try {
          return Secrets.loadOrCreate(data);
        } catch (error) {
          expect(error).toBeInstanceOf(MeetError);
          return (error as MeetError).kind;
        }
      };
      const fields = { jwt: "j", jicofo: "c", jvb: "v", turn: "t" };
      // Unknown fields are ignored.
      expect({ ...(load(JSON.stringify({ ...fields, extra: 1 })) as Secrets) }).toEqual(fields);
      expect(load(JSON.stringify({ jwt: "j", jicofo: "c", jvb: "v" }))).toBe("Json");
      expect(load(JSON.stringify({ ...fields, turn: 7 }))).toBe("Json");
      expect(load(JSON.stringify({ ...fields, turn: null }))).toBe("Json");
      expect(load('"text"')).toBe("Json");
      expect(load("7")).toBe("Json");
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });
});
