// Docs' column in the sidebar (shell/Sidebar.tsx shows it in Docs mode): a lazy chunk of its own, so the Apps
// first load carries none of it.

import type { Session } from "../host/omega";
import type { Actions } from "../host/omega";
import { setPersonalDocs } from "../host/deepLink";
import { useDocsEvents } from "../data/hooks";
import { personalNow } from "./personal";
import { DocsSidebarBody } from "./sidebar/DocsSidebarBody";

// Picking Docs (shell/docsMode.ts) asks this chunk for your personal space, and a bare /docs link opens it.
export { personalSpaceKey } from "./personal";
setPersonalDocs(personalNow);

export default function DocsSidebar({ session, actions }: { session: Session; actions: Actions }) {
  useDocsEvents();
  return <DocsSidebarBody session={session} actions={actions} />;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
