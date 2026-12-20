import { describe, expect, test } from "bun:test";

import { OmzError } from "../../core/index.ts";
import { testState } from "../../core/testing.ts";
import {
  backupDir,
  compareInstants,
  existing,
  fileName,
  forLibpq,
  isBackupOf,
  isId,
  madeAt,
  splitPassword,
} from "./backup.ts";

/** `madeAt` of a backup of `tasks` named by `stamp`. */
function stampAt(stamp: string): string | null {
  return madeAt("tasks", `tasks-${stamp}.dump`);
}

async function errorOf(work: Promise<unknown>): Promise<OmzError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof OmzError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

describe("backup", () => {
  test("a_name_that_is_no_backup_fails_on_the_file_field", async () => {
    const state = testState([]);
    const error = (await errorOf(existing(state, "tasks", "../server.toml"))).body().error;
    expect(error.code).toBe("invalid_backup");
    expect(Object.keys(error.fields ?? {})).toEqual(["file"]);
  });

  test("a_module_id_that_climbs_out_is_no_backup", async () => {
    const state = testState([]);
    for (const [id, file] of [
      ["..", "..-1.dump"],
      ["a/b", "a/b-1.dump"],
      ["Tasks", "Tasks-1.dump"],
    ] as const) {
      const error = (await errorOf(existing(state, id, file))).body().error;
      expect(error.code, id).toBe("invalid_backup");
    }
  });

  test("module_ids_are_plain_words", () => {
    for (const good of ["erp", "tasks", "zz_keeping2"]) {
      expect(isId(good), good).toBe(true);
    }
    for (const bad of ["", "e", "..", "a/b", "Erp", "2fa", "_x", "a-b", "x".repeat(32)]) {
      expect(isId(bad), bad).toBe(false);
    }
  });

  test("backups_are_named_by_module_and_time", () => {
    const at = "2026-12-16T09:30:05Z";
    expect(fileName("tasks", at)).toBe("tasks-20261216T093005000Z.dump");
    expect(madeAt("tasks", fileName("tasks", at))).toBe(at);
    expect(madeAt("tasks", "tasks-x.dump")).toBeNull();
    expect(madeAt("erp", "tasks-20261216T093005000Z.dump")).toBeNull();
    expect(backupDir("/srv/omz", "tasks")).toBe("/srv/omz/backups/tasks");
    // chrono keeps the milliseconds of the name, and truncates finer fractions when it writes one.
    expect(fileName("tasks", "2026-12-16T09:30:05.123456Z")).toBe("tasks-20261216T093005123Z.dump");
    expect(madeAt("tasks", "tasks-20261216T093005123Z.dump")).toBe("2026-12-16T09:30:05.123Z");
    expect(madeAt("tasks", "tasks-20260230T093005000Z.dump")).toBeNull();
  });

  // Beyond the Rust tests: chrono's `parse_from_str` grammar for names `services.backup` did not write itself.
  test("stamps_read_as_chrono_parse_from_str", () => {
    // Each number takes 1..width digits greedily and never gives one back.
    expect(stampAt("2026116T093005000Z")).toBe("2026-11-06T09:30:05Z");
    expect(stampAt("20261216T93005000Z")).toBeNull();
    // White space before a number is skipped; a signed year takes every digit.
    expect(stampAt(" 2026 12 16T 09 30 05000Z")).toBe("2026-12-16T09:30:05Z");
    expect(stampAt("+12026 1216T093005000Z")).toBe("+12026-12-16T09:30:05Z");
    expect(stampAt("+120261216T093005000Z")).toBeNull();
    // A leap second is kept, as chrono writes it.
    expect(stampAt("20161231T235960500Z")).toBe("2016-12-31T23:59:60.500Z");
    for (const bad of ["20261216T093005000", "20261216T09300500Z", "20261216T0930050000Z", "20261216T240000000Z", "20261216t093005000Z", "20261216T093061000Z"]) {
      expect(stampAt(bad), bad).toBeNull();
    }
    expect(stampAt("30000101T000000000Z")).toBe("3000-01-01T00:00:00Z");
    // chrono's year range.
    expect(stampAt("+262142 1231T235959999Z")).toBe("+262142-12-31T23:59:59.999Z");
    expect(stampAt("+262143 0101T000000000Z")).toBeNull();
  });

  test("backups_sort_by_chrono_instant", () => {
    expect(compareInstants("2026-12-16T09:30:05Z", "2026-12-16T09:30:05.000000001Z")).toBe(-1);
    expect(compareInstants("2026-12-16T09:30:05.5Z", "2026-12-16T09:30:05.500Z")).toBe(0);
    // A leap second sorts after its :59 and before the next second, whatever their fractions.
    expect(compareInstants("2016-12-31T23:59:60.500Z", "2016-12-31T23:59:59.900Z")).toBe(1);
    expect(compareInstants("2016-12-31T23:59:60.500Z", "2017-01-01T00:00:00.300Z")).toBe(-1);
    // Years beyond the i64 nanosecond range a name can hold still compare.
    expect(compareInstants("3000-01-01T00:00:00Z", "2026-12-16T09:30:05Z")).toBe(1);
    expect(compareInstants("1969-12-31T23:59:59.5Z", "1970-01-01T00:00:00Z")).toBe(-1);
  });

  test("only_plain_names_of_the_module_are_backups", () => {
    expect(isBackupOf("tasks", "tasks-20261216T093005000Z.dump")).toBe(true);
    for (const bad of [
      "tasks-.dump",
      "tasks.dump",
      "other-20261216T093005000Z.dump",
      "tasks-1.sql",
      "../tasks-1.dump",
      "tasks-../x.dump",
      "tasks-a..b.dump",
      "x/tasks-1.dump",
    ]) {
      expect(isBackupOf("tasks", bad), bad).toBe(false);
    }
  });

  test("libpq_gets_only_the_tls_mode", () => {
    const pool = new URL("postgres://u:p@h/omz?statement-cache-capacity=100&sslmode=verify-full");
    expect(forLibpq(pool).href).toBe("postgres://u:p@h/omz?sslmode=verify-full");
    const bare = new URL("postgres://u:p@h/omz?statement-cache-capacity=100");
    expect(forLibpq(bare).href).toBe("postgres://u:p@h/omz");
  });

  test("the_password_leaves_the_command_line", () => {
    const url = new URL("postgres://r:p%40ss@127.0.0.1:5432/omz_tasks?sslmode=require");
    const { bare, password } = splitPassword(url);
    expect(bare.href).toBe("postgres://r@127.0.0.1:5432/omz_tasks?sslmode=require");
    expect(password).toBe("p@ss");
    const none = new URL("postgres://r@127.0.0.1/omz");
    const split = splitPassword(none);
    expect(split.bare.href).toBe(none.href);
    expect(split.password).toBeNull();
  });
});
