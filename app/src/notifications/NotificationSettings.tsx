import "./notifications.css";

import { type ChangeEvent, type ReactNode, useState } from "react";

import { ApiError } from "../api/client";
import { isIos } from "../mobile/native";
import { apnsRules, apnsServerCodes, apnsServerFields, type ApnsValues, quietRules, quietServerCodes, type QuietValues } from "../settings/rules";
import { useSession } from "../shell/session";
import { useLoad } from "../shell/useLoad";
import {
  Button,
  Card,
  EmptyState,
  type FieldBinding,
  Form,
  FormField,
  formKey,
  FormStatus,
  Input,
  SelectField,
  Spinner,
  StatusDot,
  SubmitButton,
  Switch,
  Textarea,
  TextField,
  useForm,
  useToast,
} from "../ui";
import { type ApnsConfig, type ApnsEnvironment, type Delivery, notifyApi, type PreferenceKey, type Preferences, type TestResult } from "./api";
import { useNotifyEnabled } from "./Bell";
import { PushSwitch } from "./PushSwitch";

/** One setting: its name and a line about it on the left, its control on the right. */
function SettingRow({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="notify-setting">
      <span className="notify-setting__text">
        <span className="notify-setting__label">{label}</span>
        {hint ? <span className="notify-setting__hint">{hint}</span> : null}
      </span>
      {children}
    </div>
  );
}

export const KINDS: ReadonlyArray<{ key: PreferenceKey; label: string }> = [
  { key: "chat_direct", label: "Direct messages" },
  { key: "chat_mention", label: "Mentions in chat" },
  { key: "chat_followed", label: "Replies in topics you follow" },
  { key: "connections", label: "Connection requests and decisions" },
  { key: "docs", label: "Comments and mentions in Docs" },
  { key: "passwords", label: "Shared passwords" },
  { key: "access", label: "Roles you were given" },
  { key: "modules", label: "Installed service modules" },
];

const problem = (error: unknown): string => (error instanceof ApiError || error instanceof Error ? error.message : String(error));

export const localZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export { isClock } from "../settings/rules";

const DELIVERY: Record<Delivery, string> = {
  sent: "Sent",
  removed: "Apple called the token dead, so the server removed this device",
  failed: "Not sent",
  not_configured: "Apple push is not set up on this server",
};

/** One line per device for the test result: its name and whether the push went out. */
export function testLines(result: TestResult): Array<{ id: string; name: string; ok: boolean; detail: string }> {
  return result.devices.map((row, index) => {
    const why = [row.status ? `Apple answered ${row.status}` : "", row.reason ?? ""].filter(Boolean).join(": ");
    return {
      id: row.device_id,
      name: row.name || `Device ${index + 1}`,
      ok: row.result === "sent",
      detail: row.result === "failed" && why ? why : DELIVERY[row.result],
    };
  });
}

function PreferenceList({ initial }: { initial: Preferences }) {
  const toast = useToast();
  const [preferences, onSaved] = useState(initial);
  const [saving, setSaving] = useState(false);
  const quiet = useForm({
    formKey: formKey("notify", "quiet-hours"),
    initial: initial.quiet_hours ?? { start: "22:00", end: "07:00", tz: localZone() },
    rules: quietRules,
    serverCodes: quietServerCodes,
    onSubmit: (values: QuietValues) => notifyApi.savePreferences({ ...preferences, quiet_hours: { start: values.start, end: values.end, tz: values.tz.trim() } }),
    onSuccess: (saved) => onSaved(saved),
  });
  const save = async (next: Preferences) => {
    setSaving(true);
    try {
      onSaved(await notifyApi.savePreferences(next));
    } catch (error) {
      toast({ tone: "error", message: "Could not save", hint: problem(error) });
    } finally {
      setSaving(false);
    }
  };
  const quietOn = Boolean(preferences.quiet_hours);
  return (
    <>
      <Card title="Notify me about">
        {KINDS.map((kind) => (
          <SettingRow key={kind.key} label={kind.label}>
            <Switch label={kind.label} checked={preferences[kind.key]} disabled={saving} onChange={(on) => void save({ ...preferences, [kind.key]: on })} />
          </SettingRow>
        ))}
        <p className="notify-settings__foot">The inbox keeps everything. These switches choose what reaches your phone.</p>
      </Card>
      <Card title="Quiet hours">
        <SettingRow label="Hold pushes overnight" hint="They wait in the inbox and arrive when quiet hours end.">
          <Switch
            label="Quiet hours"
            checked={quietOn}
            disabled={saving || quiet.submitting}
            onChange={(on) => void save({ ...preferences, quiet_hours: on ? { ...quiet.values, tz: quiet.values.tz.trim() } : null })}
          />
        </SettingRow>
        {quietOn ? (
          <>
            <FormStatus form={quiet} />
            <form {...quiet.formProps} className="notify-quiet" aria-label="Quiet hours">
              <TextField form={quiet} name="start" label="From" type="time" mono />
              <TextField form={quiet} name="end" label="Until" type="time" mono />
              <TextField form={quiet} name="tz" label="Time zone" hint="Area/City" mono autoComplete="off" />
              <SubmitButton form={quiet} variant="default" disabled={!quiet.dirty}>
                Save quiet hours
              </SubmitButton>
            </form>
          </>
        ) : null}
      </Card>
    </>
  );
}

