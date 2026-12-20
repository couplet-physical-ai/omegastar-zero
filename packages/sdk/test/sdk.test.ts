import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { formKey as appFormKey } from "../../../app/src/ui/form/draft";
import * as appMentions from "../../../app/src/ui/mentions";
import * as sdk from "../src/index";
import type { HostV1, HttpMethod, PeoplePickerProps } from "../src/types";

type Call = [string, HttpMethod, string, unknown];

function fakeHost(calls: Call[]): HostV1 {
  const fail = () => {
    throw new Error("not used here");
  };
  return {
    v: 1,
    appVersion: "test",
    sdkVersion: sdk.SDK_VERSION,
    useActor: () => ({ personId: "p1", email: "ada@example.com", name: "Ada", roles: ["member"], admin: false }),
    apiRequest: <T>(slug: string, method: HttpMethod, path: string, body?: unknown) => {
      calls.push([slug, method, path, body]);
      return Promise.resolve({ ok: true } as T);
    },
    useCollection: fail,
    useRecord: fail,
    useCoreQuery: fail,
    coreRequest: <T>(method: HttpMethod, path: string, body?: unknown) => {
      calls.push(["core", method, path, body]);
      return Promise.resolve({} as T);
    },
    useNavigate: fail,
    usePluginSettings: fail,
    usePluginStorage: fail,
    useTheme: () => ({ theme: "dark" }),
    toast: (text: string) => {
      calls.push(["toast", "POST", text, undefined]);
    },
  };
}

const slot = globalThis as unknown as Record<symbol, unknown>;

afterEach(() => {
  delete slot[sdk.HOST_KEY];
});

describe("host lookup", () => {
  test("throws outside the app", () => {
    expect(() => sdk.getHost()).toThrow("no host is published");
    expect(() => sdk.toast("hi")).toThrow("no host is published");
  });

  test("finds the host under the shared global symbol", () => {
    const host = fakeHost([]);
    slot[Symbol.for("omegastar-zero.host")] = host;
    expect(sdk.getHost()).toBe(host);
    expect(sdk.useActor()?.email).toBe("ada@example.com");
    expect(sdk.useTheme()).toEqual({ theme: "dark" });
  });
});

describe("config API client", () => {
  test("maps each method to its path under /api/v1/x/<slug>", async () => {
    const calls: Call[] = [];
    sdk.installHost(fakeHost(calls));
    const api = sdk.apiClient("tasks");
    await api.list({ status: "open", limit: 5 });
    await api.list();
    await api.query({ where: [{ field: "status", op: "eq", value: "open" }] });
    await api.get("a/b");
    await api.create({ title: "Write docs" });
    await api.update("id1", { status: "done" });
    await api.remove("id1");
    await api.batch([{ op: "delete", id: "id2" }]);
    await api.batch([{ op: "delete", id: "id3" }], "cleanup");
    expect(calls).toEqual([
      ["tasks", "GET", "?status=open&limit=5", undefined],
      ["tasks", "GET", "", undefined],
      ["tasks", "POST", "_query", { where: [{ field: "status", op: "eq", value: "open" }] }],
      ["tasks", "GET", "a%2Fb", undefined],
      ["tasks", "POST", "", { title: "Write docs" }],
      ["tasks", "PATCH", "id1", { status: "done" }],
      ["tasks", "DELETE", "id1", undefined],
      ["tasks", "POST", "_batch", { ops: [{ op: "delete", id: "id2" }] }],
      ["tasks", "POST", "_batch", { ops: [{ op: "delete", id: "id3" }], note: "cleanup" }],
    ]);
  });

  test("takes bodies typed by an interface, as form values are", async () => {
    // An interface has no index signature, so a Record<string, unknown> parameter refused it at type check.
    interface NewTask {
      title: string;
      status: "open" | "done";
    }
    const calls: Call[] = [];
    sdk.installHost(fakeHost(calls));
    const api = sdk.apiClient("tasks");
    const values: NewTask = { title: "Write docs", status: "open" };
    await api.create(values);
    await api.update("id1", values);
    await api.batch([{ op: "create", data: values }]);
    expect(calls.map((call) => call[3])).toEqual([values, values, { ops: [{ op: "create", data: values }] }]);
  });

  test("core requests and toasts go through the host", async () => {
    const calls: Call[] = [];
    sdk.installHost(fakeHost(calls));
    await sdk.coreRequest("GET", "/people?limit=5");
    sdk.toast("Saved", { tone: "good" });
    expect(calls).toEqual([
      ["core", "GET", "/people?limit=5", undefined],
      ["toast", "POST", "Saved", undefined],
    ]);
  });
});

