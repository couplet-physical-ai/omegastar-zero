// Where an enrolling node calls back, and with which pin, when the server has a domain with a private certificate.
// The admin's command and the script the node fetches must agree: both are pinned.
// The script posts back where the node fetched it from.

import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type AppState, Config } from "../../core/index.ts";
import { createOrLoad, names, parseCustom, type ServerTls } from "../setup/tls.ts";
import { certificateParams, certificatePem, createSelfSigned, EcKey } from "../setup/x509.ts";

const DOMAIN = "work.example.com";
const dirs: string[] = [];
let tls: ServerTls | undefined;

await mock.module("../setup/index.ts", () => ({
  running: () => (tls === undefined ? undefined : { currentDomain: () => DOMAIN, address: () => "10.0.0.5", tls: () => tls }),
}));
const { base, pin } = await import("./enroll.ts");

afterEach(() => {
  tls = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function privateDomain(): Promise<Config> {
  const made = Config.default();
  made.dataDir = mkdtempSync(join(tmpdir(), "omz-base-"));
  dirs.push(made.dataDir);
  tls = await createOrLoad(made, names([]));
  const params = certificateParams([DOMAIN]);
  params.notBefore = Date.UTC(2020, 0, 1);
  params.notAfter = Date.UTC(2090, 0, 1);
  const key = EcKey.generate("P-384");
  tls.resolver().setCustom(parseCustom(certificatePem(await createSelfSigned(params, key, "0.14")), key.pem()));
  return made;
}

const state = (made: Config) => ({ config: () => made }) as unknown as AppState;

describe("enrolling against a domain with an uploaded certificate", () => {
  test("the admin's command calls the domain, pinned to the uploaded certificate", async () => {
    const made = await privateDomain();
    const target = base(state(made), "admin.example.org", null);
    expect(target.url).toBe(`https://${DOMAIN}`);
    expect(target.pin).not.toBeNull();
    expect(target.pin).not.toBe(pin(made));
    // the node fetching the script from the domain gets the same pin
    expect(base(state(made), DOMAIN, null, true)).toEqual(target);
  });

  test("the command for another address is pinned to the server's own certificate, and so is its script", async () => {
    const made = await privateDomain();
    const command = base(state(made), "admin.example.org", "10.0.0.5:7443");
    expect(command).toEqual({ url: "https://10.0.0.5:7443", pin: pin(made) });
    // the node fetched the script from that address: it posts back there, not to the domain
    expect(base(state(made), "10.0.0.5:7443", null, true)).toEqual(command);
  });
});
