import { describe, expect, test } from "bun:test";

import { domainSwitch, hostOf, switchTarget } from "./domain.ts";
import type { Profile } from "./file.ts";

function at(url: string): Profile {
  return { url, fingerprint: "ab".repeat(32) };
}

describe("domain", () => {
  test("hosts_come_out_of_https_urls_only", () => {
    expect(hostOf("https://203.0.113.7:7443")).toBe("203.0.113.7");
    expect(hostOf("https://[2001:db8::1]:7443/x")).toBe("2001:db8::1");
    expect(hostOf("https://work.example.com/")).toBe("work.example.com");
    expect(hostOf("http://work.example.com")).toBeUndefined();
  });

  test("only_address_profiles_move_and_only_to_a_dns_name", () => {
    const target = switchTarget(at("https://203.0.113.7:7443"), " https://work.example.com/ ");
    expect(target).toBe("https://work.example.com");
    const v6 = switchTarget(at("https://[2001:db8::1]:7443"), "https://work.example.com");
    expect(v6).toBe("https://work.example.com");
    for (const [from, to] of [
      ["https://old.example.com", "https://work.example.com"],
      ["https://203.0.113.7:7443", "http://work.example.com"],
      ["https://203.0.113.7:7443", "https://198.51.100.1"],
      ["https://203.0.113.7:7443", "https://localhost"],
      ["https://203.0.113.7:7443", "https://bad..example.com"],
      ["https://203.0.113.7:7443", "https://a_b.example.com"],
      ["https://203.0.113.7:7443", ""],
    ] as const) {
      expect([from, to, switchTarget(at(from), to)]).toEqual([from, to, undefined]);
    }
  });

  test("a_domain_that_does_not_verify_leaves_the_profile_alone", async () => {
    const profile = at("https://203.0.113.7:7443");
    expect(await domainSwitch(profile, "https://w2.example.invalid")).toBeUndefined();
    expect(await domainSwitch(profile, "https://198.51.100.1")).toBeUndefined();
  });
});
