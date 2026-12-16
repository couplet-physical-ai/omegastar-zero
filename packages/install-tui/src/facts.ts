import { readFileSync, statfsSync } from "node:fs";
import { cpus, hostname, networkInterfaces, totalmem } from "node:os";

/** What the screen shows about the machine it runs on. Every field is optional: show what is known. */
export interface Facts {
  host?: string;
  os?: string;
  ips?: string[];
  cpu?: string;
  memory?: string;
  disk?: string;
  k3s?: string;
}

function osName(): string | undefined {
  try {
    const text = readFileSync("/etc/os-release", "utf8");
    return /^PRETTY_NAME="?([^"\n]+)"?$/m.exec(text)?.[1];
  } catch {
    return undefined;
  }
}

function addresses(): string[] {
  const found: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (!entry.internal && entry.family === "IPv4" && !entry.address.startsWith("169.254.")) found.push(entry.address);
    }
  }
  return found;
}

function cpuText(): string | undefined {
  const list = cpus();
  if (list.length === 0) return undefined;
  const model = (list[0]?.model ?? "")
    .replace(/\((R|TM)\)/g, "")
    .replace(/\s+CPU\b|\s+Processor\b/g, "")
    .replace(/@.*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  return model ? `${list.length} cores · ${model}` : `${list.length} cores`;
}

function diskText(): string | undefined {
  for (const path of ["/var/lib/rancher", "/var/lib", "/"]) {
    try {
      const stats = statfsSync(path);
      const free = (stats.bavail * stats.bsize) / 1e9;
      const total = (stats.blocks * stats.bsize) / 1e9;
      return `${free.toFixed(0)} GB free of ${total.toFixed(0)} GB`;
    } catch {
      // try the next path
    }
  }
  return undefined;
}

/** `k3s version v1.31.4+k3s1 (a1b2c3d4)` → `1.31.4+k3s1`; undefined when K3s is missing or slow. */
export async function k3sVersion(): Promise<string | undefined> {
  try {
    const child = Bun.spawn(["k3s", "--version"], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => child.kill(), 2000);
    const text = await new Response(child.stdout).text();
    clearTimeout(timer);
    return /v?(\d+\.\d+(\.\d+)?(\+k3s\d+)?)/.exec(text)?.[1];
  } catch {
    return undefined;
  }
}

/** Facts read from this machine. `OMZ_TUI_DEMO_FACTS` (JSON) replaces them, for screenshots. */
export function localFacts(): Facts {
  const demo = process.env.OMZ_TUI_DEMO_FACTS;
  if (demo) {
    try {
      return JSON.parse(demo) as Facts;
    } catch {
      return {};
    }
  }
  return {
    host: hostname(),
    os: osName(),
    ips: addresses(),
    cpu: cpuText(),
    memory: `${(totalmem() / 1024 ** 3).toFixed(1)} GiB`,
    disk: diskText(),
  };
}
