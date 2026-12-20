import { describe, expect, test } from "bun:test";

import { deserializeJsonText, deserializeQuery, OmzError } from "../../core/index.ts";
import {
  EnrollRequestSchema,
  GuestParamsSchema,
  HistoryParamsSchema,
  HostAddSchema,
  JournalParamsSchema,
  SettingsSchema,
  TaskParamsSchema,
  ThresholdsSchema,
  settingsDefault,
} from "./model.ts";
import type { HostAdd, Settings } from "./model.ts";
import type { Token } from "./pve.ts";
import { installMocks } from "./test-mocks.ts";

await installMocks();
const { checkSettings, checkToken, enrollUrls } = await import("./admin.ts");

/** The fields of the `Invalid` error `check` throws. */
function failed(check: () => void): string[] {
  try {
    check();
  } catch (error) {
    if (error instanceof OmzError && error.kind === "invalid" && error.fields !== undefined) {
      return Object.keys(error.fields);
    }
    throw new Error(`expected invalid fields, got ${String(error)}`, { cause: error });
  }
  throw new Error("expected invalid fields, got Ok");
}

function copy(settings: Settings): Settings {
  return { ...settings, thresholds: { ...settings.thresholds } };
}

const token = (id: string, secret: string): Token => ({ id, secret });

/** axum's `Json` text (after its prefix), or the value read. */
const REFUSED = Symbol("refused");
const read = (schema: Parameters<typeof deserializeJsonText>[1], text: string): unknown => {
  try {
    return deserializeJsonText(text, schema, { paths: true });
  } catch {
    return REFUSED;
  }
};

/** The query read the way `queryParams` reads it, or `REFUSED` (the refusal's wording is not pinned). */
const query = (schema: Parameters<typeof deserializeQuery>[1], text: string): unknown => {
  try {
    return deserializeQuery(text, schema);
  } catch {
    return REFUSED;
  }
};

