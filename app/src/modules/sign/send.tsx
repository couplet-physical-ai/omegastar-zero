import { useId, useState } from "react";

import { Button, Dialog, Input, Textarea, useToast } from "../../ui";
import { errorText, signApi } from "./api";
import { ROLE_LABEL } from "./format";
import { CopyLink, allLinksText, useSign } from "./parts";
import type { Distribution, Recipient, SignDocument } from "./types";

export interface SendDialogProps {
  doc: SignDocument;
  onClose: () => void;
  onSent: (doc: SignDocument) => void;
  /** Runs before sending, as the editor saving its changes; a throw stops the send. */
  before?: () => Promise<void>;
}

/** The signing links of a sent document, each with a Copy button. */
export function SigningLinks({ recipients }: { recipients: readonly Recipient[] }) {
  const linked = recipients.filter((person) => person.signing_url);
  if (!linked.length) return <p className="sign-muted">No one has a signing link: copies go out once everyone has signed.</p>;
  return (
    <div className="sign-stack">
      {linked.length > 1 ? (
        <div>
          <CopyLink text={allLinksText(linked)} label="Copy all signing links">
            Copy all links
          </CopyLink>
        </div>
      ) : null}
    <ul className="sign-links">
      {linked.map((person) => (
        <li key={person.id} className="sign-links__row">
          <span className="sign-links__who">
            <span className="sign-strong">{person.name}</span>
            <span className="sign-muted">
              {" "}
              · {ROLE_LABEL[person.role]}
              {person.status === "waiting" ? " · waiting for earlier signers" : ""}
            </span>
          </span>
          <code className="sign-links__url">{person.signing_url}</code>
          <CopyLink text={person.signing_url ?? ""} label={`Copy signing link for ${person.name}`} />
        </li>
      ))}
    </ul>
    </div>
  );
}

/** Sends a draft: links you share yourself (the default) or email from the server, then shows each link. */
export function SendDialog({ doc, onClose, onSent, before }: SendDialogProps) {
  const { info } = useSign();
  const toast = useToast();
  const [distribution, setDistribution] = useState<Distribution>(doc.distribution === "email" && info.email ? "email" : "link");
  const [subject, setSubject] = useState(doc.subject ?? `Please sign: ${doc.title}`);
  const [message, setMessage] = useState(doc.message ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<SignDocument | null>(null);
  const subjectId = useId();
  const messageId = useId();
  const name = useId();

  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      await before?.();
      const done = await signApi.send(doc.id, distribution === "email" ? { distribution, subject, message } : { distribution });
      setSent(done);
      onSent(done);
      toast({ message: `${done.title} is out for signature`, tone: "ok" });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    return (
      <Dialog open wide onClose={onClose} title="Sent for signature" footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
        <div className="sign-stack">
          <p>
            {sent.distribution === "email"
              ? "Each recipient got an email with their link. You can also copy a link and share it yourself."
              : "Nobody was emailed. Copy each link and send it to its recipient; a link is personal, so send it only to that person."}
          </p>
          <SigningLinks recipients={sent.recipients} />
        </div>
      </Dialog>
    );
  }

  const noSigner = !doc.recipients.length;
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Send “${doc.title}”`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon="arrowRight" busy={busy} disabled={noSigner} onClick={() => void send()}>
            Send
          </Button>
        </>
      }
    >
      <form
        className="sign-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        {noSigner ? <p className="sign-notice">Add at least one recipient in the editor before sending.</p> : null}
        <fieldset className="sign-choice">
          <legend className="ui-field__label">How recipients get their link</legend>
          <label className="sign-choice__option">
            <input type="radio" name={name} value="link" checked={distribution === "link"} onChange={() => setDistribution("link")} />
            <span>
              <span className="sign-strong">Share links myself</span>
              <span className="sign-muted sign-block">Nobody is emailed. After sending you copy each person&apos;s link.</span>
            </span>
          </label>
          <label className="sign-choice__option">
            <input
              type="radio"
              name={name}
              value="email"
              checked={distribution === "email"}
              disabled={!info.email}
              onChange={() => setDistribution("email")}
            />
            <span>
              <span className="sign-strong">Email recipients</span>
              <span className="sign-muted sign-block">
                {info.email ? "The server emails each person their link, and reminders when you ask." : "Not available: this server has no outgoing email set up. Share links instead."}
              </span>
            </span>
          </label>
        </fieldset>
        {distribution === "email" ? (
          <>
            <div className="ui-field">
              <label className="ui-field__label" htmlFor={subjectId}>
                Subject
              </label>
              <Input id={subjectId} value={subject} onChange={(event) => setSubject(event.target.value)} />
            </div>
            <div className="ui-field">
              <label className="ui-field__label" htmlFor={messageId}>
                Message
              </label>
              <Textarea id={messageId} rows={4} value={message} onChange={(event) => setMessage(event.target.value)} placeholder="Optional" />
            </div>
          </>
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
