// Share a file or folder: people and groups with their role, and public links with a role, an end date and a password.
// Each change is saved at once; a refused one shows the server's reason.
import { useMemo, useState } from "react";

import { api } from "../../api/client";
import { absoluteUrl } from "../../api/external";
import { useLoad } from "../../shell/useLoad";
import {
  Avatar,
  Button,
  CheckboxField,
  CopyButton,
  DateField,
  Dialog,
  FormDialog,
  Icon,
  IconButton,
  PeoplePicker,
  personPrincipal,
  type PrincipalKind,
  type PrincipalRef,
  type PrincipalSource,
  searchPeople,
  SecretField,
  Select,
  SelectField,
  Skeleton,
  TextField,
  useForm,
  useToast,
} from "../../ui";
import { driveApi, errorText } from "./api";
import { formatDate, LINK_ROLES, linkRoleLabel, SHARE_ROLES } from "./format";
import { Confirm, ErrorLine } from "./parts";
import { useDrive } from "./state";
import type { DriveItem, DriveLink, DriveShare, ShareRole, TargetInput } from "./types";

const KINDS: readonly PrincipalKind[] = ["person", "team", "department"];

interface Group {
  id: string;
  name: string;
}

let groups: Promise<PrincipalRef[]> | null = null;

/** Teams and departments, asked once per page load. */
function loadGroups(): Promise<PrincipalRef[]> {
  groups ??= Promise.all([
    api.get<{ items: Group[] }>("/api/v1/people/teams").then((page) => page.items, () => [] as Group[]),
    api.get<{ items: Group[] }>("/api/v1/people/departments").then((page) => page.items, () => [] as Group[]),
  ]).then(([teams, departments]) => [
    ...teams.map((team): PrincipalRef => ({ key: `team:${team.id}`, kind: "team", label: team.name, detail: "Team" })),
    ...departments.map((department): PrincipalRef => ({ key: `department:${department.id}`, kind: "department", label: department.name, detail: "Department" })),
  ]);
  return groups;
}

/** People from the directory, teams and departments from People: the groups a share can name. */
export const sharePrincipals: PrincipalSource = async (query, kinds) => {
  const q = query.trim().toLowerCase();
  const [people, all] = await Promise.all([kinds.includes("person") ? searchPeople(query) : Promise.resolve([]), loadGroups()]);
  return [...people.map(personPrincipal), ...all.filter((group) => kinds.includes(group.kind) && group.label.toLowerCase().includes(q))];
};

/** The body field a principal key names: a person's id, or a team's or department's id as `group_id`. */
export function targetOf(key: string): TargetInput {
  const at = key.indexOf(":");
  const kind = key.slice(0, at);
  const id = key.slice(at + 1);
  return kind === "person" ? { person_id: id } : { group_id: id };
}

