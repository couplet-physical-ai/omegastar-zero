#!/usr/bin/env bun
// `deploy/k3s/drive/drive.yaml` is what the server applies on K3s for Drive; JSON documents are YAML too.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { K3S_CONFIG, sortKeys } from "../../core/index.ts";
import { images, K3s, ServiceSpec } from "../../lib/runtime/index.ts";
import { service } from "./engine.ts";

const MANIFEST_HEADER = `# What the server applies on K3s for Drive, in the namespace omz, rendered from the engine's service spec.
# The server applies it itself when an admin installs Drive; K3s pulls the images then. See docs/modules/drive.md.
# Values in angle brackets stand for the secrets the server makes, which it sends base64-encoded under \`data\`.
# After changing the spec or an image: OMZ_WRITE_MANIFESTS=1 bun test src/modules/drive/engine.test.ts (from server/)
`;

function readable(item: Record<string, unknown>): Record<string, unknown> {
  const data = item["data"];
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    delete item["data"];
    item["stringData"] = Object.fromEntries(Object.entries(data as Record<string, string>).map(([key, value]) => [key, Buffer.from(value, "base64").toString("utf8")]));
  }
  return item;
}

function renderedManifests(): string {
  const cluster = new K3s({ program: "k3s", config: K3S_CONFIG, namespace: "omz", access: "cluster_ip", nodeAddress: "127.0.0.1", storageClass: undefined });
  const spec = service({
    admin_password: "<engine-admin-password>",
    sync_url: "https://drive.example.com",
    issuer: "https://work.example.com/kc/realms/omz",
    insecure: false,
    aliases: null,
    storage_class: null,
    size_gib: 20,
  });
  let text = MANIFEST_HEADER;
  for (const item of cluster.manifests(spec, ServiceSpec.fingerprint(spec))) {
    text += "---\n";
    text += JSON.stringify(sortKeys(readable(item as Record<string, unknown>)), null, 2);
    text += "\n";
  }
  return text;
}

describe("drive engine manifests", () => {
  test("the manifests in deploy are what the server applies", () => {
    const path = join(import.meta.dir, "../../../../deploy/k3s/drive/drive.yaml");
    const rendered = renderedManifests();
    if (process.env["OMZ_WRITE_MANIFESTS"] !== undefined) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, rendered);
    }
    let checkedIn = "";
    try {
      checkedIn = readFileSync(path, "utf8");
    } catch {
      checkedIn = "";
    }
    expect(checkedIn === rendered, `${path} is out of date: OMZ_WRITE_MANIFESTS=1 bun test src/modules/drive/engine.test.ts`).toBe(true);
    expect(rendered).toContain(images.OPENCLOUD);
    expect(rendered).toContain('"Recreate"');
    // The default quota is OMZ's own setting, never the engine's environment: changing it restarts nothing.
    expect(rendered).not.toContain("GRAPH_SPACES_DEFAULT_QUOTA");
  });
});
