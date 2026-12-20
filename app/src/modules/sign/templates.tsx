import { type ReactNode, useEffect, useId, useState } from "react";

import { Link, useRouter } from "../../shell/router";
import { useLoad } from "../../shell/useLoad";
import { Button, Checkbox, Dialog, EmptyState, Icon, Input, SearchField, Select, Skeleton, Switch, useToast } from "../../ui";
import { errorText, signApi } from "./api";
import { FIELD_LABEL, ROLE_LABEL, formatDateTime, formatWhen, plural } from "./format";
import { Confirm, CopyLink, RecipientMark, RenameDialog, Section, useSign } from "./parts";
import { paths } from "./routes";
import type { Distribution, FieldType, Template, TemplateSummary } from "./types";

/** `/sign/templates`: reusable documents. */
export function TemplateList({ onNew }: { onNew: (() => void) | null }) {
  const { version } = useSign();
  const { navigate } = useRouter();
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed), 250);
    return () => clearTimeout(timer);
  }, [typed]);
  const loaded = useLoad(() => signApi.templates({ q: search.trim() || undefined }), `${search}/${version}`);
  const items = loaded.data?.items ?? [];

  let body: ReactNode;
  if (loaded.error && !loaded.data) {
    body = (
      <div className="sign-error" role="alert">
        <span>Templates could not be loaded. {errorText(loaded.error)}</span>
        <Button size="sm" onClick={loaded.reload}>
          Try again
        </Button>
      </div>
    );
  } else if (!loaded.data) {
    body = (
      <div className="sign-skeleton" aria-busy="true" aria-label="Loading templates">
        <Skeleton height={28} />
        <Skeleton height={28} />
      </div>
    );
  } else if (!items.length) {
    body = search.trim() ? (
      <EmptyState icon="filter" title={`No templates match “${search.trim()}”`} body="Try other words, or clear the search to see every template." />
    ) : (
      <EmptyState
        icon="doc"
        title="No templates yet"
        body="A template keeps a PDF with its fields placed, so the next agreement takes a minute. It can also have a public link anyone fills in."
        action={
          onNew ? (
            <Button size="sm" variant="primary" icon="plus" onClick={onNew}>
              New template
            </Button>
          ) : undefined
        }
      />
    );
  } else {
    body = (
      <table className="sign-table" aria-label="Templates">
        <thead>
          <tr>
            <th scope="col">Title</th>
            <th scope="col">Recipients</th>
            <th scope="col">Public link</th>
            <th scope="col">Updated</th>
          </tr>
        </thead>
        <tbody>
          {items.map((template: TemplateSummary) => (
            <tr key={template.id} className="sign-row" onClick={(event) => !(event.target as HTMLElement).closest("a") && navigate(paths.template(template.id))}>
              <td className="sign-cell--lead">
                <Link to={paths.template(template.id)} className="sign-row__title">
                  {template.title}
                </Link>
              </td>
              <td data-label="Recipients">{template.recipients.length ? template.recipients.map((person) => `${person.name} (${ROLE_LABEL[person.role]})`).join(", ") : <span className="sign-muted">None yet</span>}</td>
              <td data-label="Public link">{template.public_link ? (template.public_link.enabled ? "On" : "Off") : <span className="sign-muted">None</span>}</td>
              <td data-label="Updated">
                <time dateTime={template.updated_at} title={formatDateTime(template.updated_at)}>
                  {formatWhen(template.updated_at)}
                </time>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  return (
    <div className="sign-main">
      <div className="sign-toolbar sign-toolbar--end">
        <SearchField value={typed} onChange={setTyped} label="Search templates" placeholder="Search templates" />
      </div>
      <div className="sign-card" aria-busy={loaded.loading || undefined}>
        {body}
      </div>
    </div>
  );
}

function FieldSummary({ template }: { template: Template }) {
  if (!template.fields.length) return <p className="sign-muted">No fields placed yet. Place them with Edit fields.</p>;
  return (
    <ul className="sign-recipients">
      {template.recipients.map((person, index) => {
        const mine = template.fields.filter((field) => field.recipient_id === person.id);
        const byType = new Map<FieldType, number>();
        for (const field of mine) byType.set(field.type, (byType.get(field.type) ?? 0) + 1);
        return (
          <li key={person.id} className="sign-recipient">
            <RecipientMark name={person.name} index={index} />
            <div className="sign-recipient__main">
              <div className="sign-recipient__name">{person.name}</div>
              <div className="sign-recipient__meta">
                {mine.length ? [...byType].map(([type, count]) => `${count} ${FIELD_LABEL[type].toLowerCase()}`).join(", ") : "No fields"}
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function PublicLinkSection({ template, reload }: { template: Template; reload: () => void }) {
  const { info } = useSign();
  const toast = useToast();
  const signers = template.recipients.filter((person) => person.role === "signer");
  const [who, setWho] = useState(signers[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const whoId = useId();
  const link = template.public_link;
  const write = info.can.write;

  const act = async (work: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await work();
      toast({ message: done, tone: "ok" });
      reload();
    } catch (failure) {
      toast({ message: "That did not work", hint: errorText(failure), tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  if (!link) {
    return (
      <>
        <p className="sign-muted">A public link lets anyone who has it fill in one signer&apos;s part and sign. Each use makes a new document.</p>
        {!write ? null : signers.length ? (
          <div className="sign-inline-form">
            <label htmlFor={whoId}>Link for</label>
            <Select id={whoId} value={who} onChange={setWho} options={signers.map((person) => ({ value: person.id, label: person.name }))} />
            <Button size="sm" icon="link" busy={busy} onClick={() => void act(() => signApi.createPublicLink(template.id, who), "Public link created")}>
              Create public link
            </Button>
          </div>
        ) : (
          <p className="sign-muted">Add a signer to the template first.</p>
        )}
      </>
    );
  }
  const owner = template.recipients.find((person) => person.id === link.recipient_id);
  return (
    <div className="sign-stack">
      <p className="sign-muted">
        Whoever opens it signs as {owner ? <span className="sign-strong">{owner.name}</span> : "the template's signer"}. {link.enabled ? "It works now." : "It is turned off; the link answers that it is not available."}
      </p>
      <div className="sign-links__row">
        <code className="sign-links__url">{link.url}</code>
        <CopyLink text={link.url} label="Copy public link">
          Copy public link
        </CopyLink>
      </div>
      {write ? (
        <div className="sign-inline-form">
          <Switch checked={link.enabled} disabled={busy} label="Public link on" onChange={(enabled) => void act(() => signApi.updatePublicLink(template.id, enabled), enabled ? "Public link turned on" : "Public link turned off")} />
          <span aria-hidden="true">{link.enabled ? "On" : "Off"}</span>
          <Button size="sm" variant="ghost" icon="trash" onClick={() => setRemoving(true)}>
            Delete link
          </Button>
        </div>
      ) : null}
      {removing ? (
        <Confirm
          title="Delete the public link?"
          confirm="Delete link"
          danger
          onClose={() => setRemoving(false)}
          onConfirm={async () => {
            await signApi.deletePublicLink(template.id);
            setRemoving(false);
            toast({ message: "Public link deleted", tone: "ok" });
            reload();
          }}
        >
          <p>The link stops working for good. A new one gets a new address. Documents already signed through it stay.</p>
        </Confirm>
      ) : null}
    </div>
  );
}

function UseDialog({ template, onClose }: { template: Template; onClose: () => void }) {
  const { info, changed } = useSign();
  const { navigate } = useRouter();
  const toast = useToast();
  const [title, setTitle] = useState(template.title);
  const [people, setPeople] = useState(template.recipients.map((person) => ({ id: person.id, name: "", email: "", placeholder: person.name, role: person.role })));
  const [send, setSend] = useState(false);
  const [distribution, setDistribution] = useState<Distribution>("link");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const distId = useId();

  const run = async () => {
    const missing = people.find((person) => !person.name.trim() || !person.email.trim());
    if (missing) {
      setError(`Fill in the name and email for ${missing.placeholder}.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const doc = await signApi.fromTemplate(template.id, {
        title: title.trim() || undefined,
        recipients: people.map(({ id, name, email }) => ({ id, name: name.trim(), email: email.trim() })),
        send,
        ...(send ? { distribution } : {}),
      });
      toast({ message: send ? `${doc.title} is out for signature` : `${doc.title} created as a draft`, tone: "ok" });
      changed();
      navigate(send ? paths.document(doc.id) : paths.documentEdit(doc.id));
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={`Use “${template.title}”`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void run()}>
            {send ? "Create and send" : "Create draft"}
          </Button>
        </>
      }
    >
      <form
        className="sign-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void run();
        }}
      >
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={titleId}>
            Document title
          </label>
          <Input id={titleId} value={title} onChange={(event) => setTitle(event.target.value)} />
        </div>
        {people.map((person, index) => (
          <fieldset key={person.id} className="sign-rrow__set">
            <legend className="sign-rrow__legend">
              {person.placeholder} · {ROLE_LABEL[person.role]}
            </legend>
            <div className="sign-rrow__grid">
              <label className="ui-field">
                <span className="ui-field__label">Name</span>
                <Input value={person.name} onChange={(event) => setPeople(people.map((entry, at) => (at === index ? { ...entry, name: event.target.value } : entry)))} />
              </label>
              <label className="ui-field">
                <span className="ui-field__label">Email</span>
                <Input type="email" value={person.email} onChange={(event) => setPeople(people.map((entry, at) => (at === index ? { ...entry, email: event.target.value } : entry)))} />
              </label>
            </div>
          </fieldset>
        ))}
        <Checkbox label="Send it now" checked={send} onChange={setSend} />
        {send ? (
          <div className="ui-field">
            <label className="ui-field__label" htmlFor={distId}>
              How recipients get their link
            </label>
            <Select
              id={distId}
              value={distribution}
              onChange={(value) => setDistribution(value as Distribution)}
              options={[{ value: "link", label: "Share links myself" }, ...(info.email ? [{ value: "email", label: "Email recipients" }] : [])]}
            />
            {!info.email ? <span className="ui-field__hint">Email is not available: this server has no outgoing email set up.</span> : null}
          </div>
        ) : null}
        {error ? (
          <p className="sign-error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}

/** `/sign/templates/<id>`: recipients, a field summary, "Use template" and the public link. */
export function TemplateDetail({ id }: { id: string }) {
  const { info, version, changed } = useSign();
  const { navigate } = useRouter();
  const toast = useToast();
  const loaded = useLoad(() => signApi.template(id), `${id}/${version}`);
  const [using, setUsing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const template = loaded.data;
  if (loaded.error && !template) {
    return loaded.error.status === 404 ? (
      <EmptyState icon="doc" title="This template is gone" body="It was deleted, or it was never shared with you." action={<Link to={paths.templates()}>Back to templates</Link>} />
    ) : (
      <div className="sign-error" role="alert">
        <span>The template could not be loaded. {errorText(loaded.error)}</span>
        <Button size="sm" onClick={loaded.reload}>
          Try again
        </Button>
      </div>
    );
  }
  if (!template) {
    return (
      <div className="sign-skeleton" aria-busy="true" aria-label="Loading the template">
        <Skeleton height={32} />
        <Skeleton height={120} />
      </div>
    );
  }
  const write = info.can.write;
  return (
    <div className="sign-detail">
      <header className="sign-detail__head">
        <Link to={paths.templates()} className="sign-back">
          <Icon name="arrowLeft" size={14} />
          Templates
        </Link>
        <div className="sign-detail__title-row">
          <h1 className="sign-detail__title">{template.title}</h1>
        </div>
        <p className="sign-muted">
          {plural(template.recipients.length, "recipient")} · {plural(template.fields.length, "field")} · updated {formatWhen(template.updated_at)}
        </p>
        {write ? (
          <div className="sign-actions" role="group" aria-label="Template actions">
            <Button variant="primary" icon="doc" disabled={!template.recipients.length} onClick={() => setUsing(true)}>
              Use template
            </Button>
            <Button icon="settings" onClick={() => navigate(paths.templateEdit(template.id))}>
              Edit fields
            </Button>
            <Button onClick={() => setRenaming(true)}>Rename</Button>
            <Button variant="ghost" icon="trash" onClick={() => setDeleting(true)}>
              Delete
            </Button>
          </div>
        ) : null}
      </header>
      <div className="sign-detail__cols">
        <Section id="sign-t-recipients" title={template.signing_order === "sequential" ? "Recipients, in signing order" : "Recipients"}>
          {template.recipients.length ? (
            <ul className="sign-recipients">
              {template.recipients.map((person, index) => (
                <li key={person.id} className="sign-recipient">
                  <RecipientMark name={person.name} index={index} />
                  <div className="sign-recipient__main">
                    <div className="sign-recipient__name">
                      {template.signing_order === "sequential" && person.order ? <span className="sign-muted">{person.order}. </span> : null}
                      {person.name}
                    </div>
                    <div className="sign-recipient__meta">
                      <span className="sign-wrap">{person.email}</span>
                      <span>{ROLE_LABEL[person.role]}</span>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="sign-muted">No recipients yet. Add them in the editor.</p>
          )}
        </Section>
        <Section id="sign-t-fields" title="Fields">
          <FieldSummary template={template} />
        </Section>
        <Section id="sign-t-public" title="Public link">
          <PublicLinkSection template={template} reload={loaded.reload} />
        </Section>
      </div>
      {using ? <UseDialog template={template} onClose={() => setUsing(false)} /> : null}
      {renaming ? (
        <RenameDialog
          title={template.title}
          what="template"
          onClose={() => setRenaming(false)}
          onSave={async (title) => {
            await signApi.updateTemplate(template.id, { title });
            setRenaming(false);
            toast({ message: `Renamed to ${title}`, tone: "ok" });
            changed();
          }}
        />
      ) : null}
      {deleting ? (
        <Confirm
          title={`Delete “${template.title}”?`}
          confirm="Delete template"
          danger
          onClose={() => setDeleting(false)}
          onConfirm={async () => {
            await signApi.deleteTemplate(template.id);
            toast({ message: `${template.title} deleted`, tone: "ok" });
            changed();
            navigate(paths.templates());
          }}
        >
          <p>Documents made from it stay. Its public link stops working.</p>
        </Confirm>
      ) : null}
    </div>
  );
}
