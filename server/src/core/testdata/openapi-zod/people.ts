//! The people module's fragment of v0.2.5 declared with the registry, as `codegen.ts` writes it from the golden
//! (test data: proves a module of medium size generates the same bytes).

import { z } from "zod";

import { moduleOpenApi, OpenApiRegistry } from "../../openapi-zod.ts";
import type { OpenApi } from "../../openapi.ts";

const registry = new OpenApiRegistry();

export const S_AcceptInvite: z.ZodType = registry.register("AcceptInvite", z.strictObject({
  "token": z.string(),
  "password": z.string().openapi({"description":"The one-time password from `people.invite_open`."}),
  "email": z.string().nullable().openapi({"description":"A different email, when the invite lets the person change it."}).optional(),
  "new_password": z.string().nullable().openapi({"description":"The person's own password."}).optional(),
}).openapi({"description":"Accepting an invite. Without `new_password` the answer is 403 `password_change_required`."}));

export const S_InviteOptions: z.ZodType = registry.register("InviteOptions", z.strictObject({
  "email_editable": z.boolean().nullable().openapi({"description":"Whether the person may change the email on the invite page; false when left out."}).optional(),
  "expires_in_days": z.int().min(0).nullable().openapi({"format":"int32","description":"Days the link works, 1 to 30; 7 when left out."}).optional(),
}).openapi({"description":"How an invite link is made."}));

export const S_CreatePerson: z.ZodType = registry.register("CreatePerson", z.strictObject({
  "name": z.string(),
  "email": z.string(),
  "department": z.string().nullable().openapi({"description":"Department by name, as listed by `people.departments_list`. Blank means none."}).optional(),
  "department_id": z.uuid().nullable().openapi({"description":"Department by id, as editing a person takes it. Wins over `department` when both are sent."}).optional(),
  "invite": z.union([
    S_InviteOptions.openapi({"description":"How the invite link is made when no `password` is given; the answer then carries the link."}),
    z.null(),
  ]).optional(),
  "manager_id": z.uuid().nullable().optional(),
  "password": z.string().nullable().optional(),
  "roles": z.array(z.string()).optional(),
  "team_ids": z.array(z.uuid()).optional(),
  "title": z.string().nullable().openapi({"description":"Job title. Blank means none."}).optional(),
}));

export const S_InviteState: z.ZodType = registry.register("InviteState", z.enum(["open","expired"]).openapi({"description":"Whether a waiting invite link still works."}));

export const S_InviteStatus: z.ZodType = registry.register("InviteStatus", z.object({
  "id": z.uuid(),
  "state": S_InviteState,
  "email_editable": z.boolean(),
  "created_at": z.iso.datetime(),
  "expires_at": z.iso.datetime(),
}).openapi({"description":"The latest invite link of a person who has not joined, without the link itself."}));

export const S_Person: z.ZodType = registry.register("Person", z.object({
  "id": z.uuid(),
  "email": z.string().openapi({"description":"The primary email: sign-in, notifications and every bundled service use it."}),
  "secondary_emails": z.array(z.string()).openapi({"description":"Other emails that also sign in and find the person, lowercased, in order."}),
  "name": z.string(),
  "team_ids": z.array(z.uuid()),
  "provisioning_status": z.string(),
  "active": z.boolean(),
  "created_at": z.iso.datetime(),
  "updated_at": z.iso.datetime(),
  "bio": z.string().nullable().optional(),
  "department_id": z.uuid().nullable().optional(),
  "invite": z.union([
    S_InviteStatus.openapi({"description":"The invite link waiting for the person, while they have not joined."}),
    z.null(),
  ]).optional(),
  "joined_at": z.iso.datetime().nullable().openapi({"description":"When the person first set their password through an invite, or was added with one; `null` while invited."}).optional(),
  "location": z.string().nullable().optional(),
  "manager_id": z.uuid().nullable().optional(),
  "phone": z.string().nullable().optional(),
  "pronouns": z.string().nullable().optional(),
  "start_date": z.iso.date().nullable().optional(),
  "status_emoji": z.string().nullable().optional(),
  "status_text": z.string().nullable().optional(),
  "timezone": z.string().nullable().optional(),
  "title": z.string().nullable().optional(),
}));

