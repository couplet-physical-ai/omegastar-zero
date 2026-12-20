import { type FormEvent, useState } from "react";

import { Badge, Button, Checkbox, CopyButton, Dialog, Field, FieldMark, Input, Select, StatusDot, type Tone } from "../../ui";
import { peopleApi } from "./people-api";
import { type AccessState, type IssuedInvite, type Person, type PersonEmail, accessState } from "./types";

const ACCESS_LABEL: Record<AccessState, [Tone, string]> = {
  inactive: ["neutral", "Inactive"],
  joined: ["ok", "Joined"],
  invited: ["info", "Invited"],
  invite_expired: ["warn", "Invite expired"],
  not_joined: ["neutral", "Not joined"],
  missing: ["warn", "No sign-in account"],
};

/** Joined, Invited, Invite expired, Not joined, Inactive or No sign-in account. */
export function AccessStatus({ person }: { person: Person }) {
  const [tone, label] = ACCESS_LABEL[accessState(person)];
  return <StatusDot tone={tone} label={label} />;
}

export const accessLabel = (person: Person): string => ACCESS_LABEL[accessState(person)][1];

/** Whether an admin can still send this person an invite link. */
export const invitable = (person: Person): boolean => {
  const state = accessState(person);
  return state === "invited" || state === "invite_expired" || state === "not_joined";
};

export const EXPIRY_DAYS = [1, 3, 7, 14, 30] as const;

export function formatDay(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** The link to send, with a Copy button. */
export function InviteShare({ name, invite }: { name: string; invite: IssuedInvite }) {
  return (
    <div className="people-password-share people-invite-share">
      <div>
        <strong>Invite link</strong>
        <p>
          Send this to {name}. It signs them in once and asks them to choose a password. It works until {formatDay(invite.expires_at)}.
        </p>
      </div>
      <code className="people-invite-url">{invite.url}</code>
      <CopyButton text={invite.url} label="Copy link" />
    </div>
  );
}

/** How long a new link works and whether the person may change the email, each marked Optional like the same fields of Add person. */
export function InviteOptionsFields({
  days,
  editable,
  onDays,
  onEditable,
}: {
  days: number;
  editable: boolean;
  onDays: (days: number) => void;
  onEditable: (editable: boolean) => void;
}) {
  return (
    <>
      <Field label="Link works for" required={false}>
        <Select
          name="expires_in_days"
          value={String(days)}
          onChange={(value) => onDays(Number(value))}
          options={EXPIRY_DAYS.map((value) => ({ value: String(value), label: value === 1 ? "1 day" : `${value} days` }))}
        />
      </Field>
      <Checkbox
        checked={editable}
        onChange={onEditable}
        label={
          <>
            Let them change the email when they join
            <FieldMark required={false} />
          </>
        }
      />
    </>
  );
}

/** Makes a new invite link for a person who has not joined, then shows it to copy. */
export function InviteLinkDialog({ person, open, onClose, onIssued }: { person: Person; open: boolean; onClose: () => void; onIssued?: () => void }) {
  const [days, setDays] = useState(7);
  const [editable, setEditable] = useState(false);
  const [issued, setIssued] = useState<IssuedInvite | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const close = () => {
    setIssued(null);
    setError("");
    onClose();
  };
  const make = async () => {
    setBusy(true);
    setError("");
    try {
      setIssued(await peopleApi.invite(person.id, { expires_in_days: days, email_editable: editable }));
      onIssued?.();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The link could not be made.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={close}
      title={issued ? "Invite link ready" : `Invite link for ${person.name}`}
      footer={
        issued ? (
          <Button variant="primary" onClick={close}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button variant="primary" busy={busy} onClick={() => void make()}>
              Make link
            </Button>
          </>
        )
      }
    >
      {issued ? (
        <InviteShare name={person.name} invite={issued} />
      ) : (
        <div className="stack">
          <p className="people-help">
            One link signs {person.name} in once, as {person.email}, and asks them to choose a password.
            {person.invite ? " Their earlier link stops working." : ""}
          </p>
          <InviteOptionsFields days={days} editable={editable} onDays={setDays} onEditable={setEditable} />
          {error ? (
            <p className="people-inline-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      )}
    </Dialog>
  );
}

/** A person's emails: the primary one, the others that also sign in, and changes to them. */
export function EmailsEditor({ person, onChanged }: { person: Person; onChanged: (emails: PersonEmail[]) => void }) {
  const [emails, setEmails] = useState<PersonEmail[]>(() => [
    { email: person.email, primary: true },
    ...(person.secondary_emails ?? []).map((email) => ({ email, primary: false })),
  ]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const run = async (key: string, change: () => Promise<PersonEmail[]>) => {
    setBusy(key);
    setError("");
    try {
      const next = await change();
      setEmails(next);
      onChanged(next);
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The email could not be changed.");
      return false;
    } finally {
      setBusy(null);
    }
  };
  const add = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const email = draft.trim();
    if (!email) return;
    if (await run("add", () => peopleApi.addEmail(person.id, email))) setDraft("");
  };
  return (
    <div className="people-emails">
      <ul className="people-email-list" aria-label="Emails">
        {emails.map((item) => (
          <li key={item.email}>
            <span className="people-email-address">{item.email}</span>
            {item.primary ? (
              <Badge tone="ok">Primary</Badge>
            ) : (
              <span className="people-email-actions">
                <Button size="sm" variant="ghost" busy={busy === `primary:${item.email}`} onClick={() => void run(`primary:${item.email}`, () => peopleApi.makePrimary(person.id, item.email))}>
                  Make primary
                </Button>
                <Button size="sm" variant="ghost" busy={busy === `remove:${item.email}`} onClick={() => void run(`remove:${item.email}`, () => peopleApi.removeEmail(person.id, item.email))}>
                  Remove
                </Button>
              </span>
            )}
          </li>
        ))}
      </ul>
      <form className="people-email-add" onSubmit={(event) => void add(event)}>
        <Input type="email" name="new_email" aria-label="Add an email" placeholder="another@example.com" value={draft} onChange={(event) => setDraft(event.target.value)} />
        <Button type="submit" busy={busy === "add"} disabled={!draft.trim()}>
          Add email
        </Button>
      </form>
      <p className="people-help">Every email here signs in. The primary one gets notifications and is the one the ERP and Sign use.</p>
      {error ? (
        <p className="people-inline-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
