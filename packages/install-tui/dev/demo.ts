/** Demo data for screenshots and tests: documentation addresses (RFC 5737), a made-up token and fingerprint. */
import type { Facts } from "../src/facts";

export const DEMO_TOKEN = "q7Rk2vX9cLm4TzW8bN1sYd6hJf3GpA5eUo0iKxC7rVw";
export const DEMO_FINGERPRINT = "3f9a6c21d84b07e5a1c93f2e6b8d40a7c5e1f93b2d6a8c04e7b1d95f3a2c6e81";

export function pairingCode(hosts: string[], port: number, token: string, fingerprint: string): string {
  const json = JSON.stringify({ v: 1, h: hosts, p: port, t: token, f: fingerprint });
  return `OMZ1-${Buffer.from(json).toString("base64url")}`;
}

export const DEMO_CODE = pairingCode(["203.0.113.7", "10.0.0.5"], 7443, DEMO_TOKEN, DEMO_FINGERPRINT);

export const DEMO_FACTS: Facts = {
  host: "work-server",
  os: "Ubuntu 24.04.3 LTS",
  ips: ["10.0.0.5"],
  cpu: "4 cores · Intel Xeon Platinum 8488C",
  memory: "15.4 GiB",
  disk: "52 GB free of 61 GB",
  k3s: "1.31.4+k3s1",
};
