//! People's OpenAPI fragment for utoipa's `ApiDoc`, generated from zod.
//! Request schemas come from model.ts and are the validation schemas. Response types are TypeScript interfaces
//! in model.ts. Their zod schemas are used only in the document and checked against those interfaces.

import { z } from "zod";

import { i32, moduleOpenApi, type OpenApi, OpenApiRegistry } from "../../core/index.ts";
import type { LoginAnswer as LoginAnswerT, Me as MeT } from "../identity/index.ts";
import {
  AcceptInviteSchema,
  CreatePersonSchema,
  type CreatedPersonJson,
  DepartmentWriteSchema,
  EmailWriteSchema,
  type GroupPage as GroupPageT,
  GroupMetadataUpdateSchema,
  type GroupSummary as GroupSummaryT,
  InviteOptionsSchema,
  type InviteState as InviteStateT,
  type InviteStatus as InviteStatusT,
  InviteTokenSchema,
  type InviteView as InviteViewT,
  type IssuedInvite as IssuedInviteT,
  ListParamsSchema,
  type OrgChart as OrgChartT,
  type OrgNode as OrgNodeT,
  type Person as PersonT,
  type PersonEmail as PersonEmailT,
  type PersonEmails as PersonEmailsT,
  type PersonPage as PersonPageT,
  type PhotoMetadata as PhotoMetadataT,
  type PhotoUploadForm as PhotoUploadFormT,
  TeamWriteSchema,
  type TeamMembers as TeamMembersT,
  UpdatePersonSchema,
} from "./model.ts";

/** `T` with the plain `Option` fields `K` (always written, `null` when unset), which utoipa lists as not required. */
type Doc<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

const registry = new OpenApiRegistry();

// Requests: model.ts's schemas, registered as they are.

const AcceptInviteRef = registry.register("AcceptInvite", AcceptInviteSchema);
const InviteOptionsRef = registry.register("InviteOptions", InviteOptionsSchema);

// `CreatePerson` leaves `#[serde(default)]` lists optional; utoipa wrote no `default`.
// Utoipa writes `invite: Option<InviteOptions>` as `oneOf: [{ $ref, description }, { type: null }]` only for a union.
// The other fields use the model's validation schemas.
const CreatePersonRef = registry.register(
  "CreatePerson",
  CreatePersonSchema.extend({
    roles: CreatePersonSchema.shape.roles.optional(),
    team_ids: CreatePersonSchema.shape.team_ids.optional(),
    invite: z
      .union([
        InviteOptionsRef.describe(
          "How the invite link is made when no `password` is given; the answer then carries the link.",
        ),
        z.null(),
      ])
      .optional(),
  }),
);

const DepartmentWriteRef = registry.register("DepartmentWrite", DepartmentWriteSchema);
const EmailWriteRef = registry.register("EmailWrite", EmailWriteSchema);
const GroupMetadataUpdateRef = registry.register("GroupMetadataUpdate", GroupMetadataUpdateSchema);
const InviteTokenRef = registry.register("InviteToken", InviteTokenSchema);
const TeamWriteRef = registry.register("TeamWrite", TeamWriteSchema);
const UpdatePersonRef = registry.register("UpdatePerson", UpdatePersonSchema);

// Answers, for the document only.

const InviteState = registry.register(
  "InviteState",
  z.enum(["open", "expired"]).describe("Whether a waiting invite link still works.") satisfies z.ZodType<InviteStateT>,
);

const InviteStatus = registry.register(
  "InviteStatus",
  z
    .object({
      id: z.uuid(),
      state: InviteState,
      email_editable: z.boolean(),
      created_at: z.iso.datetime(),
      expires_at: z.iso.datetime(),
    })
    .describe(
      "The latest invite link of a person who has not joined, without the link itself.",
    ) satisfies z.ZodType<InviteStatusT>,
);

/** `Person`'s plain `Option` fields. */
type PersonOptions =
  | "title"
  | "department_id"
  | "manager_id"
  | "phone"
  | "location"
  | "timezone"
  | "pronouns"
  | "bio"
  | "status_text"
  | "status_emoji"
  | "start_date"
  | "joined_at"
  | "invite";
type PersonDoc = Doc<PersonT, PersonOptions>;

