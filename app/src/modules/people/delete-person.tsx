import { type ReactNode } from "react";

import { FormDialog, IconButton, Menu, useForm, useToast, type MenuEntry } from "../../ui";
import { peopleApi } from "./people-api";
import type { Person } from "./types";

/** "Delete person…" for an admin's menus: on the profile, on a directory row and in the inactive list. */
export function deleteEntry(person: Pick<Person, "id">, meId: string, onSelect: () => void): MenuEntry[] {
  return person.id === meId ? [] : [{ label: "Delete person…", icon: "trash", danger: true, onSelect }];
}

/** A row's action menu for admins, with Delete person. */
export function PersonMenu({ person, items }: { person: Pick<Person, "name">; items: MenuEntry[] }): ReactNode {
  if (items.length === 0) return null;
  return <Menu items={items} renderTrigger={(props) => <IconButton {...props} icon="more" size="sm" label={`Actions for ${person.name}`} />} />;
}

/**
 * Deletes a person for good after a typed confirmation: their name or one of their emails.
 * Their account and service accounts go; what they wrote stays and shows a deleted user.
 */
export function DeletePersonDialog({ person, onClose, onDeleted }: { person: Pick<Person, "id" | "name" | "email" | "active">; onClose: () => void; onDeleted: () => void }) {
  const toast = useToast();
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => peopleApi.remove(person.id),
    onSuccess: () => {
      toast({ message: `${person.name} was deleted.`, tone: "ok" });
      onDeleted();
    },
  });
  return (
    <FormDialog
      form={form}
      danger
      title={`Delete ${person.name}?`}
      submit={form.submitting ? "Deleting…" : "Delete person"}
      onClose={onClose}
      confirm={{
        text: person.name,
        also: [person.email],
        label: (
          <>
            Type <code>{person.name}</code> or <code>{person.email}</code> to confirm
          </>
        ),
      }}
      description="This cannot be undone."
    >
      <p>
        Their account, their chat and password vault accounts, their emails, invite links, photo and team places are deleted.
        {person.active !== false ? " They are signed out at once; you do not need to deactivate them first." : null} Pages, comments and other
        things they made stay, shown as by a deleted user.
      </p>
    </FormDialog>
  );
}
