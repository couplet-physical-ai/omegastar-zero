import { describe, expect, it } from "vitest";

import { EMPTY_FORM, newPersonPayload } from "./new-person";
import type { Department } from "./types";

const departments: Department[] = [{ id: "d-1", name: "Research" }];

describe("Add person request", () => {
  it("leaves out the department for No department and a blank job title", () => {
    const payload = newPersonPayload({ ...EMPTY_FORM, name: " Lin ", email: " lin@example.com ", title: "   " }, departments);
    expect(payload).toEqual({ name: "Lin", email: "lin@example.com", roles: ["member"], team_ids: [], manager_id: null });
    expect("department" in payload).toBe(false);
    expect("title" in payload).toBe(false);
  });

  it("sends the chosen department by name and the trimmed job title", () => {
    const payload = newPersonPayload({ ...EMPTY_FORM, name: "Lin", email: "lin@example.com", title: " Engineer ", departmentId: "d-1", teamId: "t-1", managerId: "m-1" }, departments, "pw-123456789");
    expect(payload).toEqual({
      name: "Lin",
      email: "lin@example.com",
      title: "Engineer",
      department: "Research",
      roles: ["member"],
      team_ids: ["t-1"],
      manager_id: "m-1",
      password: "pw-123456789",
    });
  });

  it("treats an id that matches no department as No department", () => {
    expect("department" in newPersonPayload({ ...EMPTY_FORM, name: "Lin", email: "lin@example.com", departmentId: "gone" }, departments)).toBe(false);
  });
});
