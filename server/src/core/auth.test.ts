import { describe, expect, test } from "bun:test";

import { Actor } from "./actor.ts";
import { setupAuthenticator } from "./auth.ts";
import { Config, Secret } from "./config.ts";
import { OmzError } from "./error.ts";
import { AppState } from "./state.ts";

function state(token?: string): AppState {
  const config = Config.default();
  config.setupToken = token === undefined ? undefined : new Secret(token);
  return new AppState(config, [], setupAuthenticator);
}

function headers(authorization: string): Headers {
  return new Headers({ authorization });
}

async function kind(promise: Promise<Actor>): Promise<string> {
  try {
    return (await promise).kind();
  } catch (error) {
    return error instanceof OmzError ? `error:${error.kind}` : "error";
  }
}

describe("auth", () => {
  test("setup token makes a setup actor only in setup mode", async () => {
    const s = state("s3cret");
    const good = headers("Setup s3cret");
    expect(await kind(setupAuthenticator(s, good))).toBe("setup");
    expect(await kind(setupAuthenticator(s, headers("Setup wrong")))).toBe("error:unauthorized");
    s.setMode("ready");
    expect(await kind(setupAuthenticator(s, good))).toBe("error:unauthorized");
  });

  test("other credentials are anonymous here", async () => {
    const s = state("s3cret");
    for (const value of ["Bearer omz_abc", "Basic eA=="]) {
      expect(await kind(setupAuthenticator(s, headers(value)))).toBe("anonymous");
    }
    expect(await kind(setupAuthenticator(s, new Headers()))).toBe("anonymous");
  });

  test("no configured token rejects setup credentials", async () => {
    expect(await kind(setupAuthenticator(state(), headers("Setup anything")))).toBe("error:unauthorized");
  });

  test("a value that is not visible ASCII is no credential", async () => {
    expect(await kind(setupAuthenticator(state("s3cret"), headers("Setup s3cr\u00e9t")))).toBe("anonymous");
  });
});
