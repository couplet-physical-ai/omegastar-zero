import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { adminEmailOk, adminServerCodes, databaseServerCodes, databaseUrlProblem, domainServerCodes, MIN_ADMIN_PASSWORD, validDomain } from "./rules";

const crate = (file: string) => readFileSync(new URL(`../../../crates/omz-setup/src/${file}`, import.meta.url), "utf8");
const api = crate("api.rs");
const database = crate("database.rs");
const errors = crate("error.rs");

describe("setup rules follow the server", () => {
  it("uses the limits and codes of api.rs", () => {
    expect(api).toContain(`input.password.chars().count() < ${MIN_ADMIN_PASSWORD}`);
    expect(api).toContain("(1..=63).contains(&label.len())");
    expect(api).toContain("domain.len() <= 253");
    for (const code of [...Object.keys(adminServerCodes), ...Object.keys(domainServerCodes)]) expect(api).toContain(`"${code}"`);
  });

  it("places every database code the server sends", () => {
    for (const code of Object.keys(databaseServerCodes)) expect(`${database}${errors}`).toContain(`"${code}"`);
    expect(database).toContain(`"postgres" | "postgresql"`);
  });

  it("takes the domains valid_domain takes", () => {
    for (const text of ["work.example.com", " Work.Example.COM. ", "xn--bcher-kva.example", "a-b.example.io", `${"a".repeat(63)}.example.com`]) {
      expect(validDomain(text), text).toBe(true);
    }
    const longName = `${Array(25).fill("abcdefghij").join(".")}.com`;
    for (const text of ["localhost", "203.0.113.7", "-a.example.com", "a-.example.com", "a..example.com", "a_b.example.com", "work example.com", `${"a".repeat(64)}.example.com`, longName]) {
      expect(validDomain(text), text).toBe(false);
    }
  });

  it("reads connection strings as Dsn::parse does", () => {
    expect(databaseUrlProblem("postgres://u:p@db.example.com:5432/work")).toBeNull();
    expect(databaseUrlProblem("postgresql://u@[::1]/work?sslmode=require")).toBeNull();
    expect(databaseUrlProblem("mysql://u:p@h/db")).toContain("postgres://");
    expect(databaseUrlProblem("postgres:///db")).toContain("no host");
    expect(databaseUrlProblem("postgres://h/db")).toContain("no user");
    expect(databaseUrlProblem("postgres://u:p@h")).toContain("no database");
    expect(databaseUrlProblem("postgres://u:p@h/a/b")).toContain("no database");
  });

  it("checks the admin's email as check_admin does", () => {
    expect(adminEmailOk("a@example.com")).toBe(true);
    expect(adminEmailOk("@example.com")).toBe(false);
    expect(adminEmailOk("a@localhost")).toBe(false);
  });
});
