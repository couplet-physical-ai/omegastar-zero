// Shared drives: project spaces with members, each with a role, and a quota. List, create, change, members, delete.
import { useState } from "react";

import { Link, useRouter } from "../../shell/router";
import { useLoad } from "../../shell/useLoad";
import {
  Avatar,
  Button,
  Dialog,
  EmptyState,
  FormDialog,
  Icon,
  IconButton,
  type MenuEntry,
  PeoplePicker,
  type PrincipalKind,
  Select,
  Skeleton,
  TextAreaField,
  TextField,
  useForm,
  useToast,
} from "../../ui";
import { driveApi, errorText } from "./api";
import { formatBytes, MEMBER_ROLES, nameProblem, quotaText, roleLabel } from "./format";
import { Actions, Confirm, ErrorLine } from "./parts";
import { paths } from "./routes";
import { sharePrincipals, targetOf } from "./ShareDialog";
import { useDrive } from "./state";
import type { DriveMember, DriveSpace, MemberRole } from "./types";

const GIB = 1024 ** 3;
const KINDS: readonly PrincipalKind[] = ["person", "team", "department"];

interface DriveValues {
  name: string;
  description: string;
  quota: string;
}

/** Creates a shared drive, or changes one's name, description and (admins) quota. */
export function DriveDialog({ drive, onClose, onSaved }: { drive: DriveSpace | null; onClose: () => void; onSaved: (drive: DriveSpace) => void }) {
  const { can } = useDrive();
  const toast = useToast();
  const form = useForm<DriveValues, DriveSpace>({
    formKey: null,
    initial: { name: drive?.name ?? "", description: drive?.description ?? "", quota: drive?.quota.total ? String(Math.round((drive.quota.total / GIB) * 10) / 10) : "" },
    rules: {
      name: { label: "Name", required: true, maxLength: 255, check: (value) => nameProblem(String(value ?? "")) },
      description: { label: "Description", maxLength: 2000 },
      quota: { label: "Space", min: 0.1, check: (value) => (String(value ?? "").trim() && !Number.isFinite(Number(value)) ? "Enter a number of gigabytes." : null) },
    },
    serverCodes: { drive_invalid_name: "name", already_exists: "name" },
    onSubmit: (values) => {
      // Empty: no limit on a change; on a new drive the server's default.
      const typed = values.quota.trim() ? Math.round(Number(values.quota) * GIB) : null;
      const quota = can.admin && (drive || typed !== null) ? { quota: typed } : {};
      const body = { name: values.name.trim(), description: values.description.trim() || null, ...quota };
      return drive ? driveApi.updateDrive(drive.id, body) : driveApi.createDrive(body);
    },
    onSuccess: (saved) => {
      toast({ message: drive ? `${saved.name} saved` : `${saved.name} created`, tone: "ok" });
      onSaved(saved);
    },
  });
  return (
    <FormDialog form={form} title={drive ? `Change ${drive.name}` : "New shared drive"} submit={drive ? "Save" : "Create"} onClose={onClose}>
      <TextField name="name" label="Name" autoComplete="off" />
      <TextAreaField name="description" label="Description" rows={2} hint="What the drive is for." />
      {can.admin ? <TextField name="quota" type="number" inputMode="decimal" min={0.1} step="any" label="Space in GB" hint={drive ? "Leave empty for no limit." : "Leave empty for the usual size."} /> : null}
    </FormDialog>
  );
}

/** Deletes a shared drive and its files for good, after its name is typed. */
function DeleteDriveDialog({ drive, onClose, onDeleted }: { drive: DriveSpace; onClose: () => void; onDeleted: () => void }) {
  const toast = useToast();
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: () => driveApi.deleteDrive(drive.id),
    onSuccess: () => {
      toast({ message: `${drive.name} was deleted`, tone: "ok" });
      onDeleted();
    },
  });
  return (
    <FormDialog form={form} danger title={`Delete ${drive.name}?`} submit="Delete drive" onClose={onClose} confirm={{ text: drive.name }} description="This cannot be undone.">
      <p>The drive and every file and folder in it are deleted for good, with their versions, shares and links. Its trash goes too.</p>
    </FormDialog>
  );
}

