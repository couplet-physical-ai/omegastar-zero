import { expect, test } from "bun:test";

import { ProxmoxError } from "./error.ts";

test("input checks land on their field and other failures keep their answer", () => {
  const fingerprint = new ProxmoxError({ kind: "Fingerprint" }).onField("fingerprint");
  expect(fingerprint.kind).toBe("invalid");
  expect(fingerprint.body().error.code).toBe("invalid_fingerprint");
  expect(Object.keys(fingerprint.body().error.fields ?? {})).toContain("fingerprint");
  const address = new ProxmoxError({ kind: "Address", address: "localhost" });
  expect(Object.keys(address.onField("address").body().error.fields ?? {})).toHaveLength(1);
  const expired = new ProxmoxError({ kind: "CodeExpired" }).onField("code");
  expect(expired.kind).toBe("domain");
  expect(expired.body().error.code).toBe("code_expired");
});

test("messages carry every source and codes follow the variant", () => {
  const unreachable = new ProxmoxError({
    kind: "Unreachable",
    url: "https://pve.lan:8006/",
    source: new Error("request failed", { cause: new Error("refused") }),
  });
  expect(unreachable.message).toBe("cannot reach the Proxmox host at https://pve.lan:8006/");
  expect(unreachable.chain()).toBe(
    "cannot reach the Proxmox host at https://pve.lan:8006/: request failed: refused",
  );
  expect(unreachable.code()).toBe("host_unreachable");
  const pve = new ProxmoxError({ kind: "Pve", status: 500, message: "boom" });
  expect(pve.message).toBe("Proxmox answered 500: boom");
  expect(pve.toOmz().body().error).toMatchObject({
    code: "pve_error",
    message: "Proxmox answered 500: boom",
  });
});
