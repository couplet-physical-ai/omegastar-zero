// The service's own table, `greetings`, in the schema the server gave it.
import { SQL } from "bun";

export interface Greeting {
  id: string;
  from_id: string;
  from_name: string;
  to_id: string;
  to_name: string;
  message: string;
  created_at: string;
}

export type NewGreeting = Omit<Greeting, "id" | "created_at">;

/** What the routes need from storage; tests use a fake. */
export interface Store {
  list(personId: string | null, limit: number): Promise<Greeting[]>;
  add(greeting: NewGreeting): Promise<Greeting>;
}

const SCHEMA = /^[a-z][a-z0-9_]{0,62}$/;

/** The greetings table in `schema`, made when missing. */
export async function pgStore(url: string, schema: string): Promise<Store & { close(): Promise<void> }> {
  if (!SCHEMA.test(schema)) throw new Error(`${schema} is not a schema name`);
  const sql = new SQL(url);
  const table = `${schema}.greetings`;
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS ${table} (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    from_id uuid NOT NULL,
    from_name text NOT NULL,
    to_id uuid NOT NULL,
    to_name text NOT NULL,
    message text NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
    created_at timestamptz NOT NULL DEFAULT now()
  )`);
  const columns = "id::text, from_id::text, from_name, to_id::text, to_name, message, to_char(created_at, 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at";
  return {
    async list(personId, limit) {
      const rows = personId
        ? await sql.unsafe(`SELECT ${columns} FROM ${table} WHERE from_id = $1 OR to_id = $1 ORDER BY created_at DESC LIMIT $2`, [personId, limit])
        : await sql.unsafe(`SELECT ${columns} FROM ${table} ORDER BY created_at DESC LIMIT $1`, [limit]);
      return [...rows] as Greeting[];
    },
    async add(g) {
      const rows = await sql.unsafe(
        `INSERT INTO ${table} (from_id, from_name, to_id, to_name, message) VALUES ($1, $2, $3, $4, $5) RETURNING ${columns}`,
        [g.from_id, g.from_name, g.to_id, g.to_name, g.message],
      );
      return rows[0] as Greeting;
    },
    close: () => sql.close(),
  };
}

/** Greetings in memory, for tests and for running without a database. */
export function memoryStore(): Store {
  const rows: Greeting[] = [];
  return {
    list: async (personId, limit) =>
      rows.filter((g) => personId === null || g.from_id === personId || g.to_id === personId).slice(0, limit),
    add: async (g) => {
      const row = { ...g, id: crypto.randomUUID(), created_at: new Date().toISOString() };
      rows.unshift(row);
      return row;
    },
  };
}
