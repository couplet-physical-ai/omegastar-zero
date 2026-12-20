import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import type { OmzError } from "../../core/index.ts";
import { images } from "../../lib/runtime/index.ts";
import type { hostnames } from "../setup/index.ts";
import {
  DEFAULT_UPSTREAM,
  SiteConfig,
  backupFiles,
  backupIds,
  baseUrl,
  checkCompany,
  core,
  rollToPin,
  viewUrl,
} from "./engine.ts";
import type { Roll } from "./engine.ts";
import { ErpError } from "./model.ts";
import type { JobOutput } from "./service.ts";
import { Sso } from "./sso.ts";
import type { Company, Engine } from "./store.ts";

/** The image v0.2.1 servers migrated their books on, before this release pinned {@link PIN}. */
const OLD = "ghcr.io/couplet-physical-ai/omz-erp:16.63.0-2";
const PIN = images.ERP;

/** How the fake engine's migration ends. */
type Migration = "Succeeds" | "Fails";

/** An engine whose books were migrated on `image`, that records each step it is asked for. */
class Fake implements Roll {
  #image: string | null;
  #steps: string[] = [];

  constructor(
    image: string | null,
    private readonly migration: Migration,
  ) {
    this.#image = image;
  }

  private did(step: string): Promise<void> {
    this.#steps.push(step);
    return Promise.resolve();
  }

  steps(): string[] {
    return this.#steps.splice(0);
  }

  image(): string | null {
    return this.#image;
  }

  start(): Promise<boolean> {
    return rollToPin(this, this.image(), PIN);
  }

  pull(): Promise<void> {
    return this.did("pull");
  }

  up(): Promise<void> {
    return this.did("up");
  }

  ready(): Promise<void> {
    return this.did("ready");
  }

  migrate(): Promise<JobOutput> {
    this.#steps.push("migrate");
    return Promise.resolve({ success: this.migration === "Succeeds", log: "migrated" });
  }

  record(image: string): Promise<void> {
    this.#image = image;
    return this.did("record");
  }
}

async function fails(work: Promise<unknown>): Promise<boolean> {
  try {
    await work;
    return false;
  } catch {
    return true;
  }
}

function engineDefault(): Engine {
  return {
    phase: "absent",
    enabled: false,
    step: null,
    error: null,
    company: null,
    url: null,
    upstream: null,
    image: null,
    installed_at: null,
    secrets: null,
  };
}

function company(name: string): Company {
  return { name, abbr: null, currency: null, country: null, timezone: null };
}

describe("engine", () => {
  test("an erp on the old image rolls to the pin and migrates once", async () => {
    const engine = new Fake(OLD, "Succeeds");
    expect(await engine.start()).toBe(true);
    expect(engine.steps()).toEqual(["pull", "up", "ready", "migrate", "record"]);
    expect(engine.image()).toBe(PIN);
    // The next start finds the books on the pin: it applies the service and migrates nothing.
    expect(await engine.start()).toBe(false);
    expect(engine.steps()).toEqual(["up"]);
  });

  test("a failed migration keeps the old image so the next start migrates again", async () => {
    const engine = new Fake(OLD, "Fails");
    expect(await fails(engine.start())).toBe(true);
    expect(engine.steps()).toEqual(["pull", "up", "ready", "migrate"]);
    expect(engine.image()).toBe(OLD);
    expect(await fails(engine.start())).toBe(true);
    expect(engine.steps()).toEqual(["pull", "up", "ready", "migrate"]);
    // Books never recorded on an image are migrated too.
    const fresh = new Fake(null, "Succeeds");
    expect(await fresh.start()).toBe(true);
    expect(fresh.steps()).toEqual(["pull", "up", "ready", "migrate", "record"]);
  });

  test("install names a missing company name and keeps erp fields", () => {
    expect(() => checkCompany(company("Example Books"))).not.toThrow();
    let missing: { code?: string; fields?: Record<string, string> } = {};
    try {
      checkCompany(company(" "));
    } catch (error) {
      missing = error as { code?: string; fields?: Record<string, string> };
    }
    expect(missing.code).toBe("erp_invalid");
    expect(Object.keys(missing.fields ?? {})).toEqual(["company.name"]);
    expect(missing.fields?.["company.name"]).toBe("A company name is required");
    const named: OmzError = core(ErpError.field("qty", "is required"));
    expect(named.kind).toBe("invalid");
    expect(Object.keys(named.fields ?? {})).toEqual(["qty"]);
    expect(named.fields?.["qty"]).toBe("is required");
  });

  test("the erp is called at its upstream", () => {
    const engine = engineDefault();
    expect(baseUrl(engine)).toBe(`http://${DEFAULT_UPSTREAM}`);
    engine.upstream = "10.43.0.9:8580";
    expect(baseUrl(engine)).toBe("http://10.43.0.9:8580");
  });

  test("people open the host or the dedicated port", () => {
    const entry: hostnames.Entry = {
      service: "erp",
      prefix: "erp",
      upstream: "127.0.0.1:8580",
      port: 7447,
    };
    const address = "192.0.2.4";
    expect(viewUrl(entry, "example.com", address)).toBe("https://erp.example.com");
    expect(viewUrl(entry, null, address)).toBe("https://192.0.2.4:7447");
  });

  test("backups are listed by time stamp", () => {
    const listing =
      "20261216_101500-erp_local-database.sql.gz\n20261216_101500-erp_local-files.tar\n" +
      "20261215_090000-erp_local-database.sql.gz\nnotes.txt\n12-database.sql.gz\n";
    expect(backupIds(listing)).toEqual(["20261215_090000", "20261216_101500"]);
    expect(backupIds("")).toEqual([]);
    expect(backupFiles(listing, "20261216_101500")).toEqual([
      "20261216_101500-erp_local-database.sql.gz",
      "20261216_101500-erp_local-files.tar",
    ]);
    expect(backupFiles("20261216_101500-x/y\n", "20261216_101500")).toEqual([]);
  });

  test("the site config carries every part", () => {
    const works: Company = { ...company("Example Works"), currency: "USD" };
    const sso = new Sso({ clientId: "omz-erp", clientSecret: "s", baseUrl: "b", authorizeUrl: "a" });
    const map = { "erp:read": ["OMZ Reader"] };
    const config = new SiteConfig({
      company: works,
      url: "https://erp.example.com",
      sso,
      hook: ["http://h", "k"],
      roleMap: map,
    }).json("Issue") as Record<string, Record<string, unknown> | string | boolean | null>;
    expect((config["company"] as Record<string, unknown>)["name"]).toBe("Example Works");
    expect(config["host_name"]).toBe("https://erp.example.com");
    expect((config["sso"] as Record<string, unknown>)["client_id"]).toBe("omz-erp");
    expect(config["hooks"]).toEqual({ url: "http://h", secret: "k" });
    expect(config["role_map"]).toEqual(map);
    expect(config["issue_service_key"]).toBe(true);
    const bare = new SiteConfig().json("Keep");
    expect(bare["company"] === null && bare["sso"] === null && bare["hooks"] === null).toBe(true);
    expect(bare["issue_service_key"]).toBe(false);
  });
});
