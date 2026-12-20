import { type ReactNode, useEffect, useState } from "react";

import { api, withQuery } from "../../api/client";
import { useOptionalSession } from "../../shell/session";
import { FormDialog, IconButton, Menu, PickerField, useForm, useToast, type MenuEntry } from "../../ui";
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

/** Whether the built-in Drive runs; a service module a v0.2.5 server installed under the id `drive` is not Drive. */
const driveRuns = (modules: readonly { id: string; enabled: boolean; kind?: string }[]): boolean =>
  modules.some((module) => module.id === "drive" && module.enabled && module.kind !== "service");

/**
 * The signed-in admin's id, and whether Drive runs, so the dialog can ask who receives the person's files.
 * Inside the shell both come from the session; the dialog asks the server only for what the session lacks.
 */
function useHandover(): { meId: string; drive: boolean } {
  const session = useOptionalSession();
  const known = session?.modules ?? null;
  const [state, setState] = useState({ meId: session?.me.id ?? "", drive: known ? driveRuns(known) : false });
  useEffect(() => {
    if (session && known) return undefined;
    let live = true;
    const me = session ? Promise.resolve({ id: session.me.id }) : api.get<{ id: string }>("/api/me");
    void Promise.allSettled([me, api.get<{ items: { id: string; enabled: boolean; kind?: string }[] }>("/api/modules")]).then(([who, modules]) => {
      if (!live) return;
      setState({
        meId: who.status === "fulfilled" ? who.value.id : "",
        drive: modules.status === "fulfilled" && driveRuns(modules.value.items),
      });
    });
    return () => {
      live = false;
    };
  }, [session, known]);
  return state;
}

/**
 * Deletes a person for good after a typed confirmation: their name or one of their emails.
 * Their account and service accounts go; what they wrote stays and shows a deleted user.
 * With Drive on, the admin picks who receives their files (themselves unless they pick someone else):
 * `DELETE /api/v1/people/{id}?receiver=<person id>` (contract/drive.md, Hand-over).
 */
export function DeletePersonDialog({ person, onClose, onDeleted }: { person: Pick<Person, "id" | "name" | "email" | "active">; onClose: () => void; onDeleted: () => void }) {
  const toast = useToast();
  const { meId, drive } = useHandover();
  const form = useForm({
    formKey: null,
    initial: { receiver: meId },
    followInitial: true,
    serverCodes: { drive_receiver_invalid: "receiver" },
    onSubmit: (values: { receiver: string }) =>
      api.del<void>(withQuery(`/api/v1/people/${encodeURIComponent(person.id)}`, { receiver: drive && values.receiver ? values.receiver : undefined })),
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
      {drive ? (
        <PickerField
          name="receiver"
          label="Who gets their files"
          multiple={false}
          exclude={new Set([person.id])}
          placeholder="You, unless you pick someone"
          hint={`${person.name}'s files in Drive move to a folder named after them in this person's drive. What they shared with others stays shared, and the folder can be deleted later.`}
        />
      ) : null}
    </FormDialog>
  );
}
