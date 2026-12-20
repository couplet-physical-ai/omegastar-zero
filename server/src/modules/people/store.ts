// The `omz.people` rows and the team and department mirrors.
import { type Executor, type ListQuery, OmzError, Page, uuid } from "../../core/index.ts";
import { fromRow, naiveDateFromPg, naiveDateToPg, type Person, type ProfileRow, type UpdatePerson } from "./model.ts";

const PROFILE_COLUMNS =
  "id, email, name, title, department_id, manager_id, phone, location, timezone, pronouns, bio, status_text, status_emoji, start_date, provisioning_status, active, joined_at, created_at, updated_at";

/// Filters of the people list. `undefined` means not filtered.
export interface ListFilters {
  search?: string | undefined;
  departmentId?: string | undefined;
  managerId?: string | undefined;
  active?: boolean | undefined;
  memberIds?: readonly string[] | undefined;
}

/// A person's photo and the fields its answer needs.
export interface Photo {
  bytes: Uint8Array | null;
  content_type: string | null;
  version: number;
  name: string;
}

/// The columns of a new `omz.people` row.
export interface ProfileInsert {
  id: string;
  email: string;
  name: string;
  title?: string | undefined;
  departmentId?: string | undefined;
  managerId?: string | undefined;
  /// Added with a password, so already able to sign in; otherwise invited.
  joined: boolean;
}

/// Which mirror table a team or department lives in.
export type GroupTable = "Team" | "Department";

export const GroupTable = {
  Team: "Team",
  Department: "Department",
} as const satisfies Record<GroupTable, GroupTable>;

/// The table of `table`, `GroupTable::table` in Rust.
export function groupTableName(table: GroupTable): string {
  switch (table) {
    case "Team":
      return "omz.people_teams";
    case "Department":
      return "omz.people_departments";
  }
}

/// One team or department row as Keycloak names it, with the metadata only the server keeps.
export interface GroupMirror {
  id: string;
  name: string;
  description?: string | undefined;
  leadId?: string | undefined;
}

type Params = never[];

/// Runs a statement, mapping a database failure to `OmzError.db`, as `?` on a `sqlx::Error` does.
async function run<T = Record<string, unknown>>(
  conn: Executor,
  text: string,
  params: unknown[],
): Promise<{ rows: T[]; count: number }> {
  try {
    const result = await conn.unsafe(text, params as Params);
    return { rows: result as unknown as T[], count: result.count };
  } catch (error) {
    throw OmzError.from(error);
  }
}

/// `undefined` bound as SQL `NULL`.
function bind<T>(value: T | null | undefined): T | null {
  return value ?? null;
}

/// A row as the Rust `ProfileRow` holds it. Core's Db hands `date` over as PostgreSQL's text, which is not
/// always chrono's (`12345-01-01` is `+12345-01-01`, `0044-03-15 BC` is `-0043-03-15`).
function profileRow(raw: Record<string, unknown>): ProfileRow {
  const date = raw["start_date"];
  const startDate = date === null || date === undefined ? null : naiveDateFromPg(date as string | Date);
  return { ...raw, start_date: startDate } as unknown as ProfileRow;
}

/// `Person::from_row`: the profile with no secondary emails, teams or invite filled in yet.
export function personFromRow(row: ProfileRow): Person {
  return fromRow(row);
}

export async function find(conn: Executor, id: string): Promise<ProfileRow | undefined> {
  const sql = `SELECT ${PROFILE_COLUMNS} FROM omz.people WHERE id = $1`;
  const { rows } = await run<Record<string, unknown>>(conn, sql, [id]);
  const row = rows[0];
  return row === undefined ? undefined : profileRow(row);
}

export async function findPerson(pool: Executor, id: string): Promise<Person> {
  const row = await find(pool, id);
  if (row === undefined) throw OmzError.notFound("person");
  return personFromRow(row);
}

/// The rows of the people in `ids` that exist, by id, read in one query.
export async function findMany(pool: Executor, ids: readonly string[]): Promise<Map<string, ProfileRow>> {
  const sql = `SELECT ${PROFILE_COLUMNS} FROM omz.people WHERE id = ANY($1::uuid[])`;
  const { rows } = await run<Record<string, unknown>>(pool, sql, [[...ids]]);
  const found = new Map<string, ProfileRow>();
  for (const raw of rows) {
    const row = profileRow(raw);
    found.set(row.id, row);
  }
  return found;
}

/// The people list's keyset key, `Uuid`.
const CURSOR_KEY = uuid();