function MemberRow({ drive, member, editable, onChanged }: { drive: DriveSpace; member: DriveMember; editable: boolean; onChanged: () => void }) {
  const toast = useToast();
  const [role, setRole] = useState(member.role);
  const [removing, setRemoving] = useState(false);
  const change = async (next: MemberRole) => {
    const was = role;
    setRole(next);
    try {
      await driveApi.updateMember(drive.id, member.id, { role: next });
      onChanged();
    } catch (failure) {
      setRole(was);
      toast({ message: "The role was not changed", hint: errorText(failure), tone: "error" });
    }
  };
  const group = member.target.kind === "group";
  return (
    <li className="drive-share-row">
      {group ? (
        <span className="ui-avatar drive-group-mark" style={{ width: 28, height: 28 }} aria-hidden="true">
          <Icon name="people" size={15} />
        </span>
      ) : (
        <Avatar name={member.target.name} src={`/api/v1/people/${encodeURIComponent(member.target.id)}/photo`} size={28} />
      )}
      <span className="drive-share-row__who">
        <span className="drive-name">{member.target.name}</span>
        <span className="drive-muted drive-small">{group ? "Group" : (member.target.email ?? "")}</span>
      </span>
      {editable ? (
        <>
          <Select aria-label={`Role of ${member.target.name}`} options={MEMBER_ROLES} value={role} onChange={(value) => void change(value as MemberRole)} />
          <IconButton icon="close" size="sm" label={`Remove ${member.target.name}`} onClick={() => setRemoving(true)} />
        </>
      ) : (
        <span className="drive-muted">{roleLabel(role)}</span>
      )}
      {removing ? (
        <Confirm
          title={`Remove ${member.target.name} from ${drive.name}?`}
          confirm="Remove"
          danger
          onClose={() => setRemoving(false)}
          onConfirm={async () => {
            await driveApi.removeMember(drive.id, member.id);
            setRemoving(false);
            onChanged();
          }}
        >
          <p>They lose access to the drive, unless a group they are in is still a member.</p>
        </Confirm>
      ) : null}
    </li>
  );
}

/** Who is in a shared drive, with their roles; managers add, change and remove. */
export function DriveMembersDialog({ drive, onClose }: { drive: DriveSpace; onClose: () => void }) {
  const { can, changed } = useDrive();
  const toast = useToast();
  const [round, setRound] = useState(0);
  const loaded = useLoad(() => driveApi.members(drive.id), `${drive.id}/${round}`);
  const [picked, setPicked] = useState<string[]>([]);
  const [role, setRole] = useState<MemberRole>("editor");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editable = can.write && (drive.role === "manager" || can.admin);
  const reload = () => {
    setRound((n) => n + 1);
    changed();
  };
  const add = async () => {
    setBusy(true);
    setError(null);
    const failed: string[] = [];
    const problems: string[] = [];
    for (const key of picked) {
      try {
        await driveApi.addMember(drive.id, { ...targetOf(key), role });
      } catch (failure) {
        failed.push(key);
        problems.push(errorText(failure));
      }
    }
    setBusy(false);
    if (picked.length > failed.length) {
      toast({ message: `Added to ${drive.name}`, tone: "ok" });
      reload();
    }
    setPicked(failed);
    if (problems.length) setError(problems.join(" "));
  };
  const list = loaded.data?.items ?? [];
  return (
    <Dialog open wide onClose={onClose} title={`Members of ${drive.name}`} footer={<Button onClick={onClose}>Done</Button>}>
      <div className="drive-share">
        {editable ? (
          <div className="drive-share-add">
            <div className="drive-share-add__row">
              <div className="drive-share-add__picker">
                <PeoplePicker value={picked} onChange={setPicked} label="Add members" placeholder="Add people, teams or departments" kinds={KINDS} principalSource={sharePrincipals} />
              </div>
              <Select aria-label="Role for the members you add" options={MEMBER_ROLES} value={role} onChange={(value) => setRole(value as MemberRole)} />
              <Button variant="primary" busy={busy} disabled={!picked.length} onClick={() => void add()}>
                Add
              </Button>
            </div>
            {error ? <ErrorLine>{error}</ErrorLine> : null}
            <p className="drive-muted drive-small">Viewers open files. Editors also add, change and delete them. Managers also change members and the drive.</p>
          </div>
        ) : null}
        {loaded.error && !loaded.data ? <ErrorLine onRetry={loaded.reload}>{errorText(loaded.error)}</ErrorLine> : null}
        {!loaded.data && !loaded.error ? <Skeleton height={28} /> : null}
        <ul className="drive-share-list">
          {list.map((member) => (
            <MemberRow key={member.id} drive={drive} member={member} editable={editable} onChanged={reload} />
          ))}
        </ul>
      </div>
    </Dialog>
  );
}