function TestPush() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      setResult(await notifyApi.test());
    } catch (failure) {
      setError(problem(failure));
    } finally {
      setBusy(false);
    }
  };
  const lines = result ? testLines(result) : [];
  return (
    <div className="notify-test">
      <Button icon="bell" busy={busy} onClick={() => void send()}>
        Send a test notification
      </Button>
      {error ? <StatusDot tone="error" label={error} /> : null}
      {result ? (
        <ul className="notify-test__lines">
          <li>
            <StatusDot tone="ok" label="Added to your inbox" />
          </li>
          {lines.length === 0 ? (
            <li>
              <StatusDot tone="neutral" label="No phone is registered for you" />
            </li>
          ) : (
            lines.map((line) => (
              <li key={line.id}>
                <StatusDot tone={line.ok ? "ok" : "error"} label={`${line.name}: ${line.detail}`} />
              </li>
            ))
          )}
        </ul>
      ) : null}
    </div>
  );
}

const ENVIRONMENTS = [
  { value: "production", label: "Production (TestFlight and App Store builds)" },
  { value: "sandbox", label: "Sandbox (builds run from Xcode)" },
];

/** Admins: the APNs key the server signs pushes with. The .p8 never comes back from the server. */
export function ApplePushSetup() {
  const loaded = useLoad(() => notifyApi.apns(), "apns");
  if (loaded.loading && !loaded.data) return <Spinner />;
  if (!loaded.data) return <StatusDot tone="error" label={loaded.error?.message ?? "The setup did not load"} />;
  return <ApnsForm key={JSON.stringify(loaded.data)} config={loaded.data} onSaved={loaded.reload} />;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function appleId(field: FieldBinding, placeholder: string, autoCapitalize: "characters" | "none") {
  return (
    <Input
      id={field.id}
      name={field.name}
      mono
      value={text(field.value)}
      onChange={(event) => field.onChange(event.target.value)}
      onBlur={field.onBlur}
      autoCapitalize={autoCapitalize}
      spellCheck={false}
      autoComplete="off"
      placeholder={placeholder}
      aria-invalid={field.error ? true : undefined}
      aria-describedby={field.describedBy}
      aria-required={field.required ? true : undefined}
    />
  );
}

function ApnsForm({ config, onSaved }: { config: ApnsConfig; onSaved: () => void }) {
  const toast = useToast();
  const [clearing, setClearing] = useState(false);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<TestResult | null>(null);
  const form = useForm({
    formKey: formKey("notify", "apns"),
    initial: { teamId: config.team_id, keyId: config.key_id, bundleId: config.bundle_id, environment: config.environment, keyP8: "" },
    rules: apnsRules(config.configured),
    secret: ["keyP8"],
    serverFields: apnsServerFields,
    serverCodes: apnsServerCodes,
    onSubmit: (values: ApnsValues) => {
      const environment: ApnsEnvironment = values.environment === "sandbox" ? "sandbox" : "production";
      const body = { team_id: values.teamId.trim(), key_id: values.keyId.trim(), bundle_id: values.bundleId.trim(), environment };
      const key = values.keyP8.trim();
      return notifyApi.saveApns(key ? { ...body, key_p8: key } : body);
    },
    onSuccess: () => {
      toast({ tone: "ok", message: "Apple push setup saved" });
      onSaved();
    },
  });
  const readKey = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) form.set("keyP8", await file.text());
  };
  const clear = async () => {
    setClearing(true);
    try {
      await notifyApi.clearApns();
      onSaved();
    } catch (error) {
      toast({ tone: "error", message: "Could not clear", hint: problem(error) });
    } finally {
      setClearing(false);
    }
  };
  const runTest = async () => {
    setTesting(true);
    try {
      setTest(await notifyApi.test());
    } catch (error) {
      toast({ tone: "error", message: "The test failed", hint: problem(error) });
    } finally {
      setTesting(false);
    }
  };
  return (
    <Form form={form} className="notify-apns" aria-label="Apple push setup">
      <div className="notify-apns__status">
        {config.configured ? <StatusDot tone="ok" label="Configured: the server sends pushes" /> : <StatusDot tone="neutral" label="Not set up: notifications stay in the inbox" />}
      </div>
      <p className="notify-settings__foot">
        From your Apple developer account: the Team ID, an APNs key (Keys → +, Apple Push Notifications service) and its Key ID, and the
        bundle ID the app was built with.
      </p>
      <div className="notify-apns__grid">
        <FormField name="teamId" label="Team ID">
          {(field) => appleId(field, "ABCDE12345", "characters")}
        </FormField>
        <FormField name="keyId" label="Key ID">
          {(field) => appleId(field, "KEY1234567", "characters")}
        </FormField>
        <FormField name="bundleId" label="Bundle ID">
          {(field) => appleId(field, "org.omegastarzero.app", "none")}
        </FormField>
        <SelectField name="environment" label="APNs environment" options={ENVIRONMENTS} />
      </div>
      <FormField
        name="keyP8"
        label="APNs key (.p8)"
        hint={config.configured ? "A key is stored. Paste or choose a new one to replace it." : "Paste the file's text or choose the file."}
        secret
      >
        {(field) => (
          <Textarea
            id={field.id}
            name={field.name}
            className="notify-apns__key"
            rows={4}
            value={text(field.value)}
            onChange={(event) => field.onChange(event.target.value)}
            onBlur={field.onBlur}
            spellCheck={false}
            autoComplete="off"
            placeholder="-----BEGIN PRIVATE KEY-----"
            aria-invalid={field.error ? true : undefined}
            aria-describedby={field.describedBy}
            aria-required={field.required ? true : undefined}
          />
        )}
      </FormField>
      <label className="ui-btn notify-apns__file">
        Choose .p8 file
        <input type="file" accept=".p8,text/plain" onChange={(event) => void readKey(event)} />
      </label>
      <div className="notify-apns__actions">
        <SubmitButton>Save</SubmitButton>
        <Button type="button" icon="bell" busy={testing} disabled={!config.configured} onClick={() => void runTest()}>
          Test
        </Button>
        {config.configured ? (
          <Button type="button" variant="ghost" onClick={() => void clear()} busy={clearing} disabled={clearing || form.submitting}>
            Remove key
          </Button>
        ) : null}
      </div>
      {test ? (
        <ul className="notify-test__lines">
          {testLines(test).map((line) => (
            <li key={line.id}>
              <StatusDot tone={line.ok ? "ok" : "error"} label={`${line.name}: ${line.detail}`} />
            </li>
          ))}
        </ul>
      ) : null}
    </Form>
  );
}

/** Settings → Notifications: what reaches this person's phone, quiet hours, a test, and (admins) Apple push setup. */
export function NotificationSettings() {
  const enabled = useNotifyEnabled();
  const { isAdmin, me } = useSession();
  const loaded = useLoad(() => notifyApi.preferences(), "preferences");
  if (!enabled) return <EmptyState icon="bell" title="Notifications are off on this server" body={isAdmin ? "Turn the Notifications module on under Modules." : "Ask an admin to turn them on."} />;
  const admin = isAdmin || me.permissions.includes("notify:admin");
  return (
    <div className="notify-settings">
      <Card title="This device">
        {isIos() ? <PushSwitch /> : <p className="notify-settings__foot">Pushes go to the iPhone app. Here, the bell shows what is new.</p>}
      </Card>
      {loaded.data ? (
        <PreferenceList key={JSON.stringify(loaded.data)} initial={loaded.data} />
      ) : loaded.error ? (
        <StatusDot tone="error" label={loaded.error.message} />
      ) : (
        <Spinner />
      )}
      <Card title="Check it works">
        <TestPush />
      </Card>
      {admin ? (
        <Card title="Apple push setup">
          <ApplePushSetup />
        </Card>
      ) : null}
    </div>
  );
}