const Person = registry.register(
  "Person",
  z.object({
    id: z.uuid(),
    email: z.string().describe("The primary email: sign-in, notifications and every bundled service use it."),
    secondary_emails: z
      .array(z.string())
      .describe("Other emails that also sign in and find the person, lowercased, in order."),
    name: z.string(),
    title: z.string().nullish(),
    department_id: z.uuid().nullish(),
    team_ids: z.array(z.uuid()),
    manager_id: z.uuid().nullish(),
    phone: z.string().nullish(),
    location: z.string().nullish(),
    timezone: z.string().nullish(),
    pronouns: z.string().nullish(),
    bio: z.string().nullish(),
    status_text: z.string().nullish(),
    status_emoji: z.string().nullish(),
    start_date: z.iso.date().nullish(),
    provisioning_status: z.string(),
    active: z.boolean(),
    joined_at: z.iso
      .datetime()
      .nullish()
      .describe(
        "When the person first set their password through an invite, or was added with one; `null` while invited.",
      ),
    invite: z
      .union([
        InviteStatus.describe("The invite link waiting for the person, while they have not joined."),
        z.null(),
      ])
      .optional(),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
  }) satisfies z.ZodType<PersonDoc>,
);

const IssuedInvite = registry.register(
  "IssuedInvite",
  z
    .object({
      id: z.uuid(),
      url: z.string().describe("`https://<server>/join/<token>`: one link that signs the person in once."),
      email_editable: z.boolean(),
      expires_at: z.iso.datetime(),
    })
    .describe(
      "A new invite link. The link is shown only here; the server keeps a hash of its token.",
    ) satisfies z.ZodType<IssuedInviteT>,
);

// `#[serde(flatten)] person: Person`: utoipa's `allOf: [{ $ref: Person }, { invite_link }]`.
const CreatedPerson = registry.register(
  "CreatedPerson",
  Person.and(z.object({ invite_link: z.union([IssuedInvite, z.null()]).optional() })).describe(
    "A created person, with the invite link when they were added without a password.",
  ) satisfies z.ZodType<Doc<CreatedPersonJson, PersonOptions | "invite_link">>,
);

const GroupSummary = registry.register(
  "GroupSummary",
  z.object({
    id: z.uuid(),
    name: z.string(),
    description: z.string().nullish(),
    lead_id: z.uuid().nullish(),
  }) satisfies z.ZodType<Doc<GroupSummaryT, "description" | "lead_id">>,
);

const GroupPage = registry.register(
  "GroupPage",
  z
    .object({ items: z.array(GroupSummary), next_cursor: z.string().nullish() })
    .describe("Every team or department in one page: `next_cursor` is always null.") satisfies z.ZodType<
    Omit<GroupPageT, "items" | "next_cursor"> & {
      items: Doc<GroupSummaryT, "description" | "lead_id">[];
      next_cursor?: string | null;
    }
  >,
);

const InviteView = registry.register(
  "InviteView",
  z
    .object({
      name: z.string(),
      email: z.string(),
      email_editable: z.boolean(),
      expires_at: z.iso.datetime(),
      server: z.string().describe("The host people open the server at, such as `work.example.com`."),
      invited_by: z.string().nullish().describe("Who made the link, when known."),
      password: z.string(),
    })
    .describe(
      "What the invite page shows. `password` is the link's one-time password, for a hidden field.",
    ) satisfies z.ZodType<Doc<InviteViewT, "invited_by">>,
);

// identity's answers, which `people.invite_accept` gives as `auth.login` does.
const Me = registry.register(
  "Me",
  z
    .object({
      id: z.uuid(),
      email: z.string(),
      name: z.string(),
      roles: z.array(z.string()),
      permissions: z.array(z.string()),
      photo_url: z.string().nullish(),
    })
    .describe("The signed-in person, as `GET /api/me` returns it.") satisfies z.ZodType<Doc<MeT, "photo_url">>,
);

const LoginAnswer = registry.register(
  "LoginAnswer",
  z
    .object({ session: z.string(), user: Me })
    .describe("A new session: the token is also set as the `omz_session` cookie.") satisfies z.ZodType<
    Omit<LoginAnswerT, "user"> & { user: Doc<MeT, "photo_url"> }
  >,
);

/** `OrgNode` as the document reads it (recursive, so typed by hand). */
interface OrgNodeDoc extends Omit<OrgNodeT, "person" | "reports"> {
  person: PersonDoc;
  reports: OrgNodeDoc[];
}

