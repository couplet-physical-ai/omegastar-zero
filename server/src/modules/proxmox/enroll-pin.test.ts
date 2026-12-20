// The enroll command pins the server unless its certificate comes from the public ACME authority.
// Version 0.2.5 never pinned a domain, so a node refused a domain with a private or uploaded certificate.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Config } from "../../core/index.ts";
import { createOrLoad, names, parseCustom, type ServerTls } from "../setup/tls.ts";
import { certificateParams, certificatePem, createSelfSigned, EcKey, type KeyPair } from "../setup/x509.ts";
import { command, pin, pinFor, script } from "./enroll.ts";

const DOMAIN = "work.example.com";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function config(): Config {
  const made = Config.default();
  made.dataDir = mkdtempSync(join(tmpdir(), "omz-pin-"));
  dirs.push(made.dataDir);
  return made;
}

async function pair(subject: string[]): Promise<KeyPair> {
  const params = certificateParams(subject);
  params.notBefore = Date.UTC(2020, 0, 1);
  params.notAfter = Date.UTC(2090, 0, 1);
  const key = EcKey.generate("P-384");
  return { cert: certificatePem(await createSelfSigned(params, key, "0.14")), key: key.pem() };
}

async function server(made: Config): Promise<ServerTls> {
  return createOrLoad(made, names([]));
}

describe("the pin for a node calling the server at a domain", () => {
  test("a certificate from the public ACME authority needs no pin", async () => {
    const made = config();
    const tls = await server(made);
    const issued = await pair([DOMAIN]);
    tls.resolver().setIssuer(DOMAIN, { resolve: () => issued }, undefined);
    expect(pinFor(tls.resolver(), made, DOMAIN)).toBeNull();
    expect(command({ url: `https://${DOMAIN}`, pin: null }, "CODE")).toStartWith("s=$(curl -fsSL https://");
  });

  test("a certificate from a private ACME authority is pinned by its own key", async () => {
    const made = config();
    const issued = await pair([DOMAIN]);
    made.acme.caRoot = join(made.dataDir, "private-root.pem");
    writeFileSync(made.acme.caRoot, issued.cert);
    const tls = await server(made);
    tls.resolver().setIssuer(DOMAIN, { resolve: () => issued }, undefined);
    const got = pinFor(tls.resolver(), made, DOMAIN);
    expect(got).toMatch(/^sha256\/\/[A-Za-z0-9+/]+=*$/);
    expect(got).not.toBe(pin(made));
    expect(command({ url: `https://${DOMAIN}`, pin: got }, "CODE")).toBe(
      `s=$(curl -fsSLk --pinnedpubkey '${got}' https://${DOMAIN}/api/v1/proxmox/enroll.sh) && bash -c "$s" enroll.sh CODE`,
    );
    expect(script({ url: `https://${DOMAIN}`, pin: got })).toContain(got ?? "missing");
  });

  test("an uploaded certificate is pinned by its key, for the domain and for a name its wildcard covers", async () => {
    const made = config();
    const tls = await server(made);
    const uploaded = await pair([DOMAIN, `*.${DOMAIN}`]);
    tls.resolver().setCustom(parseCustom(uploaded.cert, uploaded.key));
    const got = pinFor(tls.resolver(), made, DOMAIN);
    expect(got).not.toBeNull();
    expect(got).not.toBe(pin(made));
    expect(pinFor(tls.resolver(), made, `pve.${DOMAIN}`)).toBe(got);
  });

  test("a domain with no certificate yet, and any address, get the server's pinned certificate", async () => {
    const made = config();
    const tls = await server(made);
    const uploaded = await pair([DOMAIN]);
    tls.resolver().setCustom(parseCustom(uploaded.cert, uploaded.key));
    expect(pinFor(tls.resolver(), made, "other.example.org")).toBe(pin(made));
    expect(pinFor(tls.resolver(), made, "10.0.0.5")).toBe(pin(made));
  });
});
