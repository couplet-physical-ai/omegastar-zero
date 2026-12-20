import { describe, expect, test } from "bun:test";

import { Layout } from "../../../lib/update/layout.ts";

// testing.ts stands in for the modules other threads port; the code under test is imported after it.
await import("../testing.ts");

const { adoptListenStore, install } = await import("./apply.ts");
type Machine = import("./apply.ts").Machine;

function machine(unit: string | undefined, exe: string | undefined): Machine {
  return { root: true, unit, exe };
}

/// `install(&m).unwrap_err()`.
function why(m: Machine): string {
  const found = install(m);
  if (found.ok) throw new Error("installs");
  return found.error;
}

describe("update apply", () => {
  test("only a root service run from an installed release updates itself", () => {
    const unit = "omegastar-zero.service";
    expect(install(machine(unit, "/opt/omz/versions/0.2.4+aaaaaaaa/omzero"))).toEqual({
      ok: true,
      value: { layout: new Layout("/opt/omz"), unit: "omegastar-zero.service", legacy: false },
    });
    expect(install(machine(unit, "/usr/local/bin/omzero"))).toEqual({
      ok: true,
      value: { layout: Layout.standard(), unit: "omegastar-zero.service", legacy: true },
    });
    expect(why(machine(undefined, "/usr/local/bin/omzero"))).toContain("systemd service");
    const user = { ...machine(unit, "/usr/local/bin/omzero"), root: false };
    expect(why(user)).toContain("root");
    expect(why(machine(unit, undefined))).toContain("executable");
    expect(why(machine(unit, "/home/me/omz/target/debug/omzero"))).toContain("target/debug/omzero");
  });

  // Beyond the Rust tests: the listening socket drop-in follows the self-update rule, and needs a `current` release.
  test("only a root service run from a versioned release keeps its sockets in systemd", async () => {
    const unit = "omegastar-zero.service";
    const release = "/opt/omz/versions/0.3.0+aaaaaaaa/omzero";
    expect(await adoptListenStore(machine(undefined, release))).toBe(false);
    expect(await adoptListenStore({ root: false, unit, exe: release })).toBe(false);
    expect(await adoptListenStore(machine(unit, "/home/me/omzero"))).toBe(false);
    // An install from before versioned directories has no `current` release yet.
    expect(await adoptListenStore(machine(unit, "/usr/local/bin/omzero"))).toBe(false);
  });
});