/** Local end of the chosen day, as an RFC 3339 time; empty: no end. */
export function endOfDay(date: string): string | null {
  if (!date) return null;
  const at = new Date(`${date}T23:59:59`);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The `yyyy-mm-dd` of a time in the local calendar, for a date field. */
export function dayOf(value: string | null): string {
  if (!value) return "";
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return "";
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

function AddPeople({ item, onAdded }: { item: DriveItem; onAdded: () => void }) {
  const toast = useToast();
  const [picked, setPicked] = useState<string[]>([]);
  const [role, setRole] = useState<ShareRole>("viewer");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const share = async () => {
    setBusy(true);
    setError(null);
    const failed: string[] = [];
    const problems: string[] = [];
    for (const key of picked) {
      try {
        await driveApi.share(item.id, { ...targetOf(key), role });
      } catch (failure) {
        failed.push(key);
        problems.push(errorText(failure));
      }
    }
    setBusy(false);
    setPicked(failed);
    if (picked.length > failed.length) {
      toast({ message: `Shared ${item.name}`, tone: "ok" });
      onAdded();
    }
    if (problems.length) setError(problems.join(" "));
  };
  return (
    <div className="drive-share-add">
      <div className="drive-share-add__row">
        <div className="drive-share-add__picker">
          <PeoplePicker value={picked} onChange={setPicked} label="Add people or groups" placeholder="Add people, teams or departments" kinds={KINDS} principalSource={sharePrincipals} />
        </div>
        <Select aria-label="Role for the people you add" options={SHARE_ROLES} value={role} onChange={(value) => setRole(value as ShareRole)} />
        <Button variant="primary" busy={busy} disabled={!picked.length} onClick={() => void share()}>
          Share
        </Button>
      </div>
      {error ? <ErrorLine>{error}</ErrorLine> : null}
    </div>
  );
}

function ShareRow({ item, share, editable, onChanged }: { item: DriveItem; share: DriveShare; editable: boolean; onChanged: () => void }) {
  const toast = useToast();
  const [role, setRole] = useState(share.role);
  const [removing, setRemoving] = useState(false);
  const change = async (next: ShareRole) => {
    const was = role;
    setRole(next);
    try {
      await driveApi.updateShare(item.id, share.id, { role: next });
      onChanged();
    } catch (failure) {
      setRole(was);
      toast({ message: "The role was not changed", hint: errorText(failure), tone: "error" });
    }
  };
  const group = share.target.kind === "group";
  return (
    <li className="drive-share-row">
      {group ? (
        <span className="ui-avatar drive-group-mark" style={{ width: 28, height: 28 }} aria-hidden="true">
          <Icon name="people" size={15} />
        </span>
      ) : (
        <Avatar name={share.target.name} src={`/api/v1/people/${encodeURIComponent(share.target.id)}/photo`} size={28} />
      )}
      <span className="drive-share-row__who">
        <span className="drive-name">{share.target.name}</span>
        <span className="drive-muted drive-small">{group ? "Group" : (share.target.email ?? "")}{share.expires_at ? ` · until ${formatDate(share.expires_at)}` : ""}</span>
      </span>
      {editable ? (
        <>
          <Select aria-label={`Role of ${share.target.name}`} options={SHARE_ROLES} value={role} onChange={(value) => void change(value as ShareRole)} />
          <IconButton icon="close" size="sm" label={`Remove ${share.target.name}`} onClick={() => setRemoving(true)} />
        </>
      ) : (
        <span className="drive-muted">{SHARE_ROLES.find((entry) => entry.value === role)?.label}</span>
      )}
      {removing ? (
        <Confirm
          title={`Stop sharing with ${share.target.name}?`}
          confirm="Remove"
          danger
          onClose={() => setRemoving(false)}
          onConfirm={async () => {
            await driveApi.unshare(item.id, share.id);
            setRemoving(false);
            onChanged();
          }}
        >
          <p>They lose access to {item.name}, unless a group they are in still has it.</p>
        </Confirm>
      ) : null}
    </li>
  );
}

interface LinkValues {
  role: string;
  name: string;
  expires: string;
  password: string;
  clearPassword: boolean;
}

/** Creates a public link, or changes one. */
function LinkDialog({ item, link, onClose, onSaved }: { item: DriveItem; link: DriveLink | null; onClose: () => void; onSaved: (link: DriveLink) => void }) {
  const roles = LINK_ROLES.filter((entry) => !entry.folderOnly || item.kind === "folder").map(({ value, label }) => ({ value, label }));
  const form = useForm<LinkValues, DriveLink>({
    formKey: null,
    initial: { role: link?.role ?? "view", name: link?.name ?? "", expires: dayOf(link?.expires_at ?? null), password: "", clearPassword: false },
    secret: ["password"],
    rules: {
      name: { label: "Name", maxLength: 200 },
      password: { label: "Password", maxLength: 200 },
      expires: {
        label: "Works until",
        check: (value) => {
          const at = endOfDay(String(value ?? ""));
          return at && Date.parse(at) < Date.now() ? "Pick today or a later day." : null;
        },
      },
    },
    serverFields: { expires_at: "expires" },
    onSubmit: (values) => {
      const body = { role: values.role as DriveLink["role"], name: values.name.trim() || null, expires_at: endOfDay(values.expires) };
      if (!link) return driveApi.createLink(item.id, { ...body, password: values.password || null });
      const password = values.clearPassword ? { password: null } : values.password ? { password: values.password } : {};
      return driveApi.updateLink(item.id, link.id, { ...body, ...password });
    },
    onSuccess: onSaved,
  });
  return (
    <FormDialog form={form} title={link ? "Change link" : "Create a link"} submit={link ? "Save" : "Create link"} onClose={onClose}>
      <SelectField name="role" label="People with the link" options={roles} />
      <TextField name="name" label="Name" hint="Helps you tell links apart, such as who it is for." autoComplete="off" />
      <DateField name="expires" label="Works until" hint="Leave empty for a link that does not end." />
      <SecretField name="password" label={link?.has_password ? "New password" : "Password"} hint={link?.has_password ? "Leave empty to keep the current one." : "Leave empty for no password."} />
      {link?.has_password ? <CheckboxField name="clearPassword" label="Remove the password" /> : null}
    </FormDialog>
  );
}

function LinkRow({ item, link, editable, onChanged }: { item: DriveItem; link: DriveLink; editable: boolean; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const url = absoluteUrl(link.url);
  const facts = [linkRoleLabel(link.role), link.expires_at ? `until ${formatDate(link.expires_at)}` : "no end date", link.has_password ? "password" : null].filter(Boolean).join(" · ");
  return (
    <li className="drive-link-row">
      <span className="drive-group-mark ui-avatar" style={{ width: 28, height: 28 }} aria-hidden="true">
        <Icon name="link" size={15} />
      </span>
      <span className="drive-share-row__who">
        <span className="drive-name">{link.name || "Link"}</span>
        <span className="drive-muted drive-small">{facts}</span>
      </span>
      <CopyButton text={url} label="Copy link" />
      {editable ? (
        <>
          <IconButton icon="pencil" size="sm" label={`Change ${link.name || "link"}`} onClick={() => setEditing(true)} />
          <IconButton icon="trash" size="sm" label={`Delete ${link.name || "link"}`} onClick={() => setRemoving(true)} />
        </>
      ) : null}
      {editing ? (
        <LinkDialog
          item={item}
          link={link}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            onChanged();
          }}
        />
      ) : null}
      {removing ? (
        <Confirm
          title="Delete this link?"
          confirm="Delete link"
          danger
          onClose={() => setRemoving(false)}
          onConfirm={async () => {
            await driveApi.deleteLink(item.id, link.id);
            setRemoving(false);
            onChanged();
          }}
        >
          <p>Anyone who has it can no longer open {item.name}. People and groups you shared with keep their access.</p>
        </Confirm>
      ) : null}
    </li>
  );
}

/** The sharing of one item: who has access, its links, and changes to both. */
export function SharePanel({ item }: { item: DriveItem }) {
  const { can, changed, version } = useDrive();
  const [round, setRound] = useState(0);
  const key = `${item.id}/${version}/${round}`;
  const shares = useLoad(() => driveApi.shares(item.id), key);
  const links = useLoad(() => driveApi.links(item.id), key);
  const [creating, setCreating] = useState(false);
  const editable = item.can_share && can.write;
  const reload = () => {
    setRound((n) => n + 1);
    changed();
  };
  const shareList = shares.data?.items ?? [];
  const linkList = links.data?.items ?? [];
  const busy = (shares.loading && !shares.data) || (links.loading && !links.data);
  return (
    <div className="drive-share">
      {editable ? <AddPeople item={item} onAdded={reload} /> : <p className="drive-muted">You can see who has access. Ask someone who can edit {item.name} to change it.</p>}
      <section aria-labelledby="drive-share-people">
        <h3 className="drive-subhead" id="drive-share-people">
          People and groups
        </h3>
        {shares.error ? <ErrorLine onRetry={shares.reload}>{errorText(shares.error)}</ErrorLine> : null}
        {busy ? <Skeleton height={28} /> : shareList.length ? (
          <ul className="drive-share-list">
            {shareList.map((share) => (
              <ShareRow key={share.id} item={item} share={share} editable={editable} onChanged={reload} />
            ))}
          </ul>
        ) : (
          <p className="drive-muted">Only people with access to the folder it is in.</p>
        )}
      </section>
      <section aria-labelledby="drive-share-links">
        <div className="drive-subhead-row">
          <h3 className="drive-subhead" id="drive-share-links">
            Links
          </h3>
          {editable && can.sharePublic ? (
            <Button size="sm" icon="link" onClick={() => setCreating(true)}>
              Create link
            </Button>
          ) : null}
        </div>
        {links.error ? <ErrorLine onRetry={links.reload}>{errorText(links.error)}</ErrorLine> : null}
        {busy ? <Skeleton height={28} /> : linkList.length ? (
          <ul className="drive-share-list">
            {linkList.map((link) => (
              <LinkRow key={link.id} item={item} link={link} editable={editable && can.sharePublic} onChanged={reload} />
            ))}
          </ul>
        ) : (
          <p className="drive-muted">{can.sharePublic ? "No links. A link lets anyone who has it open this, without signing in." : "No links."}</p>
        )}
      </section>
      {creating ? (
        <LinkDialog
          item={item}
          link={null}
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false);
            reload();
          }}
        />
      ) : null}
    </div>
  );
}

/** Share in a dialog, from a row's menu or the file page. */
export function ShareDialog({ item, onClose }: { item: DriveItem; onClose: () => void }) {
  const title = useMemo(() => `Share ${item.name}`, [item.name]);
  return (
    <Dialog open wide onClose={onClose} title={title} footer={<Button onClick={onClose}>Done</Button>}>
      <SharePanel item={item} />
    </Dialog>
  );
}
