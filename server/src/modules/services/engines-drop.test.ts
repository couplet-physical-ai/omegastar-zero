// `engines.dropDatabase`, the purge's counterpart of `provisionDatabase`, on a stand-in database that answers each
// statement it sends: which statements, in which order, and what it leaves alone. A purge on a real K3s box drops
// the real ones.

import { describe, expect, test } from "bun:test";

import { type AppState, OmzError } from "../../core/index.ts";
import { roleName } from "./database.ts";
import { DATABASE_PASSWORD, dropDatabase } from "./engines.ts";

const SERVER = "omz";
const ROLE = roleName("crm", SERVER);

interface World {
  /** The owner of `omz_crm`, or `undefined` when there is none. */
  owner?: string;
  /** Whether the engine's role exists. */
  role: boolean;
  /** `DROP DATABASE` answers `55006 object_in_use` this many times first. */
  inUse?: number;
  /** `DROP DATABASE` fails with this. */
  error?: Error;
}

/** A state whose database answers what `world` says, and the statements it got (with their first parameter). */
function stand(world: World): { state: AppState; sent: string[] } {
  const sent: string[] = [];
  let inUse = world.inUse ?? 0;
  const sql = {
    unsafe: (text: string, params: readonly unknown[] = []): Promise<unknown[]> => {
      sent.push(params.length === 0 ? text : `${text} [${params.map(String).join(", ")}]`);
      if (text === "SELECT current_database()") return Promise.resolve([{ current_database: SERVER }]);
      if (text.startsWith("SELECT pg_get_userbyid(datdba)")) return Promise.resolve(world.owner === undefined ? [] : [{ owner: world.owner }]);
      if (text.startsWith("SELECT EXISTS (SELECT 1 FROM pg_roles")) return Promise.resolve([{ exists: world.role }]);
      if (text.startsWith("DROP DATABASE")) {
        if (world.error !== undefined) return Promise.reject(world.error);
        if (inUse > 0) {
          inUse -= 1;
          return Promise.reject(Object.assign(new Error("database is being accessed by other users"), { code: "55006" }));
        }
      }
      return Promise.resolve([]);
    },
  };
  return { state: { db: () => ({ sql, pool: () => sql }) } as unknown as AppState, sent };
}

const TERMINATE =
  "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid() AND pg_has_role(current_user, usesysid, 'USAGE') [omz_crm]";
const OWNER = "SELECT pg_get_userbyid(datdba)::text AS owner FROM pg_database WHERE datname = $1 [omz_crm]";
const ROLE_EXISTS = `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) [${ROLE}]`;
const FORGET = `DELETE FROM omz.services_secrets WHERE module = $1 AND name = $2 [crm, ${DATABASE_PASSWORD}]`;

describe("engines.dropDatabase", () => {
  test("ends the sessions on the engine's database, drops it, then its role, then forgets the role's password", async () => {
    const { state, sent } = stand({ owner: ROLE, role: true });
    await dropDatabase(state, "crm");
    expect(sent).toEqual([
      "SELECT current_database()",
      OWNER,
      TERMINATE,
      'DROP DATABASE IF EXISTS "omz_crm"',
      ROLE_EXISTS,
      `DROP OWNED BY ${ROLE}`,
      `DROP ROLE ${ROLE}`,
      FORGET,
    ]);
  });

  test("leaves a database of that name that another role owns, and says so with 409 engine_database_foreign", async () => {
    const { state, sent } = stand({ owner: "someone_else", role: true });
    let refused: OmzError | undefined;
    try {
      await dropDatabase(state, "crm");
    } catch (error) {
      refused = error as OmzError;
    }
    expect(refused?.status()).toBe(409);
    expect(refused?.body().error.code).toBe("engine_database_foreign");
    expect(sent.filter((text) => text.startsWith("DROP") || text.startsWith("DELETE") || text.startsWith("SELECT pg_terminate"))).toEqual([]);
  });

  test("runs again safely: with nothing left it drops nothing and only forgets the password", async () => {
    const { state, sent } = stand({ role: false });
    await dropDatabase(state, "crm");
    expect(sent).toEqual(["SELECT current_database()", OWNER, ROLE_EXISTS, FORGET]);
  });

  test("waits for sessions that are still closing, ending them again before each try", async () => {
    const { state, sent } = stand({ owner: ROLE, role: false, inUse: 2 });
    await dropDatabase(state, "crm");
    expect(sent.filter((text) => text === TERMINATE)).toHaveLength(3);
    expect(sent.filter((text) => text.startsWith("DROP DATABASE"))).toHaveLength(3);
  });

  test("another failure of the drop stops it at once, and nothing after it runs", async () => {
    const { state, sent } = stand({ owner: ROLE, role: true, error: Object.assign(new Error("permission denied"), { code: "42501" }) });
    let failed = false;
    try {
      await dropDatabase(state, "crm");
    } catch (error) {
      failed = error instanceof OmzError;
    }
    expect(failed).toBe(true);
    expect(sent.filter((text) => text.startsWith("DROP DATABASE"))).toHaveLength(1);
    expect(sent.some((text) => text.startsWith("DROP ROLE") || text.startsWith("DELETE"))).toBe(false);
  });

  test("refuses an id that is no module id", async () => {
    const { state, sent } = stand({ role: false });
    let code: string | undefined;
    try {
      await dropDatabase(state, "Bad Id");
    } catch (error) {
      code = (error as OmzError).body().error.code;
    }
    expect(code).toBe("invalid_module_id");
    expect(sent).toEqual([]);
  });
});
