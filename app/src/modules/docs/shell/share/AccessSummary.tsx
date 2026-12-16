// Who can see a page or space, in one line, for the Info rail: "Everyone in your organization can view", "Restricted: Ada…".
// Restricted pages (own list or a restricted parent's) wear the lock before the words.

import type { PageAccess, SpaceAccess } from "../../data/types";
import { Restricted } from "../ui";
import { accessSentence } from "./summary";
import "./share.css";

export function AccessSummary({ access, spaceName, className }: { access: PageAccess | SpaceAccess; spaceName?: string; className?: string }) {
  const locked = "restricted" in access && (access.restricted || access.inherits_from.kind === "page");
  return (
    <p className={`dx-access-summary ${className ?? ""}`}>
      {locked && <Restricted size={12} />}
      <span>{accessSentence(access, spaceName)}</span>
    </p>
  );
}