const LIST_SQL =
  `SELECT ${PROFILE_COLUMNS} FROM omz.people ` +
  "WHERE ($1::uuid IS NULL OR id > $1) " +
  "AND ($2::text IS NULL OR name ILIKE $2 ESCAPE E'\\\\' OR email ILIKE $2 ESCAPE E'\\\\' OR title ILIKE $2 ESCAPE E'\\\\' " +
  "OR EXISTS (SELECT 1 FROM omz.people_emails e WHERE e.person_id = omz.people.id AND e.email ILIKE $2 ESCAPE E'\\\\')) " +
  "AND ($3::uuid IS NULL OR department_id = $3) " +
  "AND ($4::uuid IS NULL OR manager_id = $4) " +
  "AND ($5::boolean IS NULL OR active = $5) " +
  "AND ($6::uuid[] IS NULL OR id = ANY($6)) " +
  "ORDER BY id ASC LIMIT $7";

export async function list(
  pool: Executor,
  query: ListQuery,
  filters: ListFilters,
): Promise<Page<Person>> {
  // `query.cursor_key::<Uuid>()`: serde_json reads the key as a `Uuid`.
  const cursor = query.cursorKey(CURSOR_KEY);
  const search = filters.search === undefined ? undefined : `%${escapeLike(filters.search)}%`;
  const { rows } = await run<Record<string, unknown>>(pool, LIST_SQL, [
    bind(cursor),
    bind(search),
    bind(filters.departmentId),
    bind(filters.managerId),
    bind(filters.active),
    filters.memberIds === undefined ? null : [...filters.memberIds],
    // Bound as `int8`, as sqlx binds the `i64`; a bigint, since core's int8 serializer passes numbers through raw.
    BigInt(query.fetch()),
  ]);
  return Page.fromRows(
    rows.map((row) => personFromRow(profileRow(row))),
    query,
    (person) => (person as unknown as { id: string }).id,
  );
}

export function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

export async function insert(conn: Executor, profile: ProfileInsert): Promise<void> {
  await run(
    conn,
    "INSERT INTO omz.people (id, email, name, title, department_id, manager_id, joined_at) " +
      "VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7 THEN now() END)",
    [
      profile.id,
      profile.email,
      profile.name,
      bind(profile.title),
      bind(profile.departmentId),
      bind(profile.managerId),
      profile.joined,
    ],
  );
}

/// Applies a PATCH. Plain optional fields keep the stored value when absent or `null`;
/// `department_id` and `manager_id` change when present, and `null` clears them.
export async function update(conn: Executor, id: string, patch: UpdatePerson): Promise<void> {
  const u = patch as unknown as Record<string, unknown>;
  const departmentId = u["department_id"];
  const managerId = u["manager_id"];
  await run(
    conn,
    "UPDATE omz.people SET " +
      "name = COALESCE($2, name), title = COALESCE($3, title), " +
      "department_id = CASE WHEN $4 THEN $5 ELSE department_id END, " +
      "manager_id = CASE WHEN $6 THEN $7 ELSE manager_id END, " +
      "phone = COALESCE($8, phone), location = COALESCE($9, location), " +
      "timezone = COALESCE($10, timezone), pronouns = COALESCE($11, pronouns), " +
      "bio = COALESCE($12, bio), status_text = COALESCE($13, status_text), " +
      "status_emoji = COALESCE($14, status_emoji), start_date = COALESCE($15, start_date), " +
      "updated_at = now() WHERE id = $1",
    [
      id,
      bind(u["name"]),
      bind(u["title"]),
      departmentId !== undefined,
      bind(departmentId),
      managerId !== undefined,
      bind(managerId),
      bind(u["phone"]),
      bind(u["location"]),
      bind(u["timezone"]),
      bind(u["pronouns"]),
      bind(u["bio"]),
      bind(u["status_text"]),
      bind(u["status_emoji"]),
      // chrono text as PostgreSQL `date` input (`+12345-01-01` → `12345-01-01`), as sqlx bound the `NaiveDate`.
      typeof u["start_date"] === "string" ? naiveDateToPg(u["start_date"]) : null,
    ],
  );
}

export async function deactivate(conn: Executor, id: string): Promise<void> {
  await run(conn, "UPDATE omz.people SET active = false, updated_at = now() WHERE id = $1", [id]);
}

/// Deletes the profile row. Emails and invites go with it.
/// Reports keep a blank manager, and teams and departments a blank lead.
export async function deleteRow(conn: Executor, id: string): Promise<void> {
  const { count } = await run(conn, "DELETE FROM omz.people WHERE id = $1", [id]);
  if (count === 0) throw OmzError.notFound("person");
}

export { deleteRow as delete };

