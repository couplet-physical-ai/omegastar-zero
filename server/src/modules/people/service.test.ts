import { describe, expect, test } from "bun:test";

import { AppState, Config, newId, OmzError, type PersonRef, setupAuthenticator } from "../../core/index.ts";
import { ChatRole } from "../chat/index.ts";
import {
  chatRole,
  deactivateServices,
  logDeactivationResult,
  provisionServices,
  provisioningFailed,
  splitName,
} from "./service.ts";

function testPerson(): PersonRef {
  return {
    id: newId(),
    email: "person@example.org",
    name: "Test Person",
  };
}

function unconfiguredState(): AppState {
  return AppState.new(Config.default(), [], setupAuthenticator);
}

describe("service", () => {
  test("split_name_uses_only_the_first_space", () => {
    expect(splitName("Ada Lovelace Byron")).toEqual(["Ada", "Lovelace Byron"]);
    expect(splitName("Ada")).toEqual(["Ada", ""]);
  });

  test("chat_role_uses_the_highest_matching_role", () => {
    expect(chatRole([])).toBe(ChatRole.Member);
    expect(chatRole(["guest"])).toBe(ChatRole.Guest);
    expect(chatRole(["admin"])).toBe(ChatRole.Admin);
    expect(chatRole(["owner"])).toBe(ChatRole.Owner);
    expect(chatRole(["guest", "owner"])).toBe(ChatRole.Owner);
  });

  test("provisioning_tracks_each_optional_service_failure", async () => {
    const state = unconfiguredState();
    const person = testPerson();
    const [chat, vault] = await provisionServices(state, person, ChatRole.Member);
    expect(chat.ok).toBe(false);
    expect(vault.ok).toBe(false);
    expect(provisioningFailed(person.id, chat, vault)).toBe(true);
    expect(provisioningFailed(person.id, { ok: true }, { ok: true })).toBe(false);
    expect(
      provisioningFailed(
        person.id,
        { ok: false, error: OmzError.badRequest("chat_failed", "chat failed") },
        { ok: true },
      ),
    ).toBe(true);
    expect(
      provisioningFailed(
        person.id,
        { ok: true },
        { ok: false, error: OmzError.badRequest("vault_failed", "vault failed") },
      ),
    ).toBe(true);
  });

  test("deactivation_calls_both_optional_services_and_reports_failures", async () => {
    const state = unconfiguredState();
    const person = testPerson();
    const [chat, vault] = await deactivateServices(state, person);
    expect(chat.ok).toBe(false);
    expect(vault.ok).toBe(false);
    expect(logDeactivationResult(person.id, "chat", chat)).toBe(true);
    expect(logDeactivationResult(person.id, "vault", vault)).toBe(true);
    expect(logDeactivationResult(person.id, "chat", { ok: true })).toBe(false);
  });
});
