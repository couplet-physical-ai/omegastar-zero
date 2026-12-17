// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { render, type, unmount } from "../ui/form/testing";
import { formKit, PluginScopeContext } from "./sdk";

function Orders() {
  const form = formKit.useForm({ formKey: "orders/new", initial: { title: "", apiToken: "" }, onSubmit: () => undefined });
  const { Form, TextField, SecretField } = formKit;
  return (
    <Form form={form}>
      <TextField name="title" label="Title" />
      <SecretField name="apiToken" label="Token" />
    </Form>
  );
}

beforeEach(() => sessionStorage.clear());
afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
});

describe("plugin forms", () => {
  it("keep each plugin's drafts under its own id, and never its secrets", async () => {
    const host = await render(
      <PluginScopeContext.Provider value={{ id: "acme.board", settings: {} }}>
        <Orders />
      </PluginScopeContext.Provider>,
    );
    await type(host.querySelector('[name="title"]'), "Bolts");
    await type(host.querySelector('[name="apiToken"]'), "tok-9");
    expect(Object.keys(sessionStorage)).toEqual(["omz.draft.plugin/acme.board/orders/new"]);
    expect(sessionStorage.getItem("omz.draft.plugin/acme.board/orders/new")).not.toContain("tok-9");
  });
});
