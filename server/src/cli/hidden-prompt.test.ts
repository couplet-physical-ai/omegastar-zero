// The hidden password prompt of `omzero login`.
// A child process runs the prompt with standard input on a pipe and `isatty` answering true,
// so it takes the terminal branch.
// Readline then reads the same key bytes a terminal in raw mode passes on.
// Whether the terminal's echo comes back needs a real terminal and is not checked here.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let passwords: string[] = [];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/api/auth/login" && req.method === "POST") {
      const body = (await req.json()) as { password?: string };
      passwords.push(body.password ?? "");
      return Response.json({ session: "omz_s_sess", user: {} });
    }
    if (pathname === "/api/keys" && req.method === "POST") return Response.json({ id: "k1", token: "omz_k_person" }, { status: 201 });
    return new Response("", { status: 404 });
  },
});
const BASE = `http://127.0.0.1:${server.port}`;
afterAll(() => server.stop(true));

let home: string;
beforeEach(() => {
  passwords = [];
  home = mkdtempSync(join(tmpdir(), "omz-hidden-prompt-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

// Runs `login` for ada@example.com with no password given, so it asks for one, and types `keys` at the prompt.
// With `shell`, a shell starts the child and reports how it ended.
function typeAtPrompt(keys: string, shell = false): Bun.Subprocess<Blob, "pipe", "pipe"> {
  const code = `
    require("node:tty").isatty = () => true;
    const { login } = await import(${JSON.stringify(join(import.meta.dir, "account.ts"))});
    await login({ target: ${JSON.stringify(BASE)}, email: "ada@example.com", yes: false, passkey: false, google: false });
  `;
  const argv = shell ? ["sh", "-c", '"$0" -e "$1"; status=$?; exit $status', process.execPath, code] : [process.execPath, "-e", code];
  return Bun.spawn(argv, {
    env: { ...process.env, XDG_CONFIG_HOME: home, HOME: home, OMZ_PROFILE: "", OMZ_URL: "", OMZ_PASSWORD: "" },
    stdin: new Blob([keys]),
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("hidden password prompt", () => {
  test("Ctrl+D after typing does not submit, and Enter submits everything typed", async () => {
    const child = typeAtPrompt("pass\u0004word\r");
    expect(await child.exited).toBe(0);
    expect(passwords).toEqual(["password"]);
  });

  test("Ctrl+C ends the process by SIGINT and sends nothing", async () => {
    const child = typeAtPrompt("pass\u0003word\r");
    await child.exited;
    expect(child.signalCode).toBe("SIGINT");
    expect(passwords).toEqual([]);
  });

  test("Ctrl+C through a shell gives exit status 130", async () => {
    const child = typeAtPrompt("pass\u0003word\r", true);
    expect(await child.exited).toBe(130);
    expect(passwords).toEqual([]);
  });
});