export const S_IssuedInvite: z.ZodType = registry.register("IssuedInvite", z.object({
  "id": z.uuid(),
  "url": z.string().openapi({"description":"`https://<server>/join/<token>`: one link that signs the person in once."}),
  "email_editable": z.boolean(),
  "expires_at": z.iso.datetime(),
}).openapi({"description":"A new invite link. The link is shown only here; the server keeps a hash of its token."}));

export const S_CreatedPerson: z.ZodType = registry.register("CreatedPerson", S_Person.and(z.object({
  "invite_link": z.union([
    S_IssuedInvite,
    z.null(),
  ]).optional(),
})).openapi({"description":"A created person, with the invite link when they were added without a password."}));

export const S_DepartmentWrite: z.ZodType = registry.register("DepartmentWrite", z.strictObject({
  "name": z.string(),
  "description": z.string().nullable().optional(),
  "lead_id": z.uuid().nullable().optional(),
}));

export const S_EmailWrite: z.ZodType = registry.register("EmailWrite", z.strictObject({
  "email": z.string(),
}));

export const S_GroupMetadataUpdate: z.ZodType = registry.register("GroupMetadataUpdate", z.strictObject({
  "description": z.string(),
  "lead_id": z.uuid().nullable().optional(),
}));

export const S_GroupSummary: z.ZodType = registry.register("GroupSummary", z.object({
  "id": z.uuid(),
  "name": z.string(),
  "description": z.string().nullable().optional(),
  "lead_id": z.uuid().nullable().optional(),
}));

export const S_GroupPage: z.ZodType = registry.register("GroupPage", z.object({
  "items": z.array(S_GroupSummary),
  "next_cursor": z.string().nullable().optional(),
}).openapi({"description":"Every team or department in one page: `next_cursor` is always null."}));

export const S_InviteToken: z.ZodType = registry.register("InviteToken", z.strictObject({
  "token": z.string(),
}).openapi({"description":"The token from an invite link, `/join/<token>`."}));

export const S_InviteView: z.ZodType = registry.register("InviteView", z.object({
  "name": z.string(),
  "email": z.string(),
  "email_editable": z.boolean(),
  "expires_at": z.iso.datetime(),
  "server": z.string().openapi({"description":"The host people open the server at, such as `work.example.com`."}),
  "password": z.string(),
  "invited_by": z.string().nullable().openapi({"description":"Who made the link, when known."}).optional(),
}).openapi({"description":"What the invite page shows. `password` is the link's one-time password, for a hidden field."}));

export const S_Me: z.ZodType = registry.register("Me", z.object({
  "id": z.uuid(),
  "email": z.string(),
  "name": z.string(),
  "roles": z.array(z.string()),
  "permissions": z.array(z.string()),
  "photo_url": z.string().nullable().optional(),
}).openapi({"description":"The signed-in person, as `GET /api/me` returns it."}));

export const S_LoginAnswer: z.ZodType = registry.register("LoginAnswer", z.object({
  "session": z.string(),
  "user": S_Me,
}).openapi({"description":"A new session: the token is also set as the `omz_session` cookie."}));

export const S_OrgNode: z.ZodType = registry.register("OrgNode", z.object({
  "person": S_Person,
  "reports": z.array(z.lazy(() => S_OrgNode)),
}));

export const S_OrgChart: z.ZodType = registry.register("OrgChart", z.object({
  "items": z.array(z.lazy(() => S_OrgNode)),
  "next_cursor": z.string().nullable().optional(),
}).openapi({"description":"The roots of the org chart; the whole tree comes in one answer."}));

