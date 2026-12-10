import "./notifications.css";

import { type ChangeEvent, type FormEvent, type ReactNode, useState } from "react";

import { ApiError } from "../api/client";
import { isIos } from "../mobile/native";
import { useSession } from "../shell/session";
import { useLoad } from "../shell/useLoad";
import { Button, Card, EmptyState, Field, Input, Select, Spinner, StatusDot, Switch, Textarea, useToast } from "../ui";
import {
  type ApnsConfig,
  type Delivery,
  notifyApi,
  type PreferenceKey,
  type Preferences,
  type QuietHours,
  type TestResult,
} from "./api";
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

/** Whether `HH:MM` is a time of day. */
export const isClock = (value: string): boolean => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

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
  const [quiet, setQuiet] = useState<QuietHours>(preferences.quiet_hours ?? { start: "22:00", end: "07:00", tz: localZone() });
  const [saving, setSaving] = useState(false);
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
  const quietValid = isClock(quiet.start) && isClock(quiet.end) && quiet.tz.trim() !== "";
  const changed =
    quietOn && (quiet.start !== preferences.quiet_hours?.start || quiet.end !== preferences.quiet_hours?.end || quiet.tz !== preferences.quiet_hours?.tz);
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
            disabled={saving}
            onChange={(on) => void save({ ...preferences, quiet_hours: on ? quiet : null })}
          />
        </SettingRow>
        {quietOn ? (
          <form
            className="notify-quiet"
            onSubmit={(event: FormEvent) => {
              event.preventDefault();
              if (quietValid) void save({ ...preferences, quiet_hours: quiet });
            }}
          >
            <Field label="From">
              <Input type="time" mono value={quiet.start} onChange={(e: ChangeEvent<HTMLInputElement>) => setQuiet({ ...quiet, start: e.target.value })} />
            </Field>
            <Field label="Until">
              <Input type="time" mono value={quiet.end} onChange={(e: ChangeEvent<HTMLInputElement>) => setQuiet({ ...quiet, end: e.target.value })} />
            </Field>
            <Field label="Time zone" hint="Area/City">
              <Input mono value={quiet.tz} onChange={(e: ChangeEvent<HTMLInputElement>) => setQuiet({ ...quiet, tz: e.target.value })} />
            </Field>
            <Button type="submit" disabled={!changed || !quietValid} busy={saving}>
              Save quiet hours
            </Button>
          </form>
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

function ApnsForm({ config, onSaved }: { config: ApnsConfig; onSaved: () => void }) {
  const toast = useToast();
  const [form, setForm] = useState({ team_id: config.team_id, key_id: config.key_id, bundle_id: config.bundle_id, environment: config.environment, key_p8: "" });
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<TestResult | null>(null);
  const set = (key: keyof typeof form) => (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setForm({ ...form, [key]: event.target.value });
  const readKey = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) setForm({ ...form, key_p8: await file.text() });
  };
  const ready = form.team_id.trim() && form.key_id.trim() && form.bundle_id.trim() && (config.configured || form.key_p8.includes("PRIVATE KEY"));
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const body = { team_id: form.team_id.trim(), key_id: form.key_id.trim(), bundle_id: form.bundle_id.trim(), environment: form.environment };
      await notifyApi.saveApns(form.key_p8.trim() ? { ...body, key_p8: form.key_p8.trim() } : body);
      onSaved();
      toast({ tone: "ok", message: "Apple push setup saved" });
    } catch (error) {
      toast({ tone: "error", message: "Could not save", hint: problem(error) });
    } finally {
      setBusy(false);
    }
  };
  const clear = async () => {
    setBusy(true);
    try {
      await notifyApi.clearApns();
      onSaved();
    } catch (error) {
      toast({ tone: "error", message: "Could not clear", hint: problem(error) });
    } finally {
      setBusy(false);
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
    <form className="notify-apns" onSubmit={(event) => void save(event)}>
      <div className="notify-apns__status">
        {config.configured ? <StatusDot tone="ok" label="Configured: the server sends pushes" /> : <StatusDot tone="neutral" label="Not set up: notifications stay in the inbox" />}
      </div>
      <p className="notify-settings__foot">
        From your Apple developer account: the Team ID, an APNs key (Keys → +, Apple Push Notifications service) and its Key ID, and the
        bundle ID the app was built with.
      </p>
      <div className="notify-apns__grid">
        <Field label="Team ID">
          <Input mono value={form.team_id} onChange={set("team_id")} autoCapitalize="characters" spellCheck={false} placeholder="ABCDE12345" />
        </Field>
        <Field label="Key ID">
          <Input mono value={form.key_id} onChange={set("key_id")} autoCapitalize="characters" spellCheck={false} placeholder="KEY1234567" />
        </Field>
        <Field label="Bundle ID">
          <Input mono value={form.bundle_id} onChange={set("bundle_id")} autoCapitalize="none" spellCheck={false} placeholder="org.omegastarzero.app" />
        </Field>
        <Field label="APNs environment">
          <Select options={ENVIRONMENTS} value={form.environment} onChange={(value) => setForm({ ...form, environment: value === "sandbox" ? "sandbox" : "production" })} />
        </Field>
      </div>
      <Field label="APNs key (.p8)" hint={config.configured ? "A key is stored. Paste or choose a new one to replace it." : "Paste the file's text or choose the file."}>
        <Textarea className="notify-apns__key" rows={4} value={form.key_p8} onChange={set("key_p8")} spellCheck={false} placeholder="-----BEGIN PRIVATE KEY-----" />
      </Field>
      <label className="ui-btn notify-apns__file">
        Choose .p8 file
        <input type="file" accept=".p8,text/plain" onChange={(event) => void readKey(event)} />
      </label>
      <div className="notify-apns__actions">
        <Button type="submit" variant="primary" busy={busy} disabled={!ready}>
          Save
        </Button>
        <Button type="button" icon="bell" busy={testing} disabled={!config.configured} onClick={() => void runTest()}>
          Test
        </Button>
        {config.configured ? (
          <Button type="button" variant="ghost" onClick={() => void clear()} disabled={busy}>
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
    </form>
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
