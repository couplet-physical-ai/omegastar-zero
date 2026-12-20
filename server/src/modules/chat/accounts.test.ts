import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OmzError } from "../../core/index.ts";
import { K3s } from "../../lib/runtime/index.ts";
import { ChatRole, OUTPUT_TAIL, UPDATES_CHANNEL, createRootRealm, shellQuote, zulipExec, zulipRole } from "./accounts.ts";

function cluster(program: string): K3s {
  return new K3s({
    program,
    config: "/etc/rancher/k3s/k3s.yaml",
    namespace: "omz",
    access: "cluster_ip",
    nodeAddress: "127.0.0.1",
    storageClass: undefined,
  });
}

function scratchDirectory(): string {
  const directory = join(tmpdir(), `chat-k3s-${crypto.randomUUID()}`);
  mkdirSync(directory);
  return directory;
}

describe("accounts", () => {
  test("zulip_roles_use_the_documented_numeric_values", () => {
    const cases: [ChatRole, number][] = [
      [ChatRole.Owner, 100],
      [ChatRole.Admin, 200],
      [ChatRole.Member, 400],
      [ChatRole.Guest, 600],
    ];
    for (const [role, expected] of cases) {
      expect(zulipRole(role)).toBe(expected);
    }
  });

  test("owner_email_is_shell_quoted_before_kubectl_exec", () => {
    expect(shellQuote("admin@example.test")).toBe("'admin@example.test'");
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
  });

  test("realm_creation_executes_all_commands_and_pipes_the_password", async () => {
    const directory = scratchDirectory();
    const executable = join(directory, "k3s");
    const log = join(directory, "commands.log");
    const passwordFile = join(directory, "password.txt");
    const script = `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shellQuote(log)}\ncase " $* " in *" -i "*) cat > ${shellQuote(passwordFile)} ;; esac\n`;
    writeFileSync(executable, script);
    chmodSync(executable, 0o700);

    const runtime = cluster(executable);
    await createRootRealm(runtime, "owner@example.test", "Mock Realm", "owner-password");

    const commands = readFileSync(log, "utf8").split("\n").filter((line) => line !== "");
    expect(commands.length).toBe(5);
    expect(commands[0]).toContain(" -i deployment/omz-chat -c zulip -- sh -c");
    expect(commands[1]).toContain("create_realm --string-id '' --password-file");
    expect(commands[1]).toContain("'Mock Realm' 'owner@example.test' 'Chat service'");
    expect(commands[2]).toContain("rm -f /tmp/omz-chat-owner-password");
    expect(commands[3]).toContain("change_user_role -r '' 'owner@example.test' can_create_users");
    // A new realm's "Zulip" channel is renamed; the command is argv, the owner a Python string literal.
    expect(commands[4]).toContain("runuser -u zulip -- env -C /home/zulip/deployments/current ./manage.py shell -c");
    expect(commands[4]).toContain(`name='Zulip'`);
    expect(commands[4]).toContain(`delivery_email="owner@example.test"`);
    expect(commands[4]).toContain(`do_rename_stream(stream, "${UPDATES_CHANNEL}", owner)`);
    expect(readFileSync(passwordFile, "utf8")).toBe("owner-password");
    rmSync(directory, { recursive: true });
  });

  test("failed_commands_keep_the_end_of_their_output", async () => {
    const directory = scratchDirectory();
    const executable = join(directory, "k3s");
    const script = `#!/bin/sh\nprintf 'x%.0s' $(seq ${OUTPUT_TAIL})\necho ' realm exists'\necho 'boom' >&2\nexit 3\n`;
    writeFileSync(executable, script);
    chmodSync(executable, 0o700);

    const runtime = cluster(executable);
    const error = await zulipExec(runtime, ["true"], null).then(
      () => {
        throw new Error("zulipExec succeeded");
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(OmzError);
    const body = (error as OmzError).body();
    expect(body.error.code).toBe("chat_realm_bootstrap_failed");
    const tailText = `${"x".repeat(OUTPUT_TAIL - 14)} realm exists`;
    expect(body.error.message).toBe(
      `the Zulip realm bootstrap command failed (exit status: 3)\nstdout: ${tailText}\nstderr: boom`,
    );
    rmSync(directory, { recursive: true });
  });
});
