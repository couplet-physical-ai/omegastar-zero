import { type ReactNode, useId, useState } from "react";

import { Link, useRouter } from "../../shell/router";
import { useLoad } from "../../shell/useLoad";
import { Button, EmptyState, Icon, Menu, type MenuEntry, Select, Skeleton, useToast } from "../../ui";
import { errorText, signApi } from "./api";
import { ROLE_LABEL, formatBytes, formatDateTime, formatRelative, formatWhen, plural } from "./format";
import { Confirm, CopyLink, DocStatus, KeyValues, PersonStatus, RecipientMark, RenameDialog, Section, allLinksText, fileName, saveFile, useSign } from "./parts";
import { paths } from "./routes";
import { NdaCopy } from "./nda/copy";
import { SendDialog } from "./send";
import type { FileKind, Share, SignDocument } from "./types";
import { PdfPages, usePdf } from "./viewer";

type Pending = "send" | "void" | "delete" | "rename" | null;

function Recipients({ doc }: { doc: SignDocument }) {
  const sequential = doc.signing_order === "sequential";
  if (!doc.recipients.length) return <p className="sign-muted">No recipients yet. Add them in the editor.</p>;
  const sorted = sequential ? doc.recipients.toSorted((a, b) => (a.order ?? 0) - (b.order ?? 0)) : doc.recipients;
  return (
    <ul className="sign-recipients">
      {sorted.map((person) => (
        <li key={person.id} className="sign-recipient">
          <RecipientMark name={person.name} index={doc.recipients.indexOf(person)} />
          <div className="sign-recipient__main">
            <div className="sign-recipient__name">
              {sequential && person.order ? <span className="sign-muted">{person.order}. </span> : null}
              {person.name}
            </div>
            <div className="sign-recipient__meta">
              <span className="sign-wrap">{person.email}</span>
              <span>{ROLE_LABEL[person.role]}</span>
              <PersonStatus status={person.status} role={person.role} />
              {person.signed_at ? <span>{formatDateTime(person.signed_at)}</span> : null}
            </div>
            {person.rejection_reason ? <p className="sign-recipient__reason">Declined: “{person.rejection_reason}”</p> : null}
          </div>
          {doc.status === "pending" && person.signing_url ? <CopyLink text={person.signing_url} label={`Copy link for ${person.name}`} /> : null}
        </li>
      ))}
    </ul>
  );
}

function Timeline({ id }: { id: string }) {
  const { version } = useSign();
  const audit = useLoad(() => signApi.audit(id), `${id}/${version}`);
  if (audit.error && !audit.data) return <p className="sign-error" role="alert">The history could not be loaded. {errorText(audit.error)}</p>;
  if (!audit.data) return <Skeleton height={60} />;
  if (!audit.data.items.length) return <p className="sign-muted">Nothing has happened yet.</p>;
  return (
    <ol className="sign-timeline">
      {audit.data.items.map((entry, index) => (
        <li key={`${entry.at}-${index}`} className="sign-timeline__item">
          <span className="sign-timeline__dot" aria-hidden="true" />
          <div>
            <div>{entry.summary}</div>
            <div className="sign-muted sign-small">
              <time dateTime={entry.at}>{formatDateTime(entry.at)}</time>
              {entry.actor.email ? ` · ${entry.actor.email}` : ""}
              {entry.ip ? ` · ${entry.ip}` : ""}
            </div>
          </div>
        </li>
      ))}
    </ol>
  );
}

/** When a share link stops working: "expires in 6 days (Dec 22, 2026, 3:00 PM)", or that it already did. */
function expiryText(share: Share, now: number): string {
  const absolute = formatDateTime(share.expires_at);
  if (share.revoked_at) return `Revoked ${formatRelative(share.revoked_at, now)} (${formatDateTime(share.revoked_at)})`;
  const relative = formatRelative(share.expires_at, now);
  return Date.parse(share.expires_at) > now ? `Expires ${relative} (${absolute})` : `Expired ${relative} (${absolute})`;
}

