// Chat account provisioning and authenticated access to the bundled Zulip service.

import { type ModuleSpec, Migrator } from "../../core/index.ts";
import m7000 from "./migrations/7000_chat_accounts.sql" with { type: "text" };
import { openapi } from "./openapi.ts";
import { routes } from "./routes.ts";

export { type AccountKind, ChatRole, bootstrap, deactivate, provision, setAvatar } from "./accounts.ts";
export { post, setVideoCalls } from "./meetings.ts";
export { personForChatUser, registerPushToken } from "./push.ts";

export const MIGRATOR = Migrator.fromFiles({ "7000_chat_accounts.sql": m7000 });

export function spec(): ModuleSpec {
  return {
    id: "chat",
    name: "Chat",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}
