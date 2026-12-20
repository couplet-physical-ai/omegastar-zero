// `omzero server google-lock-off`: the break-glass for the Google-only sign-in lock.
// Run as root on the server, it turns the lock off with the server's own config and database, so it works
// when nobody can sign in. Password and passkey sign-in come back.

import { Actor, AppState, audit, Config, Db, setupAuthenticator } from "../core/index.ts";
import { applyLockToKeycloak } from "../modules/identity/lock-kc.ts";
import { LOCK_SETTING, readLock, writeLock } from "../modules/identity/lock.ts";
import { rotateLockSecret } from "../modules/identity/lock-cookie.ts";

/// The audit action of the break-glass.
export const LOCK_OFF_ACTION = "access.google_lock_off";

/// Turns the lock off; `uid` is the caller's user id. Answers what it did, in a line.
export async function googleLockOff(configPath: string, uid: number | undefined = process.getuid?.()): Promise<string> {
  if (uid !== 0) {
    throw new Error("only root can turn the Google-only lock off: run sudo omzero server google-lock-off");
  }
  const config = Config.load(configPath);
  const url = config.databaseUrl;
  if (url === undefined) throw new Error(`${configPath} names no database, so the server has no lock to turn off`);
  const db = await Db.connect(url.expose());
  try {
    const state = AppState.new(config, [], setupAuthenticator);
    await state.attachDb(db);
    const lock = await readLock(state);
    // Already off: nothing to record, but Keycloak is still checked, in case an earlier run could not reach it.
    if (lock.enabled) {
      await db.sql.begin(async (tx) => {
        await writeLock(tx, { enabled: false, domains: lock.domains });
        await rotateLockSecret(tx);
        await audit.record(tx, Actor.localRoot(), LOCK_OFF_ACTION, LOCK_SETTING, { domains: lock.domains });
      });
    }
    try {
      await applyLockToKeycloak(state, { enabled: false, domains: lock.domains });
    } catch (error) {
      throw new Error(
        "the lock is off in the server, but Keycloak still sends sign-ins to Google; run this again once Keycloak runs",
        { cause: error },
      );
    }
    if (!lock.enabled) return "The Google-only lock was already off. Keycloak signs people in with a password or a passkey.";
    return "The Google-only lock is off. People can sign in with a password or a passkey again.";
  } finally {
    await db.close();
  }
}