const Picker = () => null;
const Input = () => null;
const Text = () => null;

describe("mentions", () => {
  const id = "0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d4";
  const samples = [
    `Ask @[Ada Lovelace](person:${id}) about @[Plan [v2\\]](doc:p1).`,
    `[@Ada](person:${id}) and @[Ada](person:${id}) twice`,
    "@[Bad](Person:x) @[](person:1) @[A\nB](person:2) [Ada](person:3) no mentions",
    `@[Back\\slash](person:${id})`,
  ];

  test("read and write the way the app does", () => {
    for (const text of samples) {
      expect(sdk.parseMentions(text)).toEqual(appMentions.parseMentions(text));
      expect(sdk.mentionsToPlainText(text)).toBe(appMentions.mentionsToPlainText(text));
      expect(sdk.extractMentions(text)).toEqual(appMentions.extractMentions(text));
      expect(sdk.extractMentions(text, "doc")).toEqual(appMentions.extractMentions(text, "doc"));
    }
    const mention = { kind: "person", id, label: " Ada\n [the] \\ one " };
    expect(sdk.mentionMarkup(mention)).toBe(appMentions.mentionMarkup(mention));
  });

  test("markup round trips", () => {
    const markup = sdk.mentionMarkup({ kind: "person", id, label: "Ada [ops]" });
    expect(markup).toBe(`@[Ada [ops\\]](person:${id})`);
    expect(sdk.parseMentions(`Hi ${markup}!`)).toEqual({
      text: "Hi @Ada [ops]!",
      mentions: [{ kind: "person", id, label: "Ada [ops]", start: 3, end: 13 }],
    });
    expect(sdk.extractMentions(`${markup} ${markup} @[Plan](doc:p1)`, "person")).toEqual([{ kind: "person", id, label: "Ada [ops]" }]);
  });

  test("search and notify go through the host as the signed-in person", async () => {
    const calls: Call[] = [];
    sdk.installHost(fakeHost(calls));
    await sdk.searchMentions("ada l");
    await sdk.searchMentions("", { kinds: ["doc", "person"], limit: 5, cursor: "c1" });
    await sdk.notifyMentions({ text: `@[Ada](person:${id})`, url: "/x/1", title: "Plan" });
    expect(calls).toEqual([
      ["core", "GET", "/mentions/search?q=ada+l", undefined],
      ["core", "GET", "/mentions/search?q=&kinds=doc%2Cperson&limit=5&cursor=c1", undefined],
      ["core", "POST", "/mentions/notify", { text: `@[Ada](person:${id})`, url: "/x/1", title: "Plan" }],
    ]);
  });

  test("components render the app's own, and say so when the app is too old", () => {
    const props: PeoplePickerProps = { value: [], onChange: () => undefined, label: "Owner" };
    sdk.installHost(fakeHost([]));
    expect(() => sdk.PeoplePicker(props)).toThrow("this app has no PeoplePicker; it needs SDK 1.1 or later");
    expect(() => sdk.MentionInput({ value: "", onChange: () => undefined })).toThrow("no MentionInput");
    expect(() => sdk.MentionText({ text: "" })).toThrow("no MentionText");
    sdk.installHost({ ...fakeHost([]), PeoplePicker: Picker, MentionInput: Input, MentionText: Text });
    const picker = sdk.PeoplePicker(props);
    expect(picker.type).toBe(Picker);
    expect(picker.props).toEqual(props);
    expect(sdk.MentionInput({ value: "a", onChange: () => undefined }).type).toBe(Input);
    expect(sdk.MentionText({ text: "a" }).props).toEqual({ text: "a" });
  });
});