const OrgNode: z.ZodType<OrgNodeDoc> = registry.register(
  "OrgNode",
  z.object({ person: Person, reports: z.array(z.lazy(() => OrgNode)) }),
);

const OrgChart = registry.register(
  "OrgChart",
  z
    .object({ items: z.array(z.lazy(() => OrgNode)), next_cursor: z.string().nullish() })
    .describe("The roots of the org chart; the whole tree comes in one answer.") satisfies z.ZodType<
    Omit<OrgChartT, "items" | "next_cursor"> & { items: OrgNodeDoc[]; next_cursor?: string | null }
  >,
);

const PersonEmail = registry.register(
  "PersonEmail",
  z
    .object({
      email: z.string(),
      primary: z.boolean().describe("The one email used for notifications, the ERP, Sign and the bundled services."),
    })
    .describe("One of a person's emails.") satisfies z.ZodType<PersonEmailT>,
);

const PersonEmails = registry.register(
  "PersonEmails",
  z
    .object({ items: z.array(PersonEmail), next_cursor: z.string().nullish() })
    .describe("Every email of a person, the primary one first; `next_cursor` is always null.") satisfies z.ZodType<
    Doc<PersonEmailsT, "next_cursor">
  >,
);

const PersonPage = registry.register(
  "PersonPage",
  z.object({ items: z.array(Person), next_cursor: z.string().nullish() }) satisfies z.ZodType<
    Omit<PersonPageT, "items" | "next_cursor"> & { items: PersonDoc[]; next_cursor?: string | null }
  >,
);

const PhotoMetadata = registry.register(
  "PhotoMetadata",
  z.object({ id: z.uuid(), content_type: z.string(), version: i32() }) satisfies z.ZodType<PhotoMetadataT>,
);

const PhotoUploadForm = registry.register(
  "PhotoUploadForm",
  z.object({ file: z.string().openapi({ format: "binary" }) }) satisfies z.ZodType<PhotoUploadFormT>,
);

const TeamMembers = registry.register(
  "TeamMembers",
  z.object({ team_id: z.uuid(), items: z.array(Person), next_cursor: z.string().nullish() }) satisfies z.ZodType<
    Omit<TeamMembersT, "items" | "next_cursor"> & { items: PersonDoc[]; next_cursor?: string | null }
  >,
);

// Operations, in the golden's path order.

