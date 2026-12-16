// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { type RawResponse, type Transport, webTransport } from "../api/transport";
import { Login, loginErrorText } from "./Login";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const reply = (status: number, body: unknown): RawResponse => ({ status, contentType: "application/json", body: encoder.encode(JSON.stringify(body)) });

/** Answers each login with the next reply in `replies` and keeps the bodies it was sent. */
function loginTransport(replies: RawResponse[]): { transport: Transport; sent: unknown[] } {
  const sent: unknown[] = [];
  const transport: Transport = {
    request: (_method, path, _headers, body) => {
      if (path !== "/api/auth/login") return Promise.reject(new Error(`unexpected ${path}`));
      sent.push(body ? JSON.parse(decoder.decode(body)) : null);
      return Promise.resolve(replies.shift() ?? reply(500, {}));
    },
    stream: () => () => undefined,
    url: (path) => `https://server.test${path}`,
  };
  return { transport, sent };
}

async function render(node: React.ReactNode): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(node));
  return host;
}

async function type(input: Element | null | undefined, value: string): Promise<void> {
  if (!(input instanceof HTMLInputElement)) throw new Error("no input");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit(page: HTMLElement): Promise<void> {
  await act(async () => {
    page.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  useTransport(webTransport);
  window.history.replaceState(null, "", "/");
});

describe("signing in with a temporary password", () => {
  it("asks for a new password and sends it with the same sign-in", async () => {
    const { transport, sent } = loginTransport([
      reply(403, { error: { code: "password_change_required", message: "this password is temporary; choose a new one" } }),
      reply(200, { session: "s1" }),
    ]);
    useTransport(transport);
    const signedIn: unknown[] = [];
    const page = await render(
      <Login providers={{ password: true, google: false }} googleUrl={null} native={false} onSignedIn={async (answer) => void signedIn.push(answer)} />,
    );
    await type(page.querySelector('input[type="email"]'), "ben@example.com");
    await type(page.querySelector('input[type="password"]'), "vane-Kq7-tulip");
    await submit(page);
    expect(page.textContent).toContain("Choose a new password");
    expect(signedIn).toEqual([]);
    const [next, confirm] = page.querySelectorAll('input[autocomplete="new-password"]');
    await type(next, "my own long password");
    await type(confirm, "my own long password");
    await submit(page);
    expect(sent).toEqual([
      { email: "ben@example.com", password: "vane-Kq7-tulip" },
      { email: "ben@example.com", password: "vane-Kq7-tulip", new_password: "my own long password" },
    ]);
    expect(signedIn).toEqual([{ session: "s1" }]);
  });
});

describe("coming back from a failed browser sign-in", () => {
  it("says why once and drops the code from the address", async () => {
    window.history.replaceState(null, "", "/?login_error=passkeys_unavailable");
    const page = await render(<Login providers={{ password: true, google: false }} googleUrl={null} native={false} onSignedIn={async () => undefined} />);
    expect(page.textContent).toContain(loginErrorText("passkeys_unavailable"));
    expect(window.location.search).toBe("");
  });

  it("words unknown codes plainly", () => {
    expect(loginErrorText("access_denied")).toBe("Sign-in was cancelled.");
    expect(loginErrorText("temporarily_unavailable")).toBe("Sign-in did not finish. Try again.");
  });
});
