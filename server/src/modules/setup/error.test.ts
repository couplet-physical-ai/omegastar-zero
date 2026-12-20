import { describe, expect, test } from "bun:test";

import { OmzError, PoolTimedOut } from "../../core/index.ts";
import { RuntimeError } from "../../lib/runtime/error.ts";
import { UrlParseError } from "./database.ts";
import { CertificateError, Elapsed, SetupError, TlsError } from "./error.ts";

const osError = (code: string) => Object.assign(new Error(`${code}: x`), { code });

function hint(code: string): string {
  return new SetupError({ kind: "Invalid", code, message: "" }).toOmzError().body().error.hint;
}

function fields(error: SetupError) {
  return error.toOmzError().body().error;
}

describe("error", () => {
  test("errors map to their status and code", () => {
    const cases: [SetupError, number, string][] = [
      [new SetupError({ kind: "DatabaseUrl", reason: "no host" }), 400, "invalid_database_url"],
      [
        new SetupError({ kind: "DatabaseUrlSyntax", source: new UrlParseError("relative URL without a base") }),
        400,
        "invalid_database_url",
      ],
      [new SetupError({ kind: "DatabaseConnect", source: new PoolTimedOut() }), 400, "database_unreachable"],
      [new SetupError({ kind: "Invalid", code: "invalid_domain", message: "no" }), 400, "invalid_domain"],
      [new SetupError({ kind: "DatabaseCheck", code: "database_no_create", message: "no" }), 400, "database_no_create"],
      [new SetupError({ kind: "PinnedConfigured" }), 409, "pinned_certificate_configured"],
      [new SetupError({ kind: "WrongStep", step: "admin" }), 409, "setup_step_not_expected"],
      [new SetupError({ kind: "NotRoot" }), 500, "setup_failed"],
      [new SetupError({ kind: "Core", source: OmzError.notReady() }), 503, "not_ready"],
    ];
    for (const [error, status, code] of cases) {
      const mapped = error.toOmzError();
      expect(mapped.status()).toBe(status);
      expect(mapped.body().error.code).toBe(code);
    }
  });

  test("refused requests say what to send instead", () => {
    const expected: [string, string][] = [
      ["invalid_certificate", "PEM private key"],
      ["certificate_expired", "valid now"],
      ["invalid_domain", "work.example.com"],
      ["domain_required", "server.domain.set"],
      ["invalid_google_client", "Google Cloud console"],
      ["invalid_hostname", "host:port"],
      ["invalid_config", "API reference"],
    ];
    for (const [code, part] of expected) {
      expect(hint(code)).toContain(part);
    }
  });

  test("input failures land on their field", () => {
    const url = fields(new SetupError({ kind: "DatabaseUrl", reason: "no host" }).onField("url"));
    expect(url.code).toBe("invalid_database_url");
    expect(url.fields?.["url"]).toBe(
      "invalid database URL: no host. Use postgres://user:password@host:5432/database.",
    );
    const unreachable = fields(new SetupError({ kind: "DatabaseConnect", source: new PoolTimedOut() }).onField("url"));
    expect(unreachable.code).toBe("database_unreachable");
    // The advice the setup screen shows under the field, as v0.2.1 showed it under the form.
    expect(unreachable.fields?.["url"]).toEndWith(
      ". Check the host, port, user and password, and that the database accepts connections from this server.",
    );
    const check = fields(
      new SetupError({ kind: "DatabaseCheck", code: "database_no_create", message: "no" }).onField("url"),
    );
    expect(check.code).toBe("database_no_create");
    expect(check.fields?.["url"]).toBe("no. Use a role that owns the database, on PostgreSQL 14 or newer.");
    const cert = fields(
      new SetupError({ kind: "Field", code: "invalid_certificate", field: "cert_pem", message: "cert_pem is not PEM" }),
    );
    expect(cert.fields?.["cert_pem"]).toBe(
      "cert_pem is not PEM. Send the PEM certificate chain, leaf first, and the PEM private key that belongs to it.",
    );
    const plain = fields(new SetupError({ kind: "Invalid", code: "invalid_config", message: "bad" }).onField("x"));
    expect(plain.fields?.["x"]).toBe("bad");
    const kept = fields(new SetupError({ kind: "NotRoot" }).onField("url"));
    expect([kept.code, Object.keys(kept.fields ?? {}).length]).toEqual(["setup_failed", 0]);
  });

  test("a failed step says what to check", () => {
    const unreachable = new SetupError({ kind: "DatabaseConnect", source: new PoolTimedOut() }).advised();
    expect(unreachable).toStartWith("cannot connect to the database");
    expect(unreachable).toEndWith(
      ". Check the host, port, user and password, and that the database accepts connections from this server.",
    );
    const plain = new SetupError({ kind: "NotRoot" }).advised();
    expect(plain).toBe(new SetupError({ kind: "NotRoot" }).chain());
  });

  test("chain names every cause", () => {
    const error = new SetupError({ kind: "Spawn", command: "k3s kubectl", source: new Error("no such file") });
    expect(error.chain()).toBe("cannot run `k3s kubectl`: no such file");
  });

  // Beyond the Rust tests: every variant against tests/parity/golden/errors.json (status, code, hint, message).
  // The setup_step_not_expected and setup_failed texts are worded for people since 0.3.1, so they differ from the golden.
  test("every variant answers as the golden errors", () => {
    const failed = "Check the server log with `journalctl -u omegastar-zero`, then retry the step.";
    const cases: [SetupError, number, string, string, string][] = [
      [
        new SetupError({ kind: "DatabaseUrlSyntax", source: new UrlParseError("relative URL without a base") }),
        400,
        "invalid_database_url",
        "Use postgres://user:password@host:5432/database.",
        "invalid database URL: relative URL without a base",
      ],
      [
        new SetupError({ kind: "DatabaseUrl", reason: "no host" }),
        400,
        "invalid_database_url",
        "Use postgres://user:password@host:5432/database.",
        "invalid database URL: no host",
      ],
      [
        new SetupError({ kind: "DatabaseConnect", source: new PoolTimedOut() }),
        400,
        "database_unreachable",
        "Check the host, port, user and password, and that the database accepts connections from this server.",
        "cannot connect to the database: pool timed out while waiting for an open connection",
      ],
      [
        new SetupError({ kind: "DatabaseTimeout", seconds: 10, source: new Elapsed() }),
        400,
        "database_unreachable",
        "Check the host, port, user and password, and that the database accepts connections from this server.",
        "the database did not answer within 10 s: deadline has elapsed",
      ],
      [
        new SetupError({ kind: "DatabaseCheck", code: "database_too_old", message: "PostgreSQL 13.9 is too old" }),
        400,
        "database_too_old",
        "Use a role that owns the database, on PostgreSQL 14 or newer.",
        "PostgreSQL 13.9 is too old",
      ],
      [
        new SetupError({ kind: "Invalid", code: "setup_incomplete", message: "the domain is not configured yet" }),
        400,
        "setup_incomplete",
        "Check the request against the API reference.",
        "the domain is not configured yet",
      ],
      [
        new SetupError({ kind: "Invalid", code: "invalid_pairing_code", message: "/x: bad" }),
        400,
        "invalid_pairing_code",
        "Check the request against the API reference.",
        "/x: bad",
      ],
      [
        new SetupError({ kind: "WrongStep", step: "vaultwarden" }),
        409,
        "setup_step_not_expected",
        "Setup waits for another step first. `omzero setup status --wait` shows which one.",
        "the Vaultwarden step cannot run now",
      ],
      [
        new SetupError({ kind: "PinnedConfigured" }),
        409,
        "pinned_certificate_configured",
        "Replace the files tls_cert and tls_key name, then restart the server.",
        "the pinned certificate is tls_cert in server.toml, so the server does not replace it",
      ],
      [
        new SetupError({ kind: "File", path: "/x/setup.json", source: osError("ENOENT") }),
        500,
        "setup_failed",
        failed,
        "cannot read or write /x/setup.json: ENOENT: x",
      ],
      [
        new SetupError({ kind: "Toml", path: "/x.toml", source: new Error("bad key") }),
        500,
        "setup_failed",
        failed,
        "invalid /x.toml: bad key",
      ],
      [
        new SetupError({ kind: "Json", path: "/x.json", source: new Error("EOF") }),
        500,
        "setup_failed",
        failed,
        "invalid JSON in /x.json: EOF",
      ],
      [
        new SetupError({ kind: "Spawn", command: "k3s", source: osError("ENOENT") }),
        500,
        "setup_failed",
        failed,
        "cannot run `k3s`: ENOENT: x",
      ],
      [
        new SetupError({ kind: "Command", command: "k3s", output: "boom" }),
        500,
        "setup_failed",
        failed,
        "`k3s` failed: boom",
      ],
      [
        new SetupError({ kind: "Timeout", command: "k3s", seconds: 30 }),
        500,
        "setup_failed",
        failed,
        "`k3s` did not finish within 30 s",
      ],
      [
        new SetupError({ kind: "NotRoot" }),
        500,
        "setup_failed",
        failed,
        "the server must run as root to manage the service containers",
      ],
      [
        new SetupError({ kind: "Unhealthy", service: "keycloak", seconds: 600, logs: "\nlog" }),
        500,
        "setup_failed",
        failed,
        "keycloak did not become healthy within 600 s\nlog",
      ],
      [
        new SetupError({ kind: "Random", source: new Error("no entropy") }),
        500,
        "setup_failed",
        failed,
        "cannot create the random secrets: no entropy",
      ],
      [
        SetupError.from(new CertificateError("bad key")),
        500,
        "setup_failed",
        failed,
        "cannot generate a self-signed certificate: bad key",
      ],
      [
        new SetupError({ kind: "Pem", path: "/c.pem", source: new Error("bad base64") }),
        500,
        "setup_failed",
        failed,
        "cannot read PEM from /c.pem: bad base64",
      ],
      [
        new SetupError({ kind: "NoCertificate", path: "/c.pem" }),
        500,
        "setup_failed",
        failed,
        "/c.pem holds no certificate",
      ],
      [
        SetupError.from(new TlsError("no keys")),
        500,
        "setup_failed",
        failed,
        "the certificate and key do not make a TLS configuration: no keys",
      ],
      [
        SetupError.from(new RuntimeError({ kind: "Spawn", command: "k3s kubectl", source: osError("ENOENT") })),
        500,
        "setup_failed",
        failed,
        "cannot run `k3s kubectl`: ENOENT: x",
      ],
    ];
    for (const [error, status, code, expectedHint, message] of cases) {
      const body = error.toOmzError().body();
      expect([error.toOmzError().status(), body.error.code, body.error.hint, body.error.message]).toEqual([
        status,
        code,
        expectedHint,
        message,
      ]);
      expect(body.error.fields).toBeUndefined();
    }
    const core = SetupError.from(OmzError.notReady());
    expect(core.kind).toBe("Core");
    expect(core.message).toBe("the server is not set up yet");
    const field = new SetupError({ kind: "Field", code: "invalid_name", field: "name", message: "A name is required" });
    expect(field.toOmzError().body()).toEqual({
      error: {
        code: "invalid_name",
        message: "A name is required",
        hint: "Fix the fields named in error.fields and send the request again.",
        fields: { name: "A name is required" },
      },
    });
    expect(SetupError.from(field)).toBe(field);
  });

  test("setup errors name steps and next moves in words people know", () => {
    const early = new SetupError({ kind: "WrongStep", step: "sso" }).toOmzError();
    const { message, hint: next } = early.body().error;
    expect([early.status(), early.body().error.code]).toEqual([409, "setup_step_not_expected"]);
    expect(message).toBe("the sign-in step cannot run now");
    expect(`${message} ${next}`).not.toMatch(/Sso|GET \/api|`needs`/);
    expect(next).toContain("omzero setup status --wait");
    for (const [step, name] of [["database", "database"], ["domain", "domain"], ["admin", "first admin"]] as const) {
      expect(new SetupError({ kind: "WrongStep", step }).message).toBe(`the ${name} step cannot run now`);
    }
    const failed = new SetupError({ kind: "NotRoot" }).toOmzError();
    expect([failed.status(), failed.body().error.code]).toEqual([500, "setup_failed"]);
    expect(failed.body().error.hint).toContain("journalctl -u omegastar-zero");
  });
});
