import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Probe, Turn, advice, firewalldBlocks, portTaken, ufwBlocks } from "./firewall.ts";

const UFW_OPEN =
  "Status: active\n\nTo                         Action      From\n--                         ------      ----\n22/tcp                     ALLOW       Anywhere\n10000/udp                  ALLOW       Anywhere\n";
const UFW_CLOSED =
  "Status: active\n\nTo                         Action      From\n--                         ------      ----\n22/tcp                     ALLOW       Anywhere\n10000/udp                  DENY        Anywhere\n";

describe("tests", () => {
  test("ufw_blocks_only_when_active_without_an_allow_rule", () => {
    expect(ufwBlocks(UFW_OPEN, 10000, "udp")).toBe(false);
    expect(ufwBlocks(UFW_CLOSED, 10000, "udp")).toBe(true);
    expect(ufwBlocks(UFW_OPEN, 3478, "tcp")).toBe(true);
    expect(ufwBlocks("Status: inactive\n", 10000, "udp")).toBe(false);
    expect(ufwBlocks("Status: active\n110000/udp ALLOW Anywhere\n", 10000, "udp")).toBe(true);
  });

  test("firewalld_blocks_ports_it_does_not_list", () => {
    expect(firewalldBlocks("443/tcp 10000/udp\n", 10000, "udp")).toBe(false);
    expect(firewalldBlocks("443/tcp 10000/tcp\n", 10000, "udp")).toBe(true);
    expect(firewalldBlocks("", 3478, "tcp")).toBe(true);
  });

  test("advice_names_the_media_port_and_each_blocking_firewall", () => {
    const quiet = advice(Probe.default(), Turn.Off);
    expect(quiet.length).toBe(1);
    expect(quiet.every((line) => line.includes("UDP port 10000"))).toBe(true);
    const turn = advice(Probe.default(), Turn.On);
    expect(turn.length).toBe(2);
    expect(turn.some((line) => line.includes("TCP port 3478"))).toBe(true);
    const blocked = advice(
      {
        ufw: UFW_CLOSED,
        firewalld_ports: "443/tcp",
        media_port_taken: true,
      },
      Turn.On,
    );
    expect(blocked.some((l) => l.includes("sudo ufw allow 10000/udp"))).toBe(true);
    expect(blocked.some((l) => l.includes("sudo ufw allow 3478/tcp"))).toBe(true);
    expect(blocked.some((l) => l.includes("--add-port=10000/udp"))).toBe(true);
    expect(blocked.some((l) => l.includes("--add-port=3478/tcp"))).toBe(true);
    expect(blocked.some((l) => l.includes("Another program"))).toBe(true);
    expect(blocked.length).toBe(7);
    const open = advice(
      {
        ufw: UFW_OPEN,
        firewalld_ports: "10000/udp",
        media_port_taken: false,
      },
      Turn.Off,
    );
    expect(open.length).toBe(1);
    expect(Turn.from(true)).toBe(Turn.On);
    expect(Turn.from(false)).toBe(Turn.Off);
  });

  test("a_held_port_is_seen_and_a_free_one_is_not", async () => {
    const held = await Bun.udpSocket({ hostname: "0.0.0.0", port: 0 });
    const port = held.port;
    expect(await portTaken(port)).toBe(true);
    held.close();
    expect(await portTaken(port)).toBe(false);
  });

  test("the_firewall_tools_are_asked_at_the_same_time", async () => {
    const dir = await mkdtemp(join(tmpdir(), "meet-firewall-"));
    // Each tool marks that it started, then answers only once the other one has started too.
    // Asked one after the other, the first would give up waiting and fail.
    const wait = (mark: string): string =>
      `i=0; while [ ! -e ${dir}/${mark} ]; do i=$((i+1)); [ $i -gt 300 ] && exit 1; sleep 0.01; done`;
    await writeFile(join(dir, "ufw"), `#!/bin/sh\ntouch ${dir}/ufw-asked\n${wait("state-asked")}\nprintf '${UFW_CLOSED.replaceAll("\n", "\\n")}'\n`);
    await writeFile(
      join(dir, "firewall-cmd"),
      `#!/bin/sh\necho "$1" >> ${dir}/calls\ncase "$1" in\n--state) touch ${dir}/state-asked; ${wait("ufw-asked")}; echo running;;\n` +
        `--list-ports) echo 443/tcp;;\n*) exit 2;;\nesac\n`,
    );
    await chmod(join(dir, "ufw"), 0o755);
    await chmod(join(dir, "firewall-cmd"), 0o755);
    // Bun looks programs up on the PATH it started with, so the probe runs in a child that starts with the stubs.
    const ask = async (): Promise<unknown> => {
      const script = `const { probe } = await import(${JSON.stringify(import.meta.resolve("./firewall.ts"))}); ` +
        "process.stdout.write(JSON.stringify(await probe('Ready')));";
      const child = Bun.spawn([process.execPath, "-e", script], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
        stdout: "pipe",
        stderr: "inherit",
      });
      const [text] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return JSON.parse(text);
    };
    try {
      expect(await ask()).toEqual({ ufw: UFW_CLOSED, firewalld_ports: "443/tcp\n", media_port_taken: false });
      expect(await readFile(join(dir, "calls"), "utf8")).toBe("--state\n--list-ports\n");
      // firewalld is only asked for its ports when it runs; ufw still answers (its mark is there).
      await writeFile(join(dir, "firewall-cmd"), `#!/bin/sh\necho "$1" >> ${dir}/calls\nexit 1\n`);
      await rm(join(dir, "calls"));
      expect(await ask()).toEqual({ ufw: UFW_CLOSED, firewalld_ports: null, media_port_taken: false });
      expect(await readFile(join(dir, "calls"), "utf8")).toBe("--state\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 10_000);
});
