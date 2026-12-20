// The firewall preflight: what keeps browsers from sending meeting media to this server.
// It reads the host firewall (ufw, firewalld) and whether another program holds the media port.
// It cannot see a router or a cloud security group, so it always names the port to open there.

import type { Health } from "../../lib/runtime/index.ts";
import { MEDIA_PORT, TURN_PORT } from "./pod.ts";

/** How long a firewall tool gets to answer, in milliseconds. */
const QUICK = 5000;

/** Whether the pod runs a TURN server, which needs its own port. */
export type Turn = "Off" | "On";
export const Turn = {
  Off: "Off",
  On: "On",
  /** `impl From<bool> for Turn`. */
  from(on: boolean): Turn {
    return on ? "On" : "Off";
  },
} as const;

/** What the host firewalls answered; `null` where the tool is missing or did not answer. */
export interface Probe {
  /** `ufw status` output. */
  ufw: string | null;
  /** `firewall-cmd --state` succeeded and `--list-ports` printed this. */
  firewalld_ports: string | null;
  /** Another program holds the media port, and the meeting pod is not running. */
  media_port_taken: boolean;
}
export const Probe = {
  /** `Probe::default()`. */
  default(): Probe {
    return { ufw: null, firewalld_ports: null, media_port_taken: false };
  },
} as const;

/** Rust's `char::is_whitespace`: the Unicode `White_Space` property. */
/** `str::eq_ignore_ascii_case` against an ASCII `expected`. */
function eqIgnoreAsciiCase(text: string, expected: string): boolean {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase()) === expected.toLowerCase();
}

/** Whether `ufw status` shows an active firewall without a rule that allows `port`/`protocol`. */
export function ufwBlocks(status: string, port: number, protocol: string): boolean {
  const active = status.split(/\r?\n/).some((line) => eqIgnoreAsciiCase(line.trim(), "status: active"));
  const rule = `${port}/${protocol}`;
  const allowed = status.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[0] === rule && line.includes("ALLOW"));
  return active && !allowed;
}

/** Whether `firewall-cmd --list-ports` output lacks `port`/`protocol`. */
export function firewalldBlocks(ports: string, port: number, protocol: string): boolean {
  const rule = `${port}/${protocol}`;
  return !ports.split(/\s+/).some((open) => open === rule);
}

/** Advice for the firewall state `found` by `probe`, with TURN on or off. */
export function advice(found: Probe, turn: Turn): string[] {
  const list = [
    `Meetings carry audio and video on UDP port ${MEDIA_PORT}: open it to this server in any ` +
      "router or cloud firewall (on a home network, forward it on the router for people outside).",
  ];
  const wanted: Array<[number, string]> = [[MEDIA_PORT, "udp"]];
  if (turn === Turn.On) {
    list.push(
      `TURN is on: also open TCP port ${TURN_PORT}, for people on networks that block UDP.`,
    );
    wanted.push([TURN_PORT, "tcp"]);
  }
  for (const [port, protocol] of wanted) {
    if (found.ufw !== null && ufwBlocks(found.ufw, port, protocol)) {
      list.push(
        `ufw is on and does not allow ${port}/${protocol}: run \`sudo ufw allow ${port}/${protocol}\`.`,
      );
    }
    if (found.firewalld_ports !== null && firewalldBlocks(found.firewalld_ports, port, protocol)) {
      list.push(
        `firewalld does not allow ${port}/${protocol}: run \`sudo firewall-cmd --permanent ` +
          `--add-port=${port}/${protocol} && sudo firewall-cmd --reload\`.`,
      );
    }
  }
  if (found.media_port_taken) {
    list.push(
      `Another program already uses UDP port ${MEDIA_PORT}; stop it, or meetings cannot carry ` +
        "audio and video.",
    );
  }
  return list;
}

/** Whether binding UDP `port` on every IPv4 address fails because something holds it. */
export async function portTaken(port: number): Promise<boolean> {
  try {
    const socket = await Bun.udpSocket({ hostname: "0.0.0.0", port });
    socket.close();
    return false;
  } catch (error) {
    return (error as { code?: unknown } | null)?.code === "EADDRINUSE";
  }
}

/** The standard output of `program args`, when it runs and succeeds in time. */
async function output(program: string, args: string[]): Promise<string | null> {
  // The deadline kills the program, as tokio's `kill_on_drop` does when the timeout drops it.
  const deadline = AbortSignal.timeout(QUICK);
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([program, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      signal: deadline,
      killSignal: "SIGKILL",
    });
  } catch {
    return null;
  }
  const expired = new Promise<null>((resolve) => {
    deadline.addEventListener("abort", () => resolve(null), { once: true });
  });
  const finished = Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
    child.exited,
  ]).then(([stdout]) => ({ stdout, success: child.exitCode === 0 }));
  try {
    const done = await Promise.race([finished, expired]);
    if (done === null || !done.success) {
      return null;
    }
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(done.stdout);
  } catch {
    child.kill("SIGKILL");
    return null;
  }
}

/** The open firewalld ports, when firewalld runs. */
async function firewalldPorts(): Promise<string | null> {
  return (await output("firewall-cmd", ["--state"])) === null ? null : output("firewall-cmd", ["--list-ports"]);
}

/**
 * Reads the host firewalls; `health` is the meeting pod's, which holds the media port itself when ready.
 * The tools do not depend on each other, so they run at the same time and the thread never waits on them.
 * `health` may still be on its way: the tools start at once and only the media port check waits for it.
 */
export async function probe(health: Health | null | PromiseLike<Health | null>): Promise<Probe> {
  const [ufw, firewalld, mediaPortTaken] = await Promise.all([
    output("ufw", ["status"]),
    firewalldPorts(),
    Promise.resolve(health).then((found) => found !== "Ready" && portTaken(MEDIA_PORT)),
  ]);
  return { ufw, firewalld_ports: firewalld, media_port_taken: mediaPortTaken };
}