registry.registerPath({
  method: "get",
  path: "/api/v1/people",
  tags: ["people"],
  summary: "List people with search, filters, and keyset paging",
  operationId: "people.list",
  request: {
    query: ListParamsSchema,
  },
  responses: {
    "200": { description: "A page of people", content: { "application/json": { schema: PersonPage } } },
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
        "application/json": { schema: CreatePersonRef },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "The created person, with the invite link when invited", content: { "application/json": { schema: CreatedPerson } } },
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
    "200": { description: "Departments", content: { "application/json": { schema: GroupPage } } },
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
        "application/json": { schema: DepartmentWriteRef },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "Created department", content: { "application/json": { schema: GroupSummary } } },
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
      id: z.uuid().openapi({ param: { description: "Department group id" } }),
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
      id: z.uuid().openapi({ param: { description: "Department group id" } }),
    }),
    body: {
      content: {
        "application/json": { schema: GroupMetadataUpdateRef },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "Updated department", content: { "application/json": { schema: GroupSummary } } },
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
        "application/json": { schema: AcceptInviteRef },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "Signed in", content: { "application/json": { schema: LoginAnswer } } },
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
        "application/json": { schema: InviteTokenRef },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: InviteView } } },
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
    "200": { description: "Org chart roots", content: { "application/json": { schema: OrgChart } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/v1/people/teams",
  tags: ["people"],
  summary: "List teams from identity groups",
  operationId: "people.teams_list",
  responses: {
    "200": { description: "Teams", content: { "application/json": { schema: GroupPage } } },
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
        "application/json": { schema: TeamWriteRef },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "Created team", content: { "application/json": { schema: GroupSummary } } },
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
      team_id: z.uuid().openapi({ param: { description: "Team group id" } }),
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
      team_id: z.uuid().openapi({ param: { description: "Team group id" } }),
    }),
    body: {
      content: {
        "application/json": { schema: GroupMetadataUpdateRef },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "Updated team", content: { "application/json": { schema: GroupSummary } } },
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
      team_id: z.uuid().openapi({ param: { description: "Team group id" } }),
    }),
  },
  responses: {
    "200": { description: "Team members", content: { "application/json": { schema: TeamMembers } } },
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
      team_id: z.uuid().openapi({ param: { description: "Team group id" } }),
      person_id: z.uuid().openapi({ param: { description: "Identity user id" } }),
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
      team_id: z.uuid().openapi({ param: { description: "Team group id" } }),
      person_id: z.uuid().openapi({ param: { description: "Identity user id" } }),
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
      id: z.uuid().openapi({ param: { description: "Identity user id" } }),
    }),
  },
  responses: {
    "200": { description: "The person", content: { "application/json": { schema: Person } } },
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
      id: z.string().openapi({ param: { description: "Person id or one of their emails" } }),
    }),
    query: z.object({
      receiver: z
        .string()
        .optional()
        .openapi({
          param: {
            // 0.3.0: the Drive part of the delete is told here, so the operation's v0.2.5 text stays as it was.
            description:
              "Who receives their Drive files: a person id or email; you when left out. With Drive, their files first go into a folder named after them, shared with receiver. Without receiver, when Drive cannot do that the delete still goes ahead and the files wait for an admin to hand them over (drive.handovers_list, drive.handovers_assign). With receiver, 409 drive_off or drive_not_ready means Drive is off or starting, and nothing was deleted.",
          },
        }),
    }),
  },
  responses: {
    "204": { description: "Person deleted" },
    "400": { description: "drive_receiver_invalid: with receiver, that person cannot receive the files (fields.receiver)" },
    "502": { description: "drive_handover_failed: with receiver, the files could not be handed over; nothing was deleted" },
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
      id: z.uuid().openapi({ param: { description: "Identity user id" } }),
    }),
    body: {
      content: {
        "application/json": { schema: UpdatePersonRef },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "The updated person", content: { "application/json": { schema: Person } } },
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
      id: z.uuid().openapi({ param: { description: "Identity user id" } }),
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
      id: z.string().openapi({ param: { description: "Person id or one of their emails" } }),
    }),
  },
  responses: {
    "200": { description: "", content: { "application/json": { schema: PersonEmails } } },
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
      id: z.string().openapi({ param: { description: "Person id or one of their emails" } }),
    }),
    body: {
      content: {
        "application/json": { schema: EmailWriteRef },
      },
      required: true,
    },
  },
  responses: {
    "201": { description: "The person's emails", content: { "application/json": { schema: PersonEmails } } },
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
      id: z.string().openapi({ param: { description: "Person id or one of their emails" } }),
      email: z.string().openapi({ param: { description: "The secondary email to remove" } }),
    }),
  },
  responses: {
    "200": { description: "The person's emails", content: { "application/json": { schema: PersonEmails } } },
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
      id: z.string().openapi({ param: { description: "Person id or one of their emails" } }),
      email: z.string().openapi({ param: { description: "One of the person's secondary emails" } }),
    }),
  },
  responses: {
    "200": { description: "The person's emails", content: { "application/json": { schema: PersonEmails } } },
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
      id: z.string().openapi({ param: { description: "Person id or one of their emails" } }),
    }),
    query: InviteOptionsSchema,
  },
  responses: {
    "201": { description: "The new link", content: { "application/json": { schema: IssuedInvite } } },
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
      id: z.string().openapi({ param: { description: "Person id or one of their emails" } }),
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
      id: z.uuid().openapi({ param: { description: "Identity user id" } }),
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
      id: z.uuid().openapi({ param: { description: "Identity user id" } }),
    }),
    body: {
      content: {
        "multipart/form-data": { schema: PhotoUploadForm },
      },
      required: true,
    },
  },
  responses: {
    "200": { description: "Photo version", content: { "application/json": { schema: PhotoMetadata } } },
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
      id: z.uuid().openapi({ param: { description: "Identity user id" } }),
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
      id: z.uuid().openapi({ param: { description: "Manager identity user id" } }),
    }),
  },
  responses: {
    "200": { description: "Direct reports", content: { "application/json": { schema: PersonPage } } },
  },
});

export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-people",
    description: "Omegastar Zero People module",
    tags: [{ name: "people", description: "People directory, teams, departments, and reporting lines" }],
  });
}
