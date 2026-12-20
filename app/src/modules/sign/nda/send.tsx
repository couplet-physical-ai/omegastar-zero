import { useId, useState } from "react";

import { useLoad } from "../../../shell/useLoad";
import { Button, Dialog, Input, cx } from "../../../ui";
import { ApiError } from "../../../api/client";
import { errorText } from "../api";
import { ndaApi } from "./api";
import { KIND_ABOUT, KIND_NAME, type NdaKind } from "./types";
import { FieldMark } from "../../../ui/form/mark";

/** Where to set our company; the server's refusal names the same place. */
export const NO_COMPANY_FIX = "Set your company name in Sign > NDAs > Our company first.";

export interface SendNdaProps {
  kind?: NdaKind;
  /** Admins get a button to the setting when our company is not set; others are told to ask an admin. */
  admin?: boolean;
  /** Opens Sign > NDAs with the Our company field focused. */
  onOpenSettings?: () => void;
  onClose: () => void;
  onSent: (documentId: string) => void;
}

const KINDS: NdaKind[] = ["nda", "mnda"];

/** "Send NDA": the counterparty's name, email and company, NDA or MNDA, then one click. */
export function SendNdaDialog({ kind: initial = "nda", admin = false, onOpenSettings, onClose, onSent }: SendNdaProps) {
  const docs = useLoad(() => ndaApi.list(), "nda-list");
  const settings = useLoad(() => ndaApi.settings(), "nda-send-settings");
  const [refused, setRefused] = useState(false);
  const [kind, setKind] = useState<NdaKind>(initial);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [company, setCompany] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = { name: useId(), email: useId(), company: useId(), kind: useId() };
  const available = new Set((docs.data?.items ?? []).map((item) => item.kind));
  const missing = docs.data !== undefined && !available.has(kind);
  const noCompany = refused || (settings.data !== undefined && !settings.data.company && !settings.data.company_default);

  const send = async () => {
    if (!name.trim() || !email.trim() || !company.trim()) {
      setError("Fill in the name, email and company.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const sent = await ndaApi.send(kind, { counterparty_name: name.trim(), counterparty_email: email.trim(), counterparty_company: company.trim() });
      onSent(sent.document.id);
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === "sign_nda_no_company") setRefused(true);
      else setError(errorText(failure));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="Send an NDA"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={missing || noCompany} onClick={() => void send()}>
            Send {KIND_NAME[kind]}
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
        <fieldset className="nda-kinds">
          <legend className="ui-field__label" id={ids.kind}>
            Agreement
          </legend>
          {KINDS.map((option) => (
            <label key={option} className={cx("nda-kind", kind === option && "nda-kind--on")}>
              <input
                type="radio"
                name={ids.kind}
                value={option}
                checked={kind === option}
                aria-label={KIND_NAME[option]}
                aria-describedby={`${ids.kind}-${option}`}
                onChange={() => setKind(option)}
              />
              <span className="nda-kind__name" aria-hidden="true">
                {KIND_NAME[option]}
              </span>
              <span className="sign-muted sign-small" id={`${ids.kind}-${option}`}>
                {KIND_ABOUT[option]}
              </span>
            </label>
          ))}
        </fieldset>
        {missing ? <p className="sign-muted">There is no {KIND_NAME[kind]} to send. An admin creates it under NDAs.</p> : null}
        {noCompany ? (
          <div className="nda-no-company" role="status">
            <p>{NO_COMPANY_FIX}</p>
            {admin && onOpenSettings ? (
              <Button size="sm" onClick={onOpenSettings}>
                Open NDA settings
              </Button>
            ) : (
              <p className="sign-muted">Ask an admin to set it.</p>
            )}
          </div>
        ) : null}
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={ids.name}>
            Name
            <FieldMark required />
          </label>
          <Input id={ids.name} value={name} autoComplete="off" onChange={(event) => setName(event.target.value)} placeholder="Who signs for them" />
        </div>
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={ids.email}>
            Email
            <FieldMark required />
          </label>
          <Input id={ids.email} type="email" value={email} autoComplete="off" onChange={(event) => setEmail(event.target.value)} />
        </div>
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={ids.company}>
            Company
            <FieldMark required />
          </label>
          <Input id={ids.company} value={company} autoComplete="off" onChange={(event) => setCompany(event.target.value)} />
        </div>
        {error ? (
          <p className="sign-error" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
    </Dialog>
  );
}
