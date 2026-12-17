import { useState } from "react";

import { api } from "../../api/client";
import { useLoad } from "../../shell/useLoad";
import { Badge, Button, Dialog, EmptyState, IconButton, List, ListItem, Menu, type MenuEntry, Spinner, FormDialog, useForm, useToast } from "../../ui";

/** A vault account as `passwords.members` lists it. */
export interface Member {
  id: string;
  email: string;
  name: string;
  account: "none" | "invited" | "registered" | "disabled";
  in_shared: boolean;
  shared_admin?: boolean;
}

export interface Members {
  shared_org_id: string | null;
  items: Member[];
}

/** What an admin can take away from a vault account. */
export type Removal = "shared" | "shared-admin" | "account";

const ACCOUNT: Record<Member["account"], string> = {
  none: "No vault",
  invited: "Invited",
  registered: "Has a vault",
  disabled: "Disabled",
};

/** The removals that apply to `member` now. */
export function removalsFor(member: Member): Removal[] {
  const removals: Removal[] = [];
  if (member.shared_admin) removals.push("shared-admin");
  if (member.in_shared) removals.push("shared");
  if (member.account !== "none") removals.push("account");
  return removals;
}

const COPY: Record<Removal, { menu: string; title: (who: string) => string; body: string; submit: string; done: (who: string) => string; path: string }> = {
  "shared-admin": {
    menu: "Remove as Shared admin",
    title: (who) => `Make ${who} a plain member of Shared?`,
    body: "They keep Shared, but can no longer let people in. Someone who still holds passwords:admin becomes an admin of Shared again the next time they open Passwords.",
    submit: "Remove as admin",
    done: (who) => `${who} is no longer a Shared admin`,
    path: "/shared-admin",
  },
  shared: {
    menu: "Remove from Shared",
    title: (who) => `Remove ${who} from Shared?`,
    body: "They can no longer open the items in Shared. Their own vault stays as it is.",
    submit: "Remove from Shared",
    done: (who) => `${who} removed from Shared`,
    path: "/shared",
  },
  account: {
    menu: "Unenroll",
    title: (who) => `Unenroll ${who}?`,
    body: "Their vault account and every item in their own vault are deleted and cannot be brought back. Items in Shared stay. They can enroll again with a new master password.",
    submit: "Unenroll",
    done: (who) => `${who} unenrolled`,
    path: "",
  },
};

function Remove({ member, removal, onClose, onDone }: { member: Member; removal: Removal; onClose: () => void; onDone: () => void }) {
  const copy = COPY[removal];
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => api.del<Members>(`/api/v1/passwords/members/${encodeURIComponent(member.id)}${copy.path}`),
    onSuccess: onDone,
  });
  return <FormDialog form={form} danger title={copy.title(member.email)} description={copy.body} submit={copy.submit} onClose={onClose} />;
}

/** Every vault account, for passwords admins: take people out of Shared or its admins, or unenroll them. */
export function AccessDialog({ open, onClose, onChanged }: { open: boolean; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const members = useLoad(() => (open ? api.get<Members>("/api/v1/passwords/members") : Promise.resolve(null)), String(open));
  const [asking, setAsking] = useState<{ member: Member; removal: Removal } | null>(null);
  const items = members.data?.items ?? [];
  return (
    <Dialog open={open} wide title="Vault access" onClose={onClose} footer={<Button onClick={onClose}>Done</Button>}>
      {members.error && !members.data ? (
        <EmptyState icon="people" title="Could not load the vault accounts" body={members.error.message} action={<Button onClick={members.reload}>Try again</Button>} />
      ) : !members.data ? (
        <Spinner />
      ) : items.length === 0 ? (
        <EmptyState icon="people" title="No vault accounts yet" />
      ) : (
        <List label="Vault accounts">
          {items.map((member) => {
            const removals = removalsFor(member);
            const entries: MenuEntry[] = removals.map((removal) => ({
              label: COPY[removal].menu,
              danger: removal !== "shared-admin",
              onSelect: () => setAsking({ member, removal }),
            }));
            return (
              <ListItem
                key={member.id}
                title={member.email}
                meta={
                  <span className="pw-access__tags">
                    <Badge>{ACCOUNT[member.account]}</Badge>
                    {member.shared_admin ? <Badge tone="ok">Shared admin</Badge> : member.in_shared ? <Badge>In Shared</Badge> : null}
                  </span>
                }
                trailing={
                  entries.length ? (
                    <Menu
                      items={entries}
                      renderTrigger={(props) => <IconButton {...props} icon="more" size="sm" label={`Change access for ${member.email}`} />}
                    />
                  ) : null
                }
              />
            );
          })}
        </List>
      )}
      {asking ? (
        <Remove
          member={asking.member}
          removal={asking.removal}
          onClose={() => setAsking(null)}
          onDone={() => {
            toast({ message: COPY[asking.removal].done(asking.member.email), tone: "ok" });
            setAsking(null);
            members.reload();
            onChanged();
          }}
        />
      ) : null}
    </Dialog>
  );
}