export async function provisioningStatus(conn: Executor, id: string, status: string): Promise<void> {
  await run(
    conn,
    "UPDATE omz.people SET provisioning_status = $2, updated_at = now() WHERE id = $1",
    [id, status],
  );
}

export async function photo(conn: Executor, id: string): Promise<Photo> {
  const { rows } = await run<{
    bytes: Uint8Array | null;
    content_type: string | null;
    version: number;
    name: string;
  }>(
    conn,
    "SELECT photo AS bytes, photo_content_type AS content_type, " +
      "photo_version AS version, name FROM omz.people WHERE id = $1",
    [id],
  );
  const row = rows[0];
  if (row === undefined) throw OmzError.notFound("person");
  return {
    bytes: row.bytes ?? null,
    content_type: row.content_type ?? null,
    version: row.version,
    name: row.name,
  };
}

export async function setPhoto(
  conn: Executor,
  id: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<number> {
  const { rows } = await run<{ photo_version: number }>(
    conn,
    "UPDATE omz.people SET photo = $2, photo_content_type = $3, " +
      "photo_version = photo_version + 1, updated_at = now() WHERE id = $1 RETURNING photo_version",
    [id, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), contentType],
  );
  const row = rows[0];
  if (row === undefined) throw OmzError.notFound("person");
  return row.photo_version;
}

export async function clearPhoto(conn: Executor, id: string): Promise<number> {
  const { rows } = await run<{ photo_version: number }>(
    conn,
    "UPDATE omz.people SET photo = NULL, photo_content_type = NULL, " +
      "photo_version = photo_version + 1, updated_at = now() WHERE id = $1 RETURNING photo_version",
    [id],
  );
  const row = rows[0];
  if (row === undefined) throw OmzError.notFound("person");
  return row.photo_version;
}

export async function reports(pool: Executor, managerId: string): Promise<Person[]> {
  const sql = `SELECT ${PROFILE_COLUMNS} FROM omz.people WHERE manager_id = $1 AND active = true ORDER BY id ASC`;
  const { rows } = await run<Record<string, unknown>>(pool, sql, [managerId]);
  return rows.map((row) => personFromRow(profileRow(row)));
}

export async function all(pool: Executor): Promise<Person[]> {
  const sql = `SELECT ${PROFILE_COLUMNS} FROM omz.people WHERE active = true ORDER BY id ASC`;
  const { rows } = await run<Record<string, unknown>>(pool, sql, []);
  return rows.map((row) => personFromRow(profileRow(row)));
}

export async function upsertGroup(conn: Executor, table: GroupTable, group: GroupMirror): Promise<void> {
  const sql =
    `INSERT INTO ${groupTableName(table)} (id, name, description, lead_id) VALUES ($1, $2, $3, $4) ` +
    "ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, " +
    "description = EXCLUDED.description, lead_id = EXCLUDED.lead_id, updated_at = now()";
  await run(conn, sql, [group.id, group.name, bind(group.description), bind(group.leadId)]);
}

export async function ensureGroup(
  conn: Executor,
  table: GroupTable,
  id: string,
  name: string,
): Promise<void> {
  const sql = `INSERT INTO ${groupTableName(table)} (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`;
  await run(conn, sql, [id, name]);
}

/// The stored `(description, lead_id)` of each group in `ids` that has a row, by id, read in one query.
export async function groupsMetadata(
  conn: Executor,
  table: GroupTable,
  ids: readonly string[],
): Promise<Map<string, [string | undefined, string | undefined]>> {
  const sql = `SELECT id, description, lead_id FROM ${groupTableName(table)} WHERE id = ANY($1::uuid[])`;
  const { rows } = await run<{ id: string; description: string | null; lead_id: string | null }>(conn, sql, [
    [...ids],
  ]);
  const found = new Map<string, [string | undefined, string | undefined]>();
  for (const row of rows) found.set(row.id, [row.description ?? undefined, row.lead_id ?? undefined]);
  return found;
}

export async function deleteGroupMirror(conn: Executor, table: GroupTable, id: string): Promise<void> {
  await run(conn, `DELETE FROM ${groupTableName(table)} WHERE id = $1`, [id]);
}

export async function updateGroupMetadata(
  conn: Executor,
  table: GroupTable,
  id: string,
  description: string | undefined,
  leadId: string | undefined,
): Promise<void> {
  const sql = `UPDATE ${groupTableName(table)} SET description = $2, lead_id = $3, updated_at = now() WHERE id = $1`;
  const { count } = await run(conn, sql, [id, bind(description), bind(leadId)]);
  if (count === 0) throw OmzError.notFound("group");
}
