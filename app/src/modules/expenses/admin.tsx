import { useState } from "react";

import { api } from "../../api/client";
import { useLoad } from "../../shell/useLoad";
import { Button, Checkbox, Dialog, EmptyState, Field, IconButton, Input, Spinner, useToast } from "../../ui";
import { errorText, type Policy, type PolicyCategory, type Reading } from "./api";
import { CurrencyControl } from "./currency";

/** The key test's failure in plain words: the server answers a code, never shown as is. */
export function testText(code: string | undefined): string {
  if (code === "invalid_key") return "The key was refused. Check that it was pasted whole and is still active.";
  if (code === "reading_off") return "There is no key to test. Paste one first.";
  if (code === "unreachable") return "The reading service could not be reached. Check the API base URL, or try again.";
  return "The reading service did not accept the request. Try again in a minute.";
}

export function PoliciesTab({ policy, onSaved }: { policy: Policy; onSaved: () => void }) {
  const toast = useToast();
  const [currency, setCurrency] = useState(policy.currency);
  const [above, setAbove] = useState(policy.receipt_required_above ?? "");
  const [cats, setCats] = useState<PolicyCategory[]>(policy.categories);
  const [busy, setBusy] = useState(false);
  const [dropping, setDropping] = useState<number | null>(null);
  const edit = (i: number, patch: Partial<PolicyCategory>) => setCats((was) => was.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  async function save() {
    setBusy(true);
    try {
      await api.put("/api/v1/expenses/policy", {
        currency: currency.trim().toUpperCase(),
        receipt_required_above: above.trim() || null,
        categories: cats.filter((c) => c.name.trim()).map((c) => ({ ...c, name: c.name.trim(), limit: c.limit?.toString().trim() || null })),
      });
      toast({ message: "Policy saved", tone: "ok" });
      onSaved();
    } catch (e) {
      toast({ message: "That did not work", hint: errorText(e), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="exp-page">
      <div className="exp-section">
        <Field label="Default currency" required>
          {(id) => <CurrencyControl id={id} required value={currency} policyCurrency={policy.currency} onChange={setCurrency} />}
        </Field>
        <Field label="Receipt required above" required={false} hint="Leave blank to never require one">
          <Input inputMode="decimal" value={above} onChange={(e) => setAbove(e.target.value)} />
        </Field>
        <h2>Categories</h2>
        <div className="exp-cat exp-cat--head" aria-hidden="true">
          <span>Name</span>
          <span>Reimbursable</span>
          <span>Limit ({currency.trim().toUpperCase() || policy.currency})</span>
          <span />
        </div>
        {cats.map((c, i) => (
          <div className="exp-cat" key={c.id ?? `n${i}`}>
            <label className="exp-cat__field exp-cat__name">
              <span className="exp-cat__label">Name</span>
              <Input aria-label={`Category ${i + 1} name`} placeholder="Name" value={c.name} onChange={(e) => edit(i, { name: e.target.value })} />
            </label>
            <Checkbox label={<span className="exp-cat__label exp-cat__label--check">Reimbursable</span>} checked={c.reimbursable} onChange={(reimbursable) => edit(i, { reimbursable })} />
            <label className="exp-cat__field">
              <span className="exp-cat__label">Limit ({currency.trim().toUpperCase() || policy.currency})</span>
              <span className="exp-cat__money">
                <Input aria-label={`Category ${i + 1} limit in ${currency.trim().toUpperCase() || policy.currency}`} placeholder="No limit" inputMode="decimal" value={c.limit ?? ""} onChange={(e) => edit(i, { limit: e.target.value })} />
                <span className="exp-note" aria-hidden="true">{currency.trim().toUpperCase() || policy.currency}</span>
              </span>
            </label>
            <IconButton icon="trash" label={`Delete ${c.name || `category ${i + 1}`}`} size="sm" onClick={() => (c.name.trim() ? setDropping(i) : setCats((was) => was.filter((_, j) => j !== i)))} />
          </div>
        ))}
        <div className="exp-actions">
          <Button onClick={() => setCats((was) => [...was, { name: "", reimbursable: true, limit: null }])}>Add category</Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            Save policy
          </Button>
        </div>
      </div>
      <Dialog
        open={dropping !== null}
        onClose={() => setDropping(null)}
        role="alertdialog"
        title="Delete this category?"
        description="It is removed from the policy when you save. Expenses already in it keep the name."
        footer={
          <>
            <Button onClick={() => setDropping(null)}>Cancel</Button>
            <Button
              variant="danger"
              onClick={() => {
                setCats((was) => was.filter((_, j) => j !== dropping));
                setDropping(null);
              }}
            >
              Delete category
            </Button>
          </>
        }
      >
        <p>{dropping !== null ? cats[dropping]?.name : ""}</p>
      </Dialog>
    </div>
  );
}

export function SettingsTab() {
  const loaded = useLoad(() => api.get<Reading>("/api/v1/expenses/reading"), "reading");
  const models = useLoad(() => api.get<{ default: string }>("/api/v1/expenses/reading/models").catch(() => ({ default: "" })), "models");
  if (!loaded.data) return loaded.error ? <EmptyState title="Could not load settings" body={errorText(loaded.error)} /> : <Spinner label="Loading settings" />;
  return <SettingsForm key={JSON.stringify(loaded.data)} reading={loaded.data} defaultModel={models.data?.default ?? ""} onChanged={loaded.reload} />;
}

function SettingsForm({ reading, defaultModel, onChanged }: { reading: Reading; defaultModel: string; onChanged: () => void }) {
  const toast = useToast();
  const [model, setModel] = useState(reading.model);
  const [baseUrl, setBaseUrl] = useState(reading.base_url ?? "");
  const [key, setKey] = useState("");
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<string | null>(null);

  async function save(extra: { api_key?: string | null } = {}) {
    setBusy(true);
    try {
      await api.put<Reading>("/api/v1/expenses/reading", { model: model.trim() || undefined, base_url: baseUrl.trim() || null, ...extra });
      setKey("");
      setReplace(false);
      onChanged();
      toast({ message: "Settings saved", tone: "ok" });
    } catch (e) {
      toast({ message: "That did not work", hint: errorText(e), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  async function check() {
    setBusy(true);
    setTest(null);
    try {
      const out = await api.post<{ ok: boolean; code?: string }>("/api/v1/expenses/reading/test", key.trim() ? { api_key: key.trim() } : {});
      setTest(out.ok ? "The key works." : testText(out.code));
    } catch (e) {
      setTest(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const entering = !reading.api_key_set || replace;
  return (
    <div className="exp-page">
      <div className="exp-section">
        <h2>Receipt reading</h2>
        <p className="exp-note">With a key, the app reads each receipt and suggests the details. Without a key, you type the details yourself; receipts are still kept. The key is never shown again after it is saved.</p>
        <Field label="Receipt reading key" required={false}>
          {entering ? (
            <Input type="password" autoComplete="new-password" placeholder="Paste a key" value={key} onChange={(e) => setKey(e.target.value)} />
          ) : (
            <span>Set</span>
          )}
        </Field>
        {!entering ? null : !reading.api_key_set ? <span className="exp-note">Not set</span> : null}
        <div className="exp-actions">
          {reading.api_key_set && !replace ? <Button onClick={() => setReplace(true)}>Replace</Button> : null}
          {reading.api_key_set ? <Button onClick={() => void save({ api_key: null })}>Clear</Button> : null}
          <Button onClick={() => void check()} busy={busy}>
            Test key
          </Button>
        </div>
        {test ? <p role="status">{test}</p> : null}
        <Field label="Model" required={false} hint={defaultModel ? "Leave blank to use the standard model" : undefined}>
          <Input value={model} onChange={(e) => setModel(e.target.value)} />
        </Field>
        <Field label="API base URL" required={false} hint="Leave blank to use the standard address">
          <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
        </Field>
        <div className="exp-actions">
          <Button variant="primary" busy={busy} onClick={() => void save(key.trim() ? { api_key: key.trim() } : {})}>
            Save settings
          </Button>
        </div>
      </div>
    </div>
  );
}
