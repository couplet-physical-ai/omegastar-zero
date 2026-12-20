import { Suspense, lazy, useEffect, useId, useState } from "react";

import { useRouter } from "../../../shell/router";
import { useLoad } from "../../../shell/useLoad";
import { Badge, Button, EmptyState, IconButton, Input, Skeleton, useToast } from "../../../ui";
import { errorText } from "../api";
import { Confirm, Section } from "../parts";
import { paths } from "../routes";
import { PdfPages, usePdf } from "../viewer";
import { ndaApi } from "./api";
import { KIND_ABOUT, KIND_NAME, type NdaDocument, type NdaKind, type NdaSettings, fieldLabel } from "./types";
import "./nda.css";

const NdaEditor = lazy(() => import("./editor"));

const KINDS: NdaKind[] = ["nda", "mnda"];

/** Where a document's wording came from. */
function Origin({ doc }: { doc: NdaDocument }) {
  if (!doc.starter) return <Badge>Own wording</Badge>;
  return doc.modified ? <Badge>Starter, edited</Badge> : <Badge>Starter</Badge>;
}

/** The licence line a starter-derived document carries on every page. */
function Attribution({ doc }: { doc: NdaDocument }) {
  if (!doc.starter) return null;
  return (
    <p className="sign-muted sign-small nda-attribution">
      {doc.starter.attribution}{" "}
      <a href={doc.starter.license_url} target="_blank" rel="noreferrer">
        License
      </a>{" "}
      <a href={doc.starter.source_url} target="_blank" rel="noreferrer">
        Source
      </a>
      {doc.modified ? " The PDF says it was changed from the original." : null}
    </p>
  );
}

function Missing({ kind, admin, onChanged }: { kind: NdaKind; admin: boolean; onChanged: () => void }) {
  const toast = useToast();
  const { navigate } = useRouter();
  const [busy, setBusy] = useState<"starter" | "blank" | null>(null);
  const create = async (blank: boolean) => {
    setBusy(blank ? "blank" : "starter");
    try {
      await ndaApi.create(kind, blank ? { html: `<h1>${KIND_NAME[kind]}</h1><p></p><div data-signatures=""></div>` } : undefined);
      onChanged();
      if (blank) navigate(paths.nda(kind));
    } catch (failure) {
      toast({ message: `The ${KIND_NAME[kind]} could not be created`, hint: errorText(failure), tone: "error" });
    } finally {
      setBusy(null);
    }
  };
  return (
    <Section id={`nda-${kind}`} title={KIND_NAME[kind]}>
      <div className="sign-stack">
        <p className="sign-muted">
          {KIND_ABOUT[kind]} There is none yet.{admin ? " Create one from the starter text or start blank." : " Ask an admin to create one."}
        </p>
        {admin ? (
          <div className="sign-actions">
            <Button variant="primary" busy={busy === "starter"} onClick={() => void create(false)}>
              Create from starter
            </Button>
            <Button busy={busy === "blank"} onClick={() => void create(true)}>
              Start blank
            </Button>
          </div>
        ) : null}
      </div>
    </Section>
  );
}

