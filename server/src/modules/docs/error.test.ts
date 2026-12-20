import { describe, expect, test } from "bun:test";

import { Level } from "./caller.ts";
import {
  archived,
  idRetired,
  idTaken,
  levelRequired,
  pageNotFound,
  personalPrivate,
  principalForm,
  spaceNotFound,
  unknownPrincipals,
  verifiedRequired,
} from "./error.ts";

describe("error", () => {
  test("every refusal has its status and code", () => {
    const cases = [
      [verifiedRequired(), 403, "docs_verified_required"],
      [levelRequired(Level.Edit), 403, "docs_level_required"],
      [pageNotFound(), 404, "not_found"],
      [spaceNotFound(), 404, "not_found"],
      [idTaken(), 409, "docs_id_taken"],
      [idRetired(), 409, "docs_id_retired"],
      [archived(), 409, "docs_archived"],
      [personalPrivate(), 409, "docs_personal_space_private"],
      [principalForm([]), 422, "docs_principal_form"],
      [unknownPrincipals([]), 422, "docs_unknown_principals"],
    ] as const;
    for (const [error, status, code] of cases) {
      expect(error.status(), code).toBe(status);
      expect(error.body().error.code).toBe(code);
    }
  });

  test("messages name the level and every bad principal once sorted", () => {
    expect(levelRequired(Level.Comment).message).toBe("this needs comment access");
    const bad = ["b@example.com", "a", "b@example.com"];
    expect(principalForm(bad).message.endsWith(": a, b@example.com")).toBe(true);
    expect(unknownPrincipals(bad).message.endsWith(": a, b@example.com")).toBe(true);
  });
});
