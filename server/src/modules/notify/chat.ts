import { type AppState, logger } from "../../core/index.ts";
import { registerPushToken } from "../chat/index.ts";
import { background, moduleEnabled } from "./send.ts";

const log = logger("omz_notify::chat");

/** The app id Zulip stores with the stand-in push token of every person. */
export const APP_ID = "org.omegastarzero.inbox";

const FOLLOWED = new Set<string>();

/** The people whose chat notifications already reach the bouncer in this server run. */
export function followed(): Set<string> {
  return FOLLOWED;
}

/** The stand-in token Zulip keeps for `person`: their id in hex, which Zulip accepts as an APNs token. */
export function token(person: string): string {
  return person.replaceAll("-", "").toLowerCase();
}

/**
 * Makes sure Zulip offers `person`'s chat notifications to the bouncer, once per server run.
 * Zulip only does so for people with a push token, so it gets a stand-in token per person;
 * the bouncer then fans out to that person's real devices and inbox.
 */
export function follow(state: AppState, person: string): void {
  const chatOn = moduleEnabled(state, "chat");
  if (!chatOn || FOLLOWED.has(person)) {
    return;
  }
  FOLLOWED.add(person);
  background(state, async (signal) => {
    try {
      signal.throwIfAborted();
      await registerPushToken(state, person, token(person), APP_ID);
      log.info("chat notifications follow this person", { person });
    } catch (error) {
      log.debug("cannot register the chat push token yet", { error: String(error), person });
      FOLLOWED.delete(person);
    }
  });
}
