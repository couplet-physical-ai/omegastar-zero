import { describe, expect, test } from "bun:test";

import pkg from "../package.json" with { type: "json" };
import { type Route, route } from "./main.ts";

const MAIN = new URL("./main.ts", import.meta.url).pathname;
const DEFAULT = "/etc/omegastar-zero/server.toml";

function run(...args: string[]) {
  const started = performance.now();
  const out = Bun.spawnSync([process.execPath, MAIN, ...args], { stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  return {
    stdout: out.stdout.toString(),
    stderr: out.stderr.toString(),
    code: out.exitCode,
    ms: performance.now() - started,
  };
}

describe("omzero entry", () => {
  test("--version and version print what clap printed", () => {
    for (const args of [["--version"], ["-V"], ["version"], ["--json", "version"], ["version", "--local"]]) {
      const out = run(...args);
      expect(out.stdout).toBe(`omzero ${pkg.version}\n`);
      expect(out.stderr).toBe("");
      expect(out.code).toBe(0);
    }
  });

  test("--version starts fast", () => {
    run("--version");
    const best = Math.min(...[0, 1, 2].map(() => run("--version").ms));
    expect(best).toBeLessThan(200);
  });

  test("serve takes --config, then OMZ_CONFIG, then the default path", () => {
    expect(route(["serve"], {}, DEFAULT)).toEqual({ kind: "serve", config: DEFAULT });
    expect(route(["serve"], { OMZ_CONFIG: "/tmp/a.toml" }, DEFAULT)).toEqual({ kind: "serve", config: "/tmp/a.toml" });
    expect(route(["serve", "--config", "/x.toml"], { OMZ_CONFIG: "/a" }, DEFAULT)).toEqual({
      kind: "serve",
      config: "/x.toml",
    });
    expect(route(["serve", "--config=/y.toml"], {}, DEFAULT)).toEqual({ kind: "serve", config: "/y.toml" });
    expect(route(["serve", "--config", "-"], {}, DEFAULT)).toEqual({ kind: "serve", config: "-" });
  });

  test("global flags go anywhere, once", () => {
    const serve: Route = { kind: "serve", config: "/c" };
    expect(route(["--json", "serve", "--config", "/c"], {}, DEFAULT)).toEqual(serve);
    expect(route(["--local", "--json", "serve", "--config=/c"], {}, DEFAULT)).toEqual(serve);
    expect(route(["serve", "--config", "/c", "--local"], {}, DEFAULT)).toEqual(serve);
    expect(route(["--json", "--json", "serve"], {}, DEFAULT)).toEqual({ kind: "cli" });
    expect(route(["--json", "serve", "--json"], {}, DEFAULT)).toEqual({ kind: "cli" });
    expect(route(["--local", "--version", "anything"], {}, DEFAULT)).toEqual({ kind: "version" });
    expect(route(["version", "--json", "--json"], {}, DEFAULT)).toEqual({ kind: "cli" });
  });

  test("everything clap rejects or helps with goes to the CLI", () => {
    for (const argv of [
      [],
      ["--help"],
      ["serve", "--help"],
      ["serve", "--version"],
      ["serve", "--config"],
      ["serve", "--config", "--json"],
      ["serve", "--config="],
      ["serve", "--config", "/a", "--config", "/b"],
      ["serve", "extra"],
      ["serve", "--"],
      ["version", "extra"],
      ["version", "--version"],
      ["--bogus", "--version"],
      ["--json=true", "serve"],
      ["status"],
      ["people", "list"],
    ]) {
      expect(route(argv, {}, DEFAULT)).toEqual({ kind: "cli" });
    }
    // clap hands an empty OMZ_CONFIG to the path parser, which rejects it.
    expect(route(["serve"], { OMZ_CONFIG: "" }, DEFAULT)).toEqual({ kind: "cli" });
  });
});