function Card({ doc, admin, write, onSend, onChanged }: { doc: NdaDocument; admin: boolean; write: boolean; onSend: (kind: NdaKind) => void; onChanged: () => void }) {
  const { navigate } = useRouter();
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  return (
    <Section
      id={`nda-${doc.kind}`}
      title={
        <span className="nda-card-title">
          {doc.title} <span className="sign-muted">{KIND_NAME[doc.kind]}</span>
        </span>
      }
      actions={
        <>
          {write ? (
            <Button variant="primary" size="sm" onClick={() => onSend(doc.kind)}>
              Send
            </Button>
          ) : null}
          <Button size="sm" onClick={() => navigate(paths.nda(doc.kind))}>
            {admin ? "Edit" : "View"}
          </Button>
          {admin ? (
            <IconButton size="sm" icon="trash" label={`Delete the ${KIND_NAME[doc.kind]}`} onClick={() => setConfirm(true)} />
          ) : null}
        </>
      }
    >
      <div className="sign-stack">
        <div className="nda-meta">
          <Origin doc={doc} />
          <span className="sign-muted sign-small">{KIND_ABOUT[doc.kind]}</span>
        </div>
        <p className="sign-small">
          <span className="sign-muted">Fields: </span>
          {doc.fields.length ? doc.fields.map(fieldLabel).join(", ") : "none"}
        </p>
        <Attribution doc={doc} />
      </div>
      {confirm ? (
        <Confirm
          title={`Delete the ${KIND_NAME[doc.kind]}?`}
          confirm="Delete"
          danger
          onConfirm={async () => {
            await ndaApi.remove(doc.kind);
            setConfirm(false);
            toast({ message: `${KIND_NAME[doc.kind]} deleted`, tone: "ok" });
            onChanged();
          }}
          onClose={() => setConfirm(false)}
        >
          <p>Nobody can send it until it is created again. NDAs already sent keep their own copy.</p>
        </Confirm>
      ) : null}
    </Section>
  );
}