export const S_PersonEmail: z.ZodType = registry.register("PersonEmail", z.object({
  "email": z.string(),
  "primary": z.boolean().openapi({"description":"The one email used for notifications, the ERP, Sign and the bundled services."}),
}).openapi({"description":"One of a person's emails."}));

export const S_PersonEmails: z.ZodType = registry.register("PersonEmails", z.object({
  "items": z.array(S_PersonEmail),
  "next_cursor": z.string().nullable().optional(),
}).openapi({"description":"Every email of a person, the primary one first; `next_cursor` is always null."}));

export const S_PersonPage: z.ZodType = registry.register("PersonPage", z.object({
  "items": z.array(S_Person),
  "next_cursor": z.string().nullable().optional(),
}));

export const S_PhotoMetadata: z.ZodType = registry.register("PhotoMetadata", z.object({
  "id": z.uuid(),
  "content_type": z.string(),
  "version": z.int().openapi({"format":"int32"}),
}));

export const S_PhotoUploadForm: z.ZodType = registry.register("PhotoUploadForm", z.object({
  "file": z.string().openapi({"format":"binary"}),
}));

export const S_TeamMembers: z.ZodType = registry.register("TeamMembers", z.object({
  "team_id": z.uuid(),
  "items": z.array(S_Person),
  "next_cursor": z.string().nullable().optional(),
}));

export const S_TeamWrite: z.ZodType = registry.register("TeamWrite", z.strictObject({
  "name": z.string(),
  "description": z.string().nullable().optional(),
  "lead_id": z.uuid().nullable().optional(),
}));

export const S_UpdatePerson: z.ZodType = registry.register("UpdatePerson", z.strictObject({
  "bio": z.string().nullable().optional(),
  "department_id": z.uuid().nullable().optional(),
  "location": z.string().nullable().optional(),
  "manager_id": z.uuid().nullable().optional(),
  "name": z.string().nullable().optional(),
  "phone": z.string().nullable().optional(),
  "pronouns": z.string().nullable().optional(),
  "start_date": z.iso.date().nullable().optional(),
  "status_emoji": z.string().nullable().optional(),
  "status_text": z.string().nullable().optional(),
  "timezone": z.string().nullable().optional(),
  "title": z.string().nullable().optional(),
}));

