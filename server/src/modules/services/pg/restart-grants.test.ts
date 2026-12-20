// A start grants nothing: a module's default grants are made when it is installed or updated.
// A grant that is gone stays gone at every start. One an admin took away is gone.
// So is one v0.2.5 dropped at its own restarts, which its roles API did not list before the update.
// PostgreSQL with an in-memory Keycloak; returns early when `OMZ_TEST_DATABASE_URL` is unset.

import { describe, expect, test } from "bun:test";

import { AppState, Db } from "../../../core/index.ts";
import { kc, registerModule, spec as identitySpec, withdraw } from "../../identity/index.ts";
import { spec as platformSpec } from "../../platform/index.ts";
import { spec as servicesSpec, start } from "../index.ts";
import { moduleAccess, notifySend } from "../install.ts";
import { authenticate, fakeService, harness, manifest, running } from "./harness.ts";
import { servicesRealm } from "./realm.ts";

const ID = "zzhello";

/** Takes `names` out of `role`'s composites, as an admin does in Access, or as v0.2.5's restart did. */
async function strip(state: AppState, role: string, names: string[]): Promise<void> {
  const client = await kc.Keycloak.new(state);
  const url = client.url(["roles", role, "composites"]);
  const reps = await client.getJson<unknown[]>(url, "role");
  const doomed = reps.filter((rep) => names.includes(String((rep as Record<string, unknown>)["name"])));
  expect(doomed.length).toBe(names.length);
  await client.send(client.request("DELETE", url).json(doomed), "role");
}

describe("grants at start (PostgreSQL)", () => {
  test("a_restart_gives_back_no_grant_that_is_gone", async () => {
    const realm = servicesRealm();
    const h = await harness({ keycloak: realm.url });
    if (h === null) return;
    await using temp = h.temp;
    // Installed: the module's roles, the member default of its manifest, admin's and notify's grants.
    // A member's token carries what the member role holds, so a grant missing there answers 403 missing permission.
    const made = manifest(ID, { roles: { member: [`${ID}:read`] } });
    await running(h.state, made, fakeService(ID, []));
    await registerModule(h.state, notifySend());
    await registerModule(h.state, moduleAccess(made));
    temp.onDrop(() => withdraw(ID));
    const held = () => ({
      member: realm.composites("member").includes(`${ID}:read`),
      admin: realm.composites("admin").includes(`${ID}:admin`),
      notify: realm.composites("notify:admin").includes("notify:send"),
    });
    expect(held()).toEqual({ member: true, admin: true, notify: true });
    // An admin takes the member grant away on 0.3.0; v0.2.5's restarts took the other two.
    await strip(h.state, "member", [`${ID}:read`]);
    await strip(h.state, "admin", [`${ID}:admin`]);
    await strip(h.state, "notify:admin", ["notify:send"]);
    // The next start, with the access module: nothing comes back, in the first seconds or later.
    const state = new AppState(h.state.config(), [identitySpec(), servicesSpec(), platformSpec()], authenticate);
    await state.attachDb(await Db.connect(temp.url));
    temp.onDrop(() => state.db().close());
    start(state);
    try {
      for (let i = 0; i < 30 && !Object.values(held()).some(Boolean); i += 1) await Bun.sleep(100);
      expect(held()).toEqual({ member: false, admin: false, notify: false });
    } finally {
      state.startDrain();
    }
  }, 30_000);
});
