// CRM for admins: the engine's state, taking it away (the records stay) and deleting everything for good.
import { useState } from "react";

import { ApiError } from "../../api/client";
import { Button, FormDialog, StatusDot, TextField, type Tone, useForm } from "../../ui";
import { formatDateTime } from "../erp/format";
import { type CrmStatus, crm, errorText } from "./api";

function stateOf(status: CrmStatus): { label: string; tone: Tone } {
  if (status.state === "ready") return { label: "Ready", tone: "ok" };
  if (status.state === "installing") return { label: "Installing", tone: "warn" };
  if (status.state === "unreachable") return { label: "Not answering", tone: "error" };
  return { label: status.error ? "Install failed" : "Not installed", tone: status.error ? "error" : "neutral" };
}

/** The answer in words a person reads, kept as an `ApiError` so the form puts it on its field. */
function plain(failure: unknown): unknown {
  if (!(failure instanceof ApiError)) return failure;
  const words = failure.code === "crm_unavailable" ? `${errorText(failure)} Nothing was changed.` : errorText(failure);
  return new ApiError(failure.status, failure.code, words, "", failure.fields);
}

function RemoveDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const form = useForm({
    formKey: null,
    initial: {},
    onSubmit: async () => {
      try {
        return await crm.adminRemove();
      } catch (failure) {
        throw plain(failure);
      }
    },
    onSuccess: onDone,
  });
  return (
    <FormDialog form={form} danger title="Remove CRM?" submit="Remove" onClose={onClose}>
      <p>CRM stops for everyone. Your companies, people, deals and notes stay on the server, and installing CRM again brings them back.</p>
    </FormDialog>
  );
}

function PurgeDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [again, setAgain] = useState(false);
  const form = useForm({
    formKey: null,
    initial: { confirm: "" },
    rules: { confirm: { label: "Confirmation", required: true } },
    serverCodes: { crm_confirm: "confirm" },
    onSubmit: async (values: { confirm: string }) => {
      try {
        return await crm.adminPurge(values.confirm.trim());
      } catch (failure) {
        // A purge that stopped halfway finishes when it runs again.
        setAgain(!(failure instanceof ApiError && failure.code === "crm_confirm"));
        throw plain(failure);
      }
    },
    onSuccess: onDone,
  });
  return (
    <FormDialog form={form} danger title="Delete CRM data?" submit={again ? "Try again" : "Delete everything"} onClose={onClose} description="This cannot be undone.">
      <p>Every company, person, deal and note is deleted for good. A new install starts empty.</p>
      <TextField name="confirm" label="Type crm to confirm" autoComplete="off" spellCheck={false} autoCapitalize="off" form={form} />
    </FormDialog>
  );
}

/** The Admin tab, for people with `crm:admin`. `onChanged` asks the page for the status again. */
export function AdminPanel({ status, onChanged }: { status: CrmStatus; onChanged: () => void }) {
  const [dialog, setDialog] = useState<"remove" | "purge" | null>(null);
  const state = stateOf(status);
  const done = () => {
    setDialog(null);
    onChanged();
  };
  return (
    <div className="crm-admin">
      <section className="crm-admin__section" aria-label="Engine">
        <h2 className="crm-subhead">Engine</h2>
        <dl className="crm-kv">
          <div className="crm-kv__row">
            <dt>State</dt>
            <dd>
              <StatusDot tone={state.tone} label={state.label} />
            </dd>
          </div>
          {status.error ? (
            <div className="crm-kv__row">
              <dt>Last install</dt>
              <dd>Failed: {status.error}</dd>
            </div>
          ) : null}
        </dl>
      </section>
      <section className="crm-admin__section" aria-label="Take CRM away">
        <h2 className="crm-subhead">Take CRM away</h2>
        <p className="crm-muted">Removing stops the engine and keeps your records, so a later install finds them again. Deleting CRM data removes the records too.</p>
        <div className="crm-actions">
          <Button size="sm" onClick={() => setDialog("remove")}>
            Remove CRM
          </Button>
          <Button size="sm" variant="danger" onClick={() => setDialog("purge")}>
            Delete CRM data…
          </Button>
        </div>
      </section>
      {dialog === "remove" ? <RemoveDialog onClose={() => setDialog(null)} onDone={done} /> : null}
      {dialog === "purge" ? <PurgeDialog onClose={() => setDialog(null)} onDone={done} /> : null}
    </div>
  );
}

/** When a failed install tries again, for the not-ready page. */
export const retryText = (status: CrmStatus): string => (status.retry_at ? `It tries again ${formatDateTime(status.retry_at)}.` : "It tries again by itself.");
