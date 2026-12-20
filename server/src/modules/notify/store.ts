import {
  jsonParam,
  newId,
  type ListQuery,
  logger,
  OmzError,
  Page,
  sortKeys,
  type Sql,
  uuid,
} from "../../core/index.ts";
import {
  type Device,
  type Environment,
  type InboxItem,
  type Notification,
  type PersonRef,
  Platform,
  type Preferences,
  deserializePreferences,
  parseEnvironment,
  preferencesJson,
} from "./model.ts";

const log = logger("omz_notify::store");

/** A device as the app registers it. */
export interface NewDevice {
  token: string;
  bundle_id: string;
  environment: Environment;
  name: string | null;
}

interface DeviceRow {
  id: string;
  token: string;
  bundle_id: string;
  environment: string;
  name: string | null;
  created_at: string;
  updated_at: string;
}

function device(row: DeviceRow): Device {
  return {
    id: row.id,
    platform: Platform.Ios,
    token: row.token,
    bundle_id: row.bundle_id,
    environment: parseEnvironment(row.environment),
    name: row.name,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const DEVICE_COLUMNS = "id, token, bundle_id, environment, name, created_at, updated_at";

/** Stores the device for `person`. A known token moves to `person` and keeps its id. */
export async function upsertDevice(pool: Sql, personId: string, created: NewDevice): Promise<Device> {
  const rows = await pool.unsafe<DeviceRow[]>(
    "INSERT INTO omz.notify_devices (id, person_id, platform, token, bundle_id, environment, name) " +
      "VALUES ($1, $2, 'ios', $3, $4, $5, $6) " +
      "ON CONFLICT (token) DO UPDATE SET person_id = EXCLUDED.person_id, " +
      "bundle_id = EXCLUDED.bundle_id, environment = EXCLUDED.environment, " +
      "name = COALESCE(EXCLUDED.name, omz.notify_devices.name), updated_at = now() " +
      "RETURNING id, token, bundle_id, environment, name, created_at, updated_at",
    [
      newId(),
      personId,
      created.token,
      created.bundle_id,
      created.environment,
      created.name,
    ],
  );
  return device(rows[0] as DeviceRow);
}

export async function devices(pool: Sql, personId: string): Promise<Device[]> {
  const rows = await pool.unsafe<DeviceRow[]>(
    `SELECT ${DEVICE_COLUMNS} FROM omz.notify_devices WHERE person_id = $1 ORDER BY id`,
    [personId],
  );
  return rows.map(device);
}

/** Removes `person`'s device `id`; false when they have no such device. */
export async function deleteDevice(pool: Sql, personId: string, id: string): Promise<boolean> {
  const done = await pool.unsafe("DELETE FROM omz.notify_devices WHERE id = $1 AND person_id = $2", [
    id,
    personId,
  ]);
  return done.count > 0;
}

export async function forgetDevice(pool: Sql, id: string): Promise<void> {
  await pool.unsafe("DELETE FROM omz.notify_devices WHERE id = $1", [id]);
}

interface InboxRow {
  id: string;
  kind: string;
  title: string;
  subtitle: string | null;
  body: string;
  url: string;
  actor_id: string | null;
  actor_email: string | null;
  actor_name: string | null;
  data: unknown;
  created_at: string;
  read_at: string | null;
}

/** A jsonb value as serde_json's `Value` holds it: object keys sorted (a `BTreeMap`); core parses it so already. */
function jsonValue(data: unknown): unknown {
  return sortKeys(data);
}

function inboxItem(row: InboxRow): InboxItem {
  const head = {
    id: row.id,
    kind: row.kind,
    title: row.title,
    subtitle: row.subtitle,
    body: row.body,
    url: row.url,
  };
  const tail = {
    data: jsonValue(row.data),
    created_at: row.created_at,
    read_at: row.read_at,
  };
  if (row.actor_id === null) {
    return { ...head, ...tail };
  }
  // `actor` is absent when none (`skip_serializing_if`) and sits between `url` and `data` on the wire.
  const actor: PersonRef = { id: row.actor_id, email: row.actor_email ?? "", name: row.actor_name ?? "" };
  return { ...head, actor, ...tail };
}

const INBOX_COLUMNS =
  "id, kind, title, subtitle, body, url, actor_id, actor_email, actor_name, data, created_at, read_at";

export async function insertInbox(
  pool: Sql,
  personId: string,
  notification: Notification,
  actor: PersonRef | undefined,
): Promise<InboxItem> {
  const data = notification.data === null || notification.data === undefined ? {} : notification.data;
  const rows = await pool.unsafe<InboxRow[]>(
    "INSERT INTO omz.notify_inbox " +
      "(id, person_id, kind, title, subtitle, body, url, actor_id, actor_email, actor_name, data) " +
      `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING ${INBOX_COLUMNS}`,
    [
      newId(),
      personId,
      notification.kind,
      notification.title,
      notification.subtitle,
      notification.body,
      notification.url,
      actor?.id ?? null,
      actor?.email ?? null,
      actor?.name ?? null,
      jsonParam(pool, data),
    ],
  );
  return inboxItem(rows[0] as InboxRow);
}

/** Which inbox rows a listing returns. */
export const Filter = { All: "all", Unread: "unread" } as const;
export type Filter = (typeof Filter)[keyof typeof Filter];

/** Newest first, keyset-paginated by id. */
export async function inbox(
  pool: Sql,
  personId: string,
  filter: Filter,
  query: ListQuery,
): Promise<Page<InboxItem>> {
  // `cursor_key::<Uuid>()`: serde_json's texts for anything but a UUID string (400 `invalid_cursor`).
  const after = query.cursorKey(uuid()) ?? null;
  const rows = await pool.unsafe<InboxRow[]>(
    `SELECT ${INBOX_COLUMNS} FROM omz.notify_inbox WHERE person_id = $1 ` +
      "AND ($2::uuid IS NULL OR id < $2) AND (NOT $3 OR read_at IS NULL) " +
      "ORDER BY id DESC LIMIT $4",
    [personId, after, filter === Filter.Unread, query.fetch()],
  );
  const items = rows.map(inboxItem);
  return Page.fromRows(items, query, (item: InboxItem) => item.id);
}

export async function unreadCount(pool: Sql, personId: string): Promise<number> {
  const rows = await pool.unsafe<{ count: number }[]>(
    "SELECT count(*) FROM omz.notify_inbox WHERE person_id = $1 AND read_at IS NULL",
    [personId],
  );
  return Number(rows[0]?.count ?? 0);
}

/** Which unread rows to mark read. */
export type Selection =
  | { type: "ids"; ids: string[] }
  | { type: "all" }
  /** Rows about these chat message ids (Rust `i64`, exact), read elsewhere. */
  | { type: "chat_messages"; ids: bigint[] };

/** `Selection::Ids(..)`, `Selection::All` and `Selection::ChatMessages(..)`, spelled as in the Rust code. */
export const Selection = {
  Ids: (ids: string[]): Selection => ({ type: "ids", ids }),
  All: { type: "all" } as Selection,
  ChatMessages: (ids: bigint[]): Selection => ({ type: "chat_messages", ids }),
} as const;

export async function markRead(pool: Sql, personId: string, selection: Selection): Promise<number> {
  let done;
  switch (selection.type) {
    case "ids":
      done = await pool.unsafe(
        "UPDATE omz.notify_inbox SET read_at = now() " +
          "WHERE person_id = $1 AND read_at IS NULL AND id = ANY($2)",
        [personId, selection.ids],
      );
      break;
    case "all":
      done = await pool.unsafe(
        "UPDATE omz.notify_inbox SET read_at = now() WHERE person_id = $1 AND read_at IS NULL",
        [personId],
      );
      break;
    case "chat_messages":
      done = await pool.unsafe(
        "UPDATE omz.notify_inbox SET read_at = now() " +
          "WHERE person_id = $1 AND read_at IS NULL AND (data->>'message_id')::bigint = ANY($2)",
        [personId, selection.ids],
      );
      break;
  }
  return done.count;
}

export async function preferences(pool: Sql, personId: string): Promise<Preferences> {
  const rows = await pool.unsafe<{ value: unknown }[]>(
    "SELECT value FROM omz.notify_preferences WHERE person_id = $1",
    [personId],
  );
  const row = rows[0];
  if (row === undefined) {
    return deserializePreferences({});
  }
  try {
    return deserializePreferences(row.value);
  } catch (error) {
    // serde_json::from_value failing is `Error::Json`: 500 internal_error.
    throw OmzError.json(error);
  }
}

export async function setPreferences(pool: Sql, personId: string, chosen: Preferences): Promise<void> {
  await pool.unsafe(
    "INSERT INTO omz.notify_preferences (person_id, value) VALUES ($1, $2) " +
      "ON CONFLICT (person_id) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
    [personId, jsonParam(pool, preferencesJson(chosen))],
  );
}

/** The name and email of `person` from the People directory, when it has them. */
export async function person(pool: Sql, id: string): Promise<PersonRef | undefined> {
  try {
    const rows = await pool.unsafe<{ email: string; name: string }[]>(
      "SELECT email, name FROM omz.people WHERE id = $1",
      [id],
    );
    const row = rows[0];
    return row === undefined ? undefined : { id, email: row.email, name: row.name };
  } catch (error) {
    log.debug("no People directory entry for the actor", { error: String(error), id });
    return undefined;
  }
}

export async function personByEmail(pool: Sql, email: string): Promise<string | undefined> {
  try {
    const rows = await pool.unsafe<{ id: string }[]>(
      "SELECT id FROM omz.people WHERE lower(email) = lower($1)",
      [email.trim()],
    );
    return rows[0]?.id;
  } catch (error) {
    log.debug("cannot look a person up by email", { error: String(error) });
    return undefined;
  }
}