function ShareRow({ share, now, onRevoke }: { share: Share; now: number; onRevoke: () => void }) {
  const dead = Boolean(share.revoked_at) || Date.parse(share.expires_at) <= now;
  return (
    <li className={dead ? "sign-links__row sign-links__row--dead" : "sign-links__row"}>
      <span className="sign-links__who sign-small">
        {dead ? <span className="sign-tag">{share.revoked_at ? "Revoked" : "Expired"}</span> : null}
        {expiryText(share, now)} · {plural(share.views, "view")} · by {share.created_by.name}
      </span>
      <code className="sign-links__url">{share.url}</code>
      {dead ? null : (
        <span className="sign-links__actions">
          <CopyLink text={share.url} label={`Copy link to the share expiring ${formatDateTime(share.expires_at)}`} />
          <Button size="sm" variant="ghost" onClick={onRevoke}>
            Revoke
          </Button>
        </span>
      )}
    </li>
  );
}

function Shares({ doc }: { doc: SignDocument }) {
  const { version, changed } = useSign();
  const toast = useToast();
  const shares = useLoad(() => signApi.shares(doc.id), `${doc.id}/${version}`);
  const [days, setDays] = useState("7");
  const [busy, setBusy] = useState(false);
  const [revoking, setRevoking] = useState<Share | null>(null);
  const daysId = useId();
  const [now] = useState(() => Date.now());
  const create = async () => {
    setBusy(true);
    try {
      await signApi.createShare(doc.id, Number(days));
      toast({ message: "Share link created", tone: "ok" });
      shares.reload();
      changed();
    } catch (failure) {
      toast({ message: "The link could not be created", hint: errorText(failure), tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  const items = shares.data?.items ?? [];
  const live = (share: Share) => !share.revoked_at && Date.parse(share.expires_at) > now;
  const sorted = [...items.filter(live), ...items.filter((share) => !live(share))];
  return (
    <>
      <p className="sign-muted">Anyone with a share link can view and download the signed PDF until it expires.</p>
      <div className="sign-inline-form">
        <label htmlFor={daysId}>Expires after</label>
        <Select
          id={daysId}
          value={days}
          onChange={setDays}
          options={[
            { value: "1", label: "1 day" },
            { value: "7", label: "7 days" },
            { value: "30", label: "30 days" },
            { value: "90", label: "90 days" },
          ]}
        />
        <Button size="sm" icon="link" busy={busy} onClick={() => void create()}>
          Create share link
        </Button>
      </div>
      {shares.error && !shares.data ? (
        <p className="sign-error" role="alert">
          Share links could not be loaded. {errorText(shares.error)}
        </p>
      ) : sorted.length ? (
        <ul className="sign-links" aria-label="Share links">
          {sorted.map((share) => (
            <ShareRow key={share.id} share={share} now={now} onRevoke={() => setRevoking(share)} />
          ))}
        </ul>
      ) : shares.data ? (
        <p className="sign-muted">No share links yet.</p>
      ) : null}
      {revoking ? (
        <Confirm
          title="Revoke this share link?"
          confirm="Revoke"
          danger
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            await signApi.revokeShare(revoking.id);
            setRevoking(null);
            shares.reload();
            toast({ message: "Share link revoked", tone: "ok" });
          }}
        >
          <p>The link stops working at once. People who already downloaded the PDF keep their copy.</p>
        </Confirm>
      ) : null}
    </>
  );
}

const KIND_LABEL: Record<FileKind, string> = { original: "Original PDF", signed: "Signed PDF", certificate: "Signing certificate" };
const KIND_SUFFIX: Record<FileKind, string> = { original: "", signed: " (signed)", certificate: " (certificate)" };

function Header({ doc, onAction, download }: { doc: SignDocument; onAction: (action: Pending) => void; download: (kind: FileKind) => void }) {
  const { info } = useSign();
  const { navigate } = useRouter();
  const toast = useToast();
  const [reminding, setReminding] = useState(false);
  const write = info.can.write;
  const remind = async () => {
    setReminding(true);
    try {
      const answer = await signApi.remind(doc.id);
      toast({ message: answer.reminded.length ? `Reminded ${plural(answer.reminded.length, "person", "people")}` : "Nobody needed a reminder", tone: "ok" });
    } catch (failure) {
      toast({ message: "No reminder was sent", hint: errorText(failure), tone: "error" });
    } finally {
      setReminding(false);
    }
  };
  const downloads: MenuEntry[] = [{ label: KIND_LABEL.original, icon: "doc", onSelect: () => download("original") }];
  if (doc.status === "completed") {
    downloads.push({ label: KIND_LABEL.signed, icon: "check", onSelect: () => download("signed") });
    downloads.push({ label: KIND_LABEL.certificate, icon: "shield", onSelect: () => download("certificate") });
  }
  return (
    <header className="sign-detail__head">
      <Link to={paths.documents()} className="sign-back">
        <Icon name="arrowLeft" size={14} />
        Documents
      </Link>
      <div className="sign-detail__title-row">
        <h1 className="sign-detail__title">{doc.title}</h1>
        <DocStatus status={doc.status} />
      </div>
      <p className="sign-muted">
        Sent by {doc.sender.name} · updated <time dateTime={doc.updated_at}>{formatWhen(doc.updated_at)}</time>
        {doc.completed_at ? ` · completed ${formatDateTime(doc.completed_at)}` : ""}
      </p>
      <div className="sign-actions" role="group" aria-label="Document actions">
        {write && doc.status === "draft" ? (
          <>
            <Button variant="primary" icon="arrowRight" onClick={() => onAction("send")}>
              Send
            </Button>
            <Button icon="settings" onClick={() => navigate(paths.documentEdit(doc.id))}>
              Edit fields
            </Button>
            <Button onClick={() => onAction("rename")}>Rename</Button>
          </>
        ) : null}
        {write && doc.status === "pending" ? (
          <>
            {doc.distribution === "email" ? (
              <Button icon="bell" busy={reminding} onClick={() => void remind()}>
                Remind
              </Button>
            ) : null}
            <Button variant="danger" onClick={() => onAction("void")}>
              Void
            </Button>
          </>
        ) : null}
        <Menu
          items={downloads}
          renderTrigger={(props) => (
            <Button icon="download" {...props}>
              Download
            </Button>
          )}
        />
        {write && (doc.status === "draft" || doc.status === "voided") ? (
          <Button variant="ghost" icon="trash" onClick={() => onAction("delete")}>
            Delete
          </Button>
        ) : null}
      </div>
      {write && doc.status === "pending" && doc.distribution === "link" ? (
        <p className="sign-muted sign-small">Shared by links, so there is no email reminder: copy a person&apos;s link below and send it again.</p>
      ) : null}
    </header>
  );
}

function Body({ doc, reload }: { doc: SignDocument; reload: () => void }) {
  const { changed } = useSign();
  const { navigate } = useRouter();
  const toast = useToast();
  const [pending, setPending] = useState<Pending>(null);
  const finalKind: FileKind = doc.status === "completed" ? "signed" : "original";
  const pdf = usePdf(() => signApi.file(doc.id, finalKind), `${doc.id}/${finalKind}`);

  const download = async (kind: FileKind) => {
    try {
      saveFile(await signApi.file(doc.id, kind), fileName(doc.title, KIND_SUFFIX[kind]));
    } catch (failure) {
      toast({ message: `${KIND_LABEL[kind]} could not be downloaded`, hint: errorText(failure), tone: "error" });
    }
  };

  const done = () => {
    setPending(null);
    reload();
    changed();
  };

  let stored: ReactNode = null;
  if (doc.stored.length) {
    stored = (
      <Section id="sign-stored" title="Stored copies">
        <ul className="sign-files">
          {doc.stored.map((file) => (
            <li key={file.kind} className="sign-files__row">
              <span>
                <span className="sign-strong">{KIND_LABEL[file.kind]}</span>
                <span className="sign-muted sign-block sign-small">
                  {formatBytes(file.size)} · kept {formatDateTime(file.stored_at)} · SHA-256 <code className="sign-wrap">{file.sha256}</code>
                </span>
              </span>
              <Button size="sm" icon="download" aria-label={`Download ${KIND_LABEL[file.kind].toLowerCase()}`} onClick={() => void download(file.kind)}>
                Download
              </Button>
            </li>
          ))}
        </ul>
      </Section>
    );
  }

  return (
    <div className="sign-detail">
      <Header doc={doc} onAction={setPending} download={(kind) => void download(kind)} />
      <div className="sign-detail__grid">
        <div className="sign-detail__side">
          <Section
            id="sign-recipients"
            title={doc.signing_order === "sequential" ? "Recipients, in signing order" : "Recipients"}
            actions={
              doc.status === "pending" && doc.recipients.filter((person) => person.signing_url).length > 1 ? (
                <CopyLink text={allLinksText(doc.recipients)} label="Copy all links">
                  Copy all links
                </CopyLink>
              ) : null
            }
          >
            <Recipients doc={doc} />
          </Section>
          {stored}
          {doc.status === "completed" ? (
            <Section id="sign-shares" title="Share links">
              <Shares doc={doc} />
            </Section>
          ) : null}
          <Section id="sign-history" title="History">
            <Timeline id={doc.id} />
          </Section>
          <Section id="sign-about" title="Details">
            <KeyValues
              rows={[
                ["Distribution", doc.distribution === "email" ? "Emailed by the server" : "Links shared by the sender"],
                ["Signing order", doc.signing_order === "sequential" ? "One after another" : "Everyone at once"],
                ["Fields", plural(doc.fields.length, "field")],
                ["Created", formatDateTime(doc.created_at)],
              ]}
            />
          </Section>
          <NdaCopy id={doc.id} />
        </div>
        <section className="sign-detail__preview" aria-label="Preview">
          <PdfPages pdf={pdf} title={doc.title} />
        </section>
      </div>
      {pending === "send" ? <SendDialog doc={doc} onClose={() => setPending(null)} onSent={() => { reload(); changed(); }} /> : null}
      {pending === "rename" ? (
        <RenameDialog
          title={doc.title}
          what="document"
          onClose={() => setPending(null)}
          onSave={async (title) => {
            await signApi.updateDocument(doc.id, { title });
            toast({ message: `Renamed to ${title}`, tone: "ok" });
            done();
          }}
        />
      ) : null}
      {pending === "void" ? (
        <Confirm
          title={`Void “${doc.title}”?`}
          confirm="Void document"
          danger
          reason="Reason (optional, recipients see it)"
          onClose={() => setPending(null)}
          onConfirm={async (reason) => {
            await signApi.void(doc.id, reason || undefined);
            toast({ message: `${doc.title} voided`, tone: "ok" });
            done();
          }}
        >
          <p>Signing links stop working. Signatures already given stay in the history.</p>
        </Confirm>
      ) : null}
      {pending === "delete" ? (
        <Confirm
          title={`Delete “${doc.title}”?`}
          confirm="Delete"
          danger
          onClose={() => setPending(null)}
          onConfirm={async () => {
            await signApi.deleteDocument(doc.id);
            toast({ message: `${doc.title} deleted`, tone: "ok" });
            changed();
            navigate(paths.documents());
          }}
        >
          <p>The document and its fields are removed. This cannot be undone.</p>
        </Confirm>
      ) : null}
    </div>
  );
}

/** `/sign/documents/<id>`: status, actions, recipients and their links, history, stored copies, shares and a preview. */
export function DocumentDetail({ id }: { id: string }) {
  const { version } = useSign();
  const loaded = useLoad(() => signApi.document(id), `${id}/${version}`);
  if (loaded.error && !loaded.data) {
    return loaded.error.status === 404 ? (
      <EmptyState icon="doc" title="This document is gone" body="It was deleted, or it was never shared with you." action={<Link to={paths.documents()}>Back to documents</Link>} />
    ) : (
      <div className="sign-error" role="alert">
        <span>The document could not be loaded. {errorText(loaded.error)}</span>
        <Button size="sm" onClick={loaded.reload}>
          Try again
        </Button>
      </div>
    );
  }
  if (!loaded.data) {
    return (
      <div className="sign-skeleton" aria-busy="true" aria-label="Loading the document">
        <Skeleton height={32} />
        <Skeleton height={120} />
      </div>
    );
  }
  return <Body doc={loaded.data} reload={loaded.reload} />;
}