describe("forms", () => {
  const Kit = () => null;

  test("components and hooks are the app's own, and say so when the app is too old", () => {
    sdk.installHost(fakeHost([]));
    expect(() => sdk.TextField({ name: "title", label: "Title" })).toThrow("this app has no shared forms; it needs SDK 1.2 or later");
    expect(() => sdk.useForm({ formKey: "x", initial: {}, onSubmit: () => undefined })).toThrow("needs SDK 1.2");
    const kit = Object.fromEntries(
      ["Form", "FormField", "FieldGroup", "FieldLabel", "FieldError", "TextField", "TextAreaField", "SelectField", "CheckboxField", "DateField", "SecretField", "PickerField", "FileField", "FormActions", "SubmitButton", "FormDialog"].map((name) => [name, Kit]),
    );
    const useForm = () => ({ id: "f1" });
    sdk.installHost({ ...fakeHost([]), forms: { ...kit, useForm, useCreateEntry: () => ({ allowed: false, label: "", start() {}, open: false, dialog: null }) } as never });
    const field = sdk.SecretField({ name: "token", label: "Token" });
    expect(field.type).toBe(Kit);
    expect(field.props).toEqual({ name: "token", label: "Token" });
    expect(sdk.useForm({ formKey: "x", initial: {}, onSubmit: () => undefined }).id).toBe("f1");
  });

  test("mapCreator hands the list what it needs and keeps the noun and permission", () => {
    const made: string[] = [];
    const Inner = (props: { onCreated: (created: { id: string }) => void }) => {
      props.onCreated({ id: "t-9" });
      return null;
    };
    const teams = { noun: "team", permission: "people:write", Form: Inner as never };
    const principals = sdk.mapCreator(teams, (team: { id: string }) => `team:${team.id}`);
    expect(principals.noun).toBe("team");
    expect(principals.permission).toBe("people:write");
    const element = principals.Form({ initialText: "Ops", onClose: () => undefined, onCreated: (key) => made.push(key) }) as unknown as { type: typeof Inner; props: Parameters<typeof Inner>[0] };
    element.type(element.props);
    expect(made).toEqual(["team:t-9"]);
  });

  test("formKey joins the parts the way the app does", () => {
    expect(sdk.formKey("orders", "edit", "o/1", null, "")).toBe("orders/edit/o∕1");
    expect(sdk.formKey("a", 2, undefined, "b/c")).toBe(appFormKey("a", 2, undefined, "b/c"));
  });
});

test("queryOf leaves out empty values", () => {
  expect(sdk.queryOf()).toBe("");
  expect(sdk.queryOf({ a: undefined, b: null })).toBe("");
  expect(sdk.queryOf({ q: "a b", n: 0, on: false })).toBe("?q=a+b&n=0&on=false");
});

describe("parity with the app's host", () => {
  const app = readFileSync(join(import.meta.dir, "../../../app/src/platform/sdk.ts"), "utf8");
  const exported = (text: string) =>
    new Set([...text.matchAll(/^export (?:const|function|interface|type) (\w+)/gm)].map((m) => m[1]));

  test("every runtime export of the SDK has the same name in the app", () => {
    const names = exported(app);
    const missing = Object.keys(sdk).filter((name) => !names.has(name));
    expect(missing).toEqual([]);
  });

  test("every type the SDK declares for the host has the same name in the app", () => {
    const types = readFileSync(join(import.meta.dir, "../src/types.ts"), "utf8");
    const appTypes = new Set([
      ...exported(app),
      ...exported(readFileSync(join(import.meta.dir, "../../../app/src/platform/types.ts"), "utf8")),
    ]);
    const own = ["PluginPageProps", "PluginSectionProps"];
    const missing = [...exported(types)].filter((name) => name && !appTypes.has(name) && !own.includes(name));
    expect(missing).toEqual([]);
  });

  test("the SDK version matches the version the app shares", () => {
    expect(app).toContain(`export const SDK_VERSION = "${sdk.SDK_VERSION}";`);
  });
});