type Open = { kind: "create" } | { kind: "edit" | "members" | "delete"; drive: DriveSpace } | null;

/** `/drive/drives`: the shared drives the person is in. */
export function SharedDrives() {
  const { drives, can, changed, version } = useDrive();
  const { navigate } = useRouter();
  const [open, setOpen] = useState<Open>(null);
  const loaded = useLoad(() => driveApi.drives(), `drives/${version}`);
  const list = (loaded.data?.items ?? drives).filter((drive) => drive.kind === "shared");
  const close = () => setOpen(null);
  const saved = () => {
    setOpen(null);
    changed();
  };
  const entries = (drive: DriveSpace): MenuEntry[] => {
    const manager = drive.role === "manager";
    return [
      { label: "Open", icon: "folder", onSelect: () => navigate(paths.folder(drive.id)) },
      { label: "Members", icon: "people", onSelect: () => setOpen({ kind: "members", drive }) },
      ...(manager && can.write ? [{ label: "Change…", icon: "pencil" as const, onSelect: () => setOpen({ kind: "edit", drive }) }] : []),
      ...(drive.role !== "viewer" ? [{ label: "Trash", icon: "trash" as const, onSelect: () => navigate(paths.trash(drive.id)) }] : []),
      ...((manager && can.write) || can.admin ? [{ kind: "separator" as const }, { label: "Delete drive…", icon: "trash" as const, danger: true, onSelect: () => setOpen({ kind: "delete", drive }) }] : []),
    ];
  };
  return (
    <div className="drive-body">
      <div className="drive-bar">
        <h2 className="drive-title">Shared drives</h2>
        <div className="drive-bar__tools">
          {can.write ? (
            <Button size="sm" variant="primary" icon="plus" onClick={() => setOpen({ kind: "create" })}>
              New shared drive
            </Button>
          ) : null}
        </div>
      </div>
      <p className="drive-muted drive-lede">A shared drive belongs to its members, not to one person, so files stay when someone leaves.</p>
      {loaded.error && !loaded.data ? <ErrorLine onRetry={loaded.reload}>{errorText(loaded.error)}</ErrorLine> : null}
      {!loaded.data && !loaded.error ? <Skeleton height={30} /> : null}
      {loaded.data && !list.length ? (
        <EmptyState
          icon="folder"
          title="No shared drives yet"
          body="Make one for a team or a project, then add its members."
          action={
            can.write ? (
              <Button icon="plus" onClick={() => setOpen({ kind: "create" })}>
                New shared drive
              </Button>
            ) : undefined
          }
        />
      ) : null}
      {list.length ? (
        <table className="drive-table" aria-label="Shared drives">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Your role</th>
              <th scope="col">Space</th>
              <th scope="col">
                <span className="drive-sr">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {list.map((drive) => (
              <tr key={drive.id} className="drive-row" onClick={(event) => !(event.target as HTMLElement).closest("a, button, [role=menu], dialog") && navigate(paths.folder(drive.id))}>
                <td className="drive-cell-name">
                  <span className="drive-namecell">
                    <span className="drive-icon" aria-hidden="true">
                      <Icon name="folder" size={18} />
                    </span>
                    <span className="drive-namecell__text">
                      <Link to={paths.folder(drive.id)} className="drive-namecell__link">
                        {drive.name}
                      </Link>
                      {drive.description ? <span className="drive-muted drive-small drive-second">{drive.description}</span> : null}
                      <span className="drive-muted drive-small drive-phone-meta">
                        {roleLabel(drive.role)} · {formatBytes(drive.quota.used)}
                      </span>
                    </span>
                  </span>
                </td>
                <td className="drive-cell-changed">{roleLabel(drive.role)}</td>
                <td className="drive-cell-size">{quotaText(drive.quota)}</td>
                <td className="drive-cell-actions">
                  <Actions label={`Actions for ${drive.name}`} title={drive.name} entries={entries(drive)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {open?.kind === "create" ? (
        <DriveDialog
          drive={null}
          onClose={close}
          onSaved={(drive) => {
            saved();
            navigate(paths.folder(drive.id));
          }}
        />
      ) : null}
      {open?.kind === "edit" ? <DriveDialog drive={open.drive} onClose={close} onSaved={saved} /> : null}
      {open?.kind === "members" ? <DriveMembersDialog drive={open.drive} onClose={close} /> : null}
      {open?.kind === "delete" ? <DeleteDriveDialog drive={open.drive} onClose={close} onDeleted={saved} /> : null}
    </div>
  );
}
