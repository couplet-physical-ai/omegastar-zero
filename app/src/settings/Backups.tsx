import { useState } from "react";

import { api } from "../api/client";
import { useLoad } from "../shell/useLoad";
import { FormDialog, GroupHeader, Icon, IconButton, List, ListItem, useForm, useToast } from "../ui";

/** A backup `services.backup` made, as `services.backups_list` lists it. */
export interface Backup {
  /** The module it belongs to. */
  id: string;
  file: string;
  bytes: number;
  created_at: string;
}

const size = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
};

const when = (at: string): string => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

/** Asks before deleting one backup file. */
function DeleteBackup({ backup, onClose, onDone }: { backup: Backup; onClose: () => void; onDone: () => void }) {
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => api.del(`/api/v1/services/${encodeURIComponent(backup.id)}/backups/${encodeURIComponent(backup.file)}`),
    onSuccess: onDone,
  });
  return (
    <FormDialog
      form={form}
      danger
      title="Delete this backup?"
      description={`${backup.file} is deleted from the server. The module and its data stay as they are.`}
      submit={form.submitting ? "Deleting…" : "Delete backup"}
      onClose={onClose}
    />
  );
}

/** The backups kept on the server (`<data_dir>/backups`), newest first, each with Delete. Admins only. */
export function Backups() {
  const loaded = useLoad(() => api.get<{ items: Backup[] }>("/api/v1/services/backups"), "backups");
  const items = loaded.data?.items ?? [];
  const [deleting, setDeleting] = useState<Backup | null>(null);
  const toast = useToast();
  if (items.length === 0) return null;
  return (
    <section className="settings__group">
      <GroupHeader label="Backups" count={items.length} />
      <List label="Backups">
        {items.map((backup) => (
          <ListItem
            key={`${backup.id}/${backup.file}`}
            leading={
              <span className="settings__module-icon">
                <Icon name="box" size={15} />
              </span>
            }
            title={backup.file}
            meta={`${backup.id} · ${size(backup.bytes)} · ${when(backup.created_at)}`}
            trailing={<IconButton icon="trash" label={`Delete backup ${backup.file}`} size="sm" onClick={() => setDeleting(backup)} />}
          />
        ))}
      </List>
      {deleting ? (
        <DeleteBackup
          backup={deleting}
          onClose={() => setDeleting(null)}
          onDone={() => {
            toast({ message: `${deleting.file} deleted`, tone: "ok" });
            setDeleting(null);
            loaded.reload();
          }}
        />
      ) : null}
    </section>
  );
}
