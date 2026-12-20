import { describe, expect, test } from "bun:test";

import { SocketAddr } from "../../core/index.ts";
import type { Endpoint } from "../../lib/runtime/index.ts";
import { advertise, endpoint, Meet, Saved } from "./service.ts";

describe("service", () => {
  test("the_bridge_advertises_saved_addresses_else_public_and_outgoing", () => {
    expect(advertise(["198.51.100.7"], "203.0.113.1", "10.0.0.4")).toEqual(["198.51.100.7"]);
    expect(advertise([], "203.0.113.1", "10.0.0.4")).toEqual(["203.0.113.1", "10.0.0.4"]);
    expect(advertise([], "10.0.0.4", "10.0.0.4")).toEqual(["10.0.0.4"]);
    expect(advertise([], "10.0.0.4", null)).toEqual(["10.0.0.4"]);
  });

  test("endpoints_are_found_by_port_name", () => {
    const addr = SocketAddr.parse("127.0.0.1:8680");
    const list: Endpoint[] = [
      { name: "colibri", addr: SocketAddr.parse("127.0.0.1:8681") },
      { name: "http", addr },
    ] as Endpoint[];
    expect(endpoint(list, "http")).toEqual(addr);
    expect(endpoint(list, "jicofo")).toBeNull();
  });

  test("meetings_name_themselves_in_the_domain_flow", () => {
    expect(new Meet().id()).toBe("meet");
    expect(new Meet().label()).toBe("Meetings");
    const old = Saved.parse(JSON.parse(`{"domain":"work.example.com"}`));
    expect(old.domain).toBe("work.example.com");
    expect(old.turn).toBe(false);
    expect(old.advertise_ips.length).toBe(0);
  });
});