describe("admin", () => {
  test("settings outside their ranges are refused", () => {
    const good = settingsDefault();
    expect(() => checkSettings(good)).not.toThrow();
    let bad = copy(good);
    bad.poll_s = 1;
    expect(failed(() => checkSettings(bad))).toEqual(["poll_s"]);
    bad = copy(good);
    bad.poll_s = 301;
    expect(failed(() => checkSettings(bad))).toEqual(["poll_s"]);
    bad = copy(good);
    bad.thresholds.cpu = 0.0;
    expect(failed(() => checkSettings(bad))).toEqual(["thresholds.cpu"]);
    bad = copy(good);
    bad.thresholds.storage = 1.2;
    expect(failed(() => checkSettings(bad))).toEqual(["thresholds.storage"]);
    bad = copy(good);
    bad.thresholds.mem = 1.0;
    expect(() => checkSettings(bad)).not.toThrow();
    bad.thresholds.sustain_s = 86_401;
    bad.thresholds.mem = 1.5;
    expect(failed(() => checkSettings(bad))).toEqual(["thresholds.mem", "thresholds.sustain_s"]);
  });

  test("a host needs a token id and secret", () => {
    expect(() => checkToken(token("omz@pve!omz", "s"))).not.toThrow();
    expect(failed(() => checkToken(token("", "s")))).toEqual(["token_id"]);
    expect(failed(() => checkToken(token("", "")))).toEqual(["token_id", "token_secret"]);
  });

  test("an enrolling node is tried where it says then where it called from", () => {
    const peer = "10.0.0.11";
    const urls = enrollUrls("https://10.0.0.5:8006", peer);
    expect(urls.map((url) => url.href)).toEqual(["https://10.0.0.5:8006/", "https://10.0.0.11:8006/"]);
    const same = enrollUrls("10.0.0.11", peer);
    expect(same.length).toBe(1);
    expect(enrollUrls(null, null).length).toBe(0);
    expect(enrollUrls(" ", "fd00::11")[0]?.href).toBe("https://[fd00::11]:8006/");
  });

  test("request bodies take a missing Option as None and need every other field", () => {
    const host = `"url":"pve","token_id":"a","token_secret":"b"`;
    expect((read(HostAddSchema, `{${host}}`) as HostAdd).fingerprint).toBeUndefined();
    expect((read(HostAddSchema, `{${host},"fingerprint":null}`) as HostAdd).fingerprint).toBeUndefined();
    expect(read(HostAddSchema, `{"url":"pve","token_id":"a"}`)).toBe(REFUSED);
    expect(read(HostAddSchema, `{${host},"pin":"x"}`)).toBe(REFUSED);
    const enroll = `"code":"c","token_id":"a","token_secret":"b","fingerprint":"f","node":"n"`;
    // `url` and `cluster` are `Option`s; `nodes` has `#[serde(default)]`, so it may be left out but not `null`.
    expect(read(EnrollRequestSchema, `{${enroll}}`)).toEqual({
      code: "c",
      token_id: "a",
      token_secret: "b",
      fingerprint: "f",
      node: "n",
      nodes: [],
    });
    expect(read(EnrollRequestSchema, `{${enroll},"nodes":null}`)).toBe(REFUSED);
    expect(read(EnrollRequestSchema, `{"code":"c","token_id":"a","token_secret":"b","fingerprint":"f"}`)).toBe(REFUSED);
    // Every settings field is required, and the numbers are serde's.
    expect(read(SettingsSchema, `{"poll_s":5,"thresholds":{"cpu":0.9,"mem":0.9,"storage":0.9,"sustain_s":60}}`)).toBe(REFUSED);
    expect(
      read(SettingsSchema, `{"poll_s":-5,"thresholds":{"cpu":0.9,"mem":0.9,"storage":0.9,"sustain_s":60},"notify":true}`),
    ).toBe(REFUSED);
    expect(
      read(SettingsSchema, `{"poll_s":5,"thresholds":{"cpu":"x","mem":0.9,"storage":0.9,"sustain_s":60},"notify":true}`),
    ).toBe(REFUSED);
    expect(
      (read(SettingsSchema, `{"poll_s":5,"thresholds":{"cpu":1,"mem":1.0,"storage":0.5,"sustain_s":60},"notify":true}`) as Settings)
        .thresholds.mem,
    ).toBe(1);
  });

  // The schemas carry OpenAPI metadata (`.describe`, `.meta`, `.openapi` refs); none of it changes what they read.
  test("the documented schemas read as serde did", () => {
    const enroll = `"code":"c","token_id":"a","token_secret":"b","fingerprint":"f","node":"n"`;
    expect(read(EnrollRequestSchema, `{${enroll},"url":null,"cluster":null}`)).toEqual({
      code: "c",
      token_id: "a",
      token_secret: "b",
      fingerprint: "f",
      node: "n",
      nodes: [],
    });
    expect(read(EnrollRequestSchema, `{${enroll},"nodes":[{"name":"a","fingerprint":"b","q":1}]}`)).toBe(REFUSED);
    expect(read(ThresholdsSchema, `{"cpu":1,"mem":0.9,"storage":0.9,"sustain_s":60,"z":2}`)).toBe(REFUSED);
    expect(query(GuestParamsSchema, "")).toEqual({});
    expect(query(GuestParamsSchema, "type=lxc")).toEqual({ type: "lxc" });
    expect(query(GuestParamsSchema, "type=")).toBe(REFUSED);
    expect(query(HistoryParamsSchema, "target=a")).toEqual({ target: "a" });
    expect(query(HistoryParamsSchema, "target=a&timeframe=day&cf=MAX")).toEqual({
      target: "a",
      timeframe: "day",
      cf: "MAX",
    });
    expect(query(HistoryParamsSchema, "target=a&timeframe=bad")).toBe(REFUSED);
    expect(query(TaskParamsSchema, "limit=-1")).toBe(REFUSED);
    expect(query(JournalParamsSchema, "node=a&lines=10")).toEqual({ node: "a", lines: 10 });
  });
});
