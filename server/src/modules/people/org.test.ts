import { describe, expect, test } from "bun:test";

import { nowTimestamp, uuidFromU128 } from "../../core/index.ts";
import type { Person } from "./model.ts";
import { buildOrgChart } from "./org.ts";

function person(id: string, name: string, managerId: string | null): Person {
  return {
    id,
    email: `${name}@example.org`,
    secondary_emails: [],
    name,
    title: null,
    department_id: null,
    team_ids: [],
    manager_id: managerId,
    phone: null,
    location: null,
    timezone: null,
    pronouns: null,
    bio: null,
    status_text: null,
    status_emoji: null,
    start_date: null,
    provisioning_status: "ready",
    active: true,
    joined_at: nowTimestamp(),
    invite: null,
    created_at: nowTimestamp(),
    updated_at: nowTimestamp(),
  };
}

describe("org", () => {
  test("reports_are_nested_under_the_manager_even_when_the_report_id_sorts_first", () => {
    const reportId = uuidFromU128(1n);
    const managerId = uuidFromU128(2n);
    const chart = buildOrgChart([person(reportId, "Report", managerId), person(managerId, "Manager", null)]);
    expect(chart.length).toBe(1);
    expect(chart[0]?.person.id).toBe(managerId);
    expect(chart[0]?.reports.length).toBe(1);
    expect(chart[0]?.reports[0]?.person.id).toBe(reportId);
  });

  test("missing_managers_and_cycles_remain_visible", () => {
    const missingManagerId = uuidFromU128(10n);
    const firstId = uuidFromU128(11n);
    const secondId = uuidFromU128(12n);
    const chart = buildOrgChart([
      person(firstId, "First", secondId),
      person(secondId, "Second", firstId),
      person(uuidFromU128(13n), "Orphan", missingManagerId),
    ]);
    const visible = chart.flatMap((root) => [root.person.id, ...root.reports.map((report) => report.person.id)]);
    expect(visible.length).toBe(3);
    expect(visible).toContain(firstId);
    expect(visible).toContain(secondId);
    expect(visible).toContain(uuidFromU128(13n));
  });
});