function SettingsCard({ onSaved, focusCompany = false }: { onSaved?: () => void; focusCompany?: boolean }) {
  const toast = useToast();
  const loaded = useLoad(() => ndaApi.settings(), "nda-settings");
  const [form, setForm] = useState<{ company: string; name: string; email: string } | null>(null);
  const [saved, setSaved] = useState<{ company: string; name: string; email: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = { company: useId(), name: useId(), email: useId() };
  useEffect(() => {
    const data: NdaSettings | undefined = loaded.data;
    if (data && form === null) {
      const first = { company: data.company ?? "", name: data.signer_name ?? "", email: data.signer_email ?? "" };
      // oxlint-disable-next-line react/set-state-in-effect -- fills the form once the settings arrive
      setForm(first);
      // oxlint-disable-next-line react/set-state-in-effect -- and remembers them, so Save waits for a change
      setSaved(first);
    }
  }, [loaded.data, form]);
  if (!form) return <Skeleton height="8rem" />;
  const changed = !saved || form.company !== saved.company || form.name !== saved.name || form.email !== saved.email;
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await ndaApi.setSettings({ company: form.company.trim() || null, signer_name: form.name.trim() || null, signer_email: form.email.trim() || null });
      setSaved(form);
      toast({ message: "NDA settings saved", tone: "ok" });
      onSaved?.();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      id="nda-settings"
      title="Our side"
      actions={
        <Button size="sm" variant="primary" busy={busy} disabled={!changed} onClick={() => void save()}>
          Save
        </Button>
      }
    >
      <form
        className="nda-settings"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={ids.company}>
            Our company
          </label>
          <Input id={ids.company} autoFocus={focusCompany} value={form.company} placeholder={loaded.data?.company_default ?? "Company name"} onChange={(event) => setForm({ ...form, company: event.target.value })} />
          <span className="ui-field__hint">{loaded.data?.company_default ? "Empty uses the workspace name." : "Needed before anyone can send."}</span>
        </div>
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={ids.name}>
            Our signer
          </label>
          <Input id={ids.name} value={form.name} placeholder="The person sending" onChange={(event) => setForm({ ...form, name: event.target.value })} />
          <span className="ui-field__hint">Signs the MNDA for us. Empty means the person sending signs.</span>
        </div>
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={ids.email}>
            Signer email
          </label>
          <Input id={ids.email} type="email" value={form.email} onChange={(event) => setForm({ ...form, email: event.target.value })} />
        </div>
        {error ? (
          <p className="sign-error" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
    </Section>
  );
}

/** The NDA tab: the NDA and the MNDA, how to send them, and our side for admins. */
export function NdaList({ admin, write, onSend, focusCompany = false }: { admin: boolean; write: boolean; onSend: (kind: NdaKind) => void; focusCompany?: boolean }) {
  const loaded = useLoad(() => ndaApi.list(), "ndas");
  if (loaded.error && !loaded.data) {
    return (
      <div className="sign-card sign-error" role="alert">
        <span>The NDAs could not be loaded. {errorText(loaded.error)}</span>
        <Button size="sm" onClick={loaded.reload}>
          Try again
        </Button>
      </div>
    );
  }
  if (!loaded.data) return <Skeleton height="12rem" />;
  const items = loaded.data.items;
  return (
    <div className="sign-stack nda-list">
      {KINDS.map((kind) => {
        const doc = items.find((item) => item.kind === kind);
        return doc ? (
          <Card key={kind} doc={doc} admin={admin} write={write} onSend={onSend} onChanged={loaded.reload} />
        ) : (
          <Missing key={kind} kind={kind} admin={admin} onChanged={loaded.reload} />
        );
      })}
      {admin ? <SettingsCard focusCompany={focusCompany} /> : null}
    </div>
  );
}

const SAMPLE = { counterparty_name: "", counterparty_company: "", counterparty_email: "" };

function Preview({ kind, html, title }: { kind: NdaKind; html: string; title: string }) {
  const [values, setValues] = useState(SAMPLE);
  const [shown, setShown] = useState({ html, values: SAMPLE, round: 0 });
  const pdf = usePdf(async () => {
    const filled = Object.fromEntries(Object.entries(shown.values).filter(([, value]) => value.trim() !== ""));
    return (await ndaApi.preview(kind, { html: shown.html, title, values: filled })).pdf;
  }, `${kind}:${shown.round}`);
  const ids = { name: useId(), company: useId(), email: useId() };
  return (
    <section className="sign-card nda-preview" aria-labelledby="nda-preview-title">
      <div className="sign-card__head">
        <h2 className="sign-card__title" id="nda-preview-title">
          Preview
        </h2>
        <div className="sign-card__actions">
          <Button size="sm" onClick={() => setShown((old) => ({ html, values, round: old.round + 1 }))}>
            Update preview
          </Button>
        </div>
      </div>
      <div className="sign-card__body sign-stack">
        <div className="nda-preview__values">
          <div className="ui-field">
            <label className="ui-field__label" htmlFor={ids.name}>
              Counterparty name
            </label>
            <Input id={ids.name} value={values.counterparty_name} placeholder="Jordan Example" onChange={(event) => setValues({ ...values, counterparty_name: event.target.value })} />
          </div>
          <div className="ui-field">
            <label className="ui-field__label" htmlFor={ids.company}>
              Counterparty company
            </label>
            <Input id={ids.company} value={values.counterparty_company} placeholder="Example Corp" onChange={(event) => setValues({ ...values, counterparty_company: event.target.value })} />
          </div>
          <div className="ui-field">
            <label className="ui-field__label" htmlFor={ids.email}>
              Counterparty email
            </label>
            <Input id={ids.email} value={values.counterparty_email} placeholder="jordan@example.com" onChange={(event) => setValues({ ...values, counterparty_email: event.target.value })} />
          </div>
        </div>
        <p className="sign-muted sign-small">Sample values fill what you leave empty. The preview shows the wording in the editor, saved or not.</p>
        <PdfPages pdf={pdf} title={`${title} preview`} />
      </div>
    </section>
  );
}

/** One NDA's wording: admins edit it, others read it; both preview the PDF. */
export function NdaEditPage({ kind, admin }: { kind: NdaKind; admin: boolean }) {
  const { navigate } = useRouter();
  const toast = useToast();
  const loaded = useLoad(() => ndaApi.get(kind), `nda:${kind}`);
  const [doc, setDoc] = useState<NdaDocument | null>(null);
  const [html, setHtml] = useState("");
  const [title, setTitle] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ask, setAsk] = useState<"reset" | "delete" | null>(null);
  const titleId = useId();
  useEffect(() => {
    if (!loaded.data) return;
    // oxlint-disable-next-line react/set-state-in-effect -- takes in a newly loaded document
    setDoc(loaded.data);
    setHtml(loaded.data.html);
    setTitle(loaded.data.title);
    setDirty(false);
  }, [loaded.data]);

  if (loaded.error && !loaded.data) {
    return (
      <div className="sign-stack">
        <Button variant="ghost" size="sm" onClick={() => navigate(paths.ndas())}>
          Back to NDAs
        </Button>
        <EmptyState icon="doc" title={`There is no ${KIND_NAME[kind]}`} body={errorText(loaded.error)} />
      </div>
    );
  }
  if (!doc) return <Skeleton height="20rem" />;

  const take = (saved: NdaDocument) => {
    setDoc(saved);
    setHtml(saved.html);
    setTitle(saved.title);
    setDirty(false);
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      take(await ndaApi.update(kind, { title: title.trim(), html }));
      toast({ message: `${KIND_NAME[kind]} saved`, tone: "ok" });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sign-stack nda-page">
      <div className="nda-page__head">
        <Button variant="ghost" size="sm" onClick={() => navigate(paths.ndas())}>
          Back to NDAs
        </Button>
        <div className="nda-meta">
          <Origin doc={doc} />
          <span className="sign-muted sign-small">
            {KIND_NAME[kind]}. {KIND_ABOUT[kind]}
          </span>
        </div>
      </div>
      <div className="ui-field">
        <label className="ui-field__label" htmlFor={titleId}>
          Title
        </label>
        <Input
          id={titleId}
          value={title}
          readOnly={!admin}
          onChange={(event) => {
            setTitle(event.target.value);
            setDirty(true);
          }}
        />
      </div>
      <div className="nda-columns">
        <section className="sign-card nda-wording" aria-label="Wording">
          <Suspense fallback={<Skeleton height="20rem" />}>
            <NdaEditor
              html={html}
              label={`${KIND_NAME[kind]} wording`}
              readOnly={!admin}
              onChange={(next) => {
                setHtml(next);
                setDirty(true);
              }}
            />
          </Suspense>
        </section>
        <Preview kind={kind} html={html} title={title} />
      </div>
      <Attribution doc={doc} />
      {error ? (
        <p className="sign-error" role="alert">
          {error}
        </p>
      ) : null}
      {admin ? (
        <div className="sign-actions nda-page__actions">
          <Button variant="primary" busy={busy} disabled={!dirty} onClick={() => void save()}>
            Save
          </Button>
          <Button disabled={!dirty} onClick={() => take(doc)}>
            Discard changes
          </Button>
          <Button onClick={() => setAsk("reset")}>Reset to starter</Button>
          <Button variant="danger" onClick={() => setAsk("delete")}>
            Delete
          </Button>
        </div>
      ) : null}
      {ask === "reset" ? (
        <Confirm
          title={`Reset the ${KIND_NAME[kind]} to the starter?`}
          confirm="Reset"
          danger
          onConfirm={async () => {
            take(await ndaApi.reset(kind));
            setAsk(null);
            toast({ message: `${KIND_NAME[kind]} reset to the starter`, tone: "ok" });
          }}
          onClose={() => setAsk(null)}
        >
          <p>The title and wording go back to the starter that ships with OMZ. NDAs already sent keep their own copy.</p>
        </Confirm>
      ) : null}
      {ask === "delete" ? (
        <Confirm
          title={`Delete the ${KIND_NAME[kind]}?`}
          confirm="Delete"
          danger
          onConfirm={async () => {
            await ndaApi.remove(kind);
            navigate(paths.ndas());
          }}
          onClose={() => setAsk(null)}
        >
          <p>Nobody can send it until it is created again. NDAs already sent keep their own copy.</p>
        </Confirm>
      ) : null}
    </div>
  );
}