registry.registerPath({
  method: "get",
  path: "/api/v1/people",
  tags: ["people"],
  summary: "List people with search, filters, and keyset paging",
  operationId: "people.list",
  request: {
    query: z.object({
      "q": z.string().optional(),
      "team_id": z.uuid().optional(),
      "department_id": z.uuid().optional(),
      "manager_id": z.uuid().optional(),
      "active": z.boolean().optional(),
      "limit": z.int().min(0).openapi({"format":"int32"}).optional(),
      "cursor": z.string().optional(),
    }),
  },
  responses: {
    "200": { description: "A page of people", content: { "application/json": { schema: S_PersonPage } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/people",
  tags: ["people"],
  summary: "Create an identity account and directory profile",
  description: "Without `password` the person is invited: the answer's `invite_link.url` is one link that signs them in once and makes them choose a password. `invite` sets how long it works and whether they may change the email.",
  operationId: "people.create",
  request: {
    body: {
      content: {
        "application/json": { schema: S_CreatePerson },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "The created person, with the invite link when invited", content: { "application/json": { schema: S_CreatedPerson } } },
    "409": { description: "email_taken: the email is already a person's" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/people/departments",
  tags: ["people"],
  summary: "List departments from identity groups",
  operationId: "people.departments_list",
  responses: {
    "200": { description: "Departments", content: { "application/json": { schema: S_GroupPage } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/people/departments",
  tags: ["people"],
  summary: "Create a department identity group and metadata row",
  operationId: "people.departments_create",
  request: {
    body: {
      content: {
        "application/json": { schema: S_DepartmentWrite },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "Created department", content: { "application/json": { schema: S_GroupSummary } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/people/departments/{id}",
  tags: ["people"],
  summary: "Delete a department group and metadata row",
  operationId: "people.departments_delete",
  request: {
    params: z.object({
      "id": z.uuid().openapi({ param: {"description":"Department group id"} }),
    }),
  },
  responses: {
    "204": { description: "Department deleted" },
  },
});

registry.registerPath({
  method: "patch",
  path: "/api/v1/people/departments/{id}",
  tags: ["people"],
  summary: "Update department description and lead",
  operationId: "people.departments_update",
  request: {
    params: z.object({
      "id": z.uuid().openapi({ param: {"description":"Department group id"} }),
    }),
    body: {
      content: {
        "application/json": { schema: S_GroupMetadataUpdate },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "Updated department", content: { "application/json": { schema: S_GroupSummary } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/people/invites/accept",
  tags: ["people"],
  summary: "Sign in with an invite link and choose a password (no sign-in needed)",
  description: "Without `new_password` the answer is 403 `password_change_required`, as `auth.login` answers a temporary password. With it the person's password is set, the link is used up and the answer is a session, as `auth.login` gives.",
  operationId: "people.invite_accept",
  request: {
    body: {
      content: {
        "application/json": { schema: S_AcceptInvite },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "Signed in", content: { "application/json": { schema: S_LoginAnswer } } },
    "401": { description: "The one-time password does not match the link" },
    "403": { description: "password_change_required" },
    "409": { description: "email_taken" },
    "410": { description: "invite_used, invite_expired or invite_revoked" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/people/invites/open",
  tags: ["people"],
  summary: "Read an invite link (no sign-in needed)",
  description: "What the `/join/<token>` page shows: the person's name and email, whether they may change the email, and the link's one-time password for `people.invite_accept`.",
  operationId: "people.invite_open",
  "x-omz-read-only": true,
  request: {
    body: {
      content: {
        "application/json": { schema: S_InviteToken },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: S_InviteView } } },
    "404": { description: "No invite has this token" },
    "410": { description: "invite_used, invite_expired or invite_revoked" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/people/org-chart",
  tags: ["people"],
  summary: "Get the active people tree from manager links",
  operationId: "people.org_chart",
  responses: {
    "200": { description: "Org chart roots", content: { "application/json": { schema: S_OrgChart } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/people/teams",
  tags: ["people"],
  summary: "List teams from identity groups",
  operationId: "people.teams_list",
  responses: {
    "200": { description: "Teams", content: { "application/json": { schema: S_GroupPage } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/people/teams",
  tags: ["people"],
  summary: "Create a team identity group and metadata row",
  operationId: "people.teams_create",
  request: {
    body: {
      content: {
        "application/json": { schema: S_TeamWrite },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "Created team", content: { "application/json": { schema: S_GroupSummary } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/people/teams/{team_id}",
  tags: ["people"],
  summary: "Delete a team group and metadata row",
  operationId: "people.teams_delete",
  request: {
    params: z.object({
      "team_id": z.uuid().openapi({ param: {"description":"Team group id"} }),
    }),
  },
  responses: {
    "204": { description: "Team deleted" },
  },
});

registry.registerPath({
  method: "patch",
  path: "/api/v1/people/teams/{team_id}",
  tags: ["people"],
  summary: "Update team description and lead",
  operationId: "people.teams_update",
  request: {
    params: z.object({
      "team_id": z.uuid().openapi({ param: {"description":"Team group id"} }),
    }),
    body: {
      content: {
        "application/json": { schema: S_GroupMetadataUpdate },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "Updated team", content: { "application/json": { schema: S_GroupSummary } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/people/teams/{team_id}/members",
  tags: ["people"],
  summary: "List active members of a team",
  operationId: "people.team_members",
  request: {
    params: z.object({
      "team_id": z.uuid().openapi({ param: {"description":"Team group id"} }),
    }),
  },
  responses: {
    "200": { description: "Team members", content: { "application/json": { schema: S_TeamMembers } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/v1/people/teams/{team_id}/members/{person_id}",
  tags: ["people"],
  summary: "Add a person to a team",
  operationId: "people.team_member_add",
  request: {
    params: z.object({
      "team_id": z.uuid().openapi({ param: {"description":"Team group id"} }),
      "person_id": z.uuid().openapi({ param: {"description":"Identity user id"} }),
    }),
  },
  responses: {
    "204": { description: "Member added" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/people/teams/{team_id}/members/{person_id}",
  tags: ["people"],
  summary: "Remove a person from a team",
  operationId: "people.team_member_remove",
  request: {
    params: z.object({
      "team_id": z.uuid().openapi({ param: {"description":"Team group id"} }),
      "person_id": z.uuid().openapi({ param: {"description":"Identity user id"} }),
    }),
  },
  responses: {
    "204": { description: "Member removed" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/people/{id}",
  tags: ["people"],
  summary: "Get a person by identity id",
  operationId: "people.get",
  request: {
    params: z.object({
      "id": z.uuid().openapi({ param: {"description":"Identity user id"} }),
    }),
  },
  responses: {
    "200": { description: "The person", content: { "application/json": { schema: S_Person } } },
    "404": { description: "Person not found" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/people/{id}",
  tags: ["people"],
  summary: "Delete a person, their account and their bundled service accounts",
  description: "For good: the identity account, the chat and vault accounts, the profile with its emails, invites, photo and team and department places. Reports keep a blank manager. Pages, comments and other things the person made stay and show a deleted user as their author. An active person can be deleted without being deactivated first.",
  operationId: "people.delete",
  "x-omz-destructive": true,
  request: {
    params: z.object({
      "id": z.string().openapi({ param: {"description":"Person id or one of their emails"} }),
    }),
  },
  responses: {
    "204": { description: "Person deleted" },
    "404": { description: "Person not found" },
    "409": { description: "self: you cannot delete yourself; last_admin: the last active admin" },
  },
});

registry.registerPath({
  method: "patch",
  path: "/api/v1/people/{id}",
  tags: ["people"],
  summary: "Update a person or the caller's own profile",
  operationId: "people.update",
  request: {
    params: z.object({
      "id": z.uuid().openapi({ param: {"description":"Identity user id"} }),
    }),
    body: {
      content: {
        "application/json": { schema: S_UpdatePerson },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "The updated person", content: { "application/json": { schema: S_Person } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/people/{id}/deactivate",
  tags: ["people"],
  summary: "Deactivate a person and bundled service accounts",
  operationId: "people.deactivate",
  request: {
    params: z.object({
      "id": z.uuid().openapi({ param: {"description":"Identity user id"} }),
    }),
  },
  responses: {
    "204": { description: "Person deactivated" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/people/{id}/emails",
  tags: ["people"],
  summary: "List a person's emails, the primary one first",
  operationId: "people.emails",
  request: {
    params: z.object({
      "id": z.string().openapi({ param: {"description":"Person id or one of their emails"} }),
    }),
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: S_PersonEmails } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/people/{id}/emails",
  tags: ["people"],
  summary: "Add a secondary email that also signs in",
  operationId: "people.email_add",
  request: {
    params: z.object({
      "id": z.string().openapi({ param: {"description":"Person id or one of their emails"} }),
    }),
    body: {
      content: {
        "application/json": { schema: S_EmailWrite },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "The person's emails", content: { "application/json": { schema: S_PersonEmails } } },
    "409": { description: "email_taken: the email is already a person's" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/people/{id}/emails/{email}",
  tags: ["people"],
  summary: "Remove a secondary email",
  operationId: "people.email_remove",
  request: {
    params: z.object({
      "id": z.string().openapi({ param: {"description":"Person id or one of their emails"} }),
      "email": z.string().openapi({ param: {"description":"The secondary email to remove"} }),
    }),
  },
  responses: {
    "200": { description: "The person's emails", content: { "application/json": { schema: S_PersonEmails } } },
    "409": { description: "primary_email: make another email primary first" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/people/{id}/emails/{email}/primary",
  tags: ["people"],
  summary: "Make a secondary email the primary one",
  description: "The primary email is the one notifications, the ERP and Sign use, and the account's username. The old primary email stays as a secondary one.",
  operationId: "people.email_primary",
  request: {
    params: z.object({
      "id": z.string().openapi({ param: {"description":"Person id or one of their emails"} }),
      "email": z.string().openapi({ param: {"description":"One of the person's secondary emails"} }),
    }),
  },
  responses: {
    "200": { description: "The person's emails", content: { "application/json": { schema: S_PersonEmails } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/people/{id}/invite",
  tags: ["people"],
  summary: "Make a new invite link for a person who has not joined",
  description: "Answers one link, `https://<server>/join/<token>`, that signs the person in once and makes them choose their own password. Any earlier link of theirs stops working. The link is shown only here.",
  operationId: "people.invite",
  request: {
    params: z.object({
      "id": z.string().openapi({ param: {"description":"Person id or one of their emails"} }),
    }),
    query: z.object({
      "expires_in_days": z.int().min(0).openapi({"format":"int32"}).optional().openapi({ param: {"description":"Days the link works, 1 to 30; 7 when left out."} }),
      "email_editable": z.boolean().optional().openapi({ param: {"description":"Whether the person may change the email on the invite page; false when left out."} }),
    }),
  },
  responses: {
    "201": { description: "The new link", content: { "application/json": { schema: S_IssuedInvite } } },
    "409": { description: "already_joined or person_inactive" },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/people/{id}/invite",
  tags: ["people"],
  summary: "Withdraw a person's waiting invite link",
  operationId: "people.invite_revoke",
  request: {
    params: z.object({
      "id": z.string().openapi({ param: {"description":"Person id or one of their emails"} }),
    }),
  },
  responses: {
    "204": { description: "The link no longer works" },
    "404": { description: "No waiting link" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/people/{id}/photo",
  tags: ["people"],
  summary: "Get a stored photo or generated initials",
  operationId: "people.photo_get",
  request: {
    params: z.object({
      "id": z.uuid().openapi({ param: {"description":"Identity user id"} }),
    }),
  },
  responses: {
    "200": { description: "Photo data with ETag and cache headers", content: { "image/*": {} } },
    "304": { description: "Photo is unchanged" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/v1/people/{id}/photo",
  tags: ["people"],
  summary: "Upload a PNG, JPEG, or WebP photo",
  operationId: "people.photo_upload",
  request: {
    params: z.object({
      "id": z.uuid().openapi({ param: {"description":"Identity user id"} }),
    }),
    body: {
      content: {
        "multipart/form-data": { schema: S_PhotoUploadForm },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "Photo version", content: { "application/json": { schema: S_PhotoMetadata } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/v1/people/{id}/photo",
  tags: ["people"],
  summary: "Remove a person's photo so initials show again",
  operationId: "people.photo_delete",
  request: {
    params: z.object({
      "id": z.uuid().openapi({ param: {"description":"Identity user id"} }),
    }),
  },
  responses: {
    "204": { description: "Photo removed" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/people/{id}/reports",
  tags: ["people"],
  summary: "List a person's direct reports",
  operationId: "people.direct_reports",
  request: {
    params: z.object({
      "id": z.uuid().openapi({ param: {"description":"Manager identity user id"} }),
    }),
  },
  responses: {
    "200": { description: "Direct reports", content: { "application/json": { schema: S_PersonPage } } },
  },
});

export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-people",
    description: "Omegastar Zero People module",
    tags: [{ name: "people", description: "People directory, teams, departments, and reporting lines" }],
  });
}
