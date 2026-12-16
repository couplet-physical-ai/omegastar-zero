// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { asProviders, passkeyStartPath } from "../api/auth";
import { Login, signInMethods } from "./Login";

const noop = async () => undefined;

function markup(providers: { password: boolean; google: boolean; passkey?: boolean }, native = false, googleUrl: string | null = "/api/auth/google/start") {
  return renderToStaticMarkup(<Login providers={providers} onSignedIn={noop} googleUrl={googleUrl} native={native} />);
}

describe("sign-in methods", () => {
  it("offers a passkey only when the server says so", () => {
    expect(signInMethods({ password: true, google: false }, false, null)).toMatchObject({ passkey: false, google: false, password: true });
    expect(signInMethods({ password: true, google: false, passkey: true }, false, null)).toMatchObject({ passkey: true });
  });

  it("shows Google on the web only with a start URL, and always in the apps", () => {
    expect(signInMethods({ password: true, google: true }, false, null).google).toBe(false);
    expect(signInMethods({ password: true, google: true }, false, "/api/auth/google/start").google).toBe(true);
    expect(signInMethods({ password: true, google: true }, true, null).google).toBe(true);
  });

  it("notices when nothing is turned on", () => {
    expect(signInMethods({ password: false, google: false }, false, null).none).toBe(true);
  });
});

describe("the sign-in page", () => {
  it("puts the passkey first as the one primary action, with the password as the fallback", () => {
    const html = markup({ password: true, google: true, passkey: true });
    const passkey = html.indexOf("Sign in with a passkey");
    const google = html.indexOf("Continue with Google");
    const divider = html.indexOf("or with a password");
    expect(passkey).toBeGreaterThan(-1);
    expect(google).toBeGreaterThan(passkey);
    expect(divider).toBeGreaterThan(google);
    expect(html.match(/ui-btn--primary/g)).toHaveLength(1);
    expect(html.slice(html.lastIndexOf("<button", passkey), passkey)).toContain("ui-btn--primary");
  });

  it("keeps the password button primary when there is no passkey", () => {
    const html = markup({ password: true, google: false });
    expect(html).not.toContain("passkey");
    expect(html).not.toContain("or with a password");
    expect(html).toMatch(/ui-btn--primary[^>]*type="submit"|type="submit"[^>]*ui-btn--primary/);
  });

  it("puts the whole page inside one main landmark", () => {
    const html = markup({ password: true, google: true, passkey: true });
    expect(html.startsWith('<main class="login moment">')).toBe(true);
    expect(html.endsWith("</main>")).toBe(true);
    expect(html.match(/<main/g)).toHaveLength(1);
  });

  it("shows Google in the desktop app even without a web start URL", () => {
    expect(markup({ password: true, google: true }, true, null)).toContain("Continue with Google");
  });
});

describe("providers and the passkey start path", () => {
  it("fills in what an older server leaves out", () => {
    expect(asProviders(undefined)).toEqual({ password: true, google: false, passkey: false });
    expect(asProviders({ password: false, google: true, passkey: true })).toEqual({ password: false, google: true, passkey: true });
  });

  it("returns only to a path inside the app", () => {
    expect(passkeyStartPath("/docs/x?y=1")).toBe("/api/auth/passkey/start?return=%2Fdocs%2Fx%3Fy%3D1");
    expect(passkeyStartPath("//evil.example")).toBe("/api/auth/passkey/start?return=%2F");
    expect(passkeyStartPath("https://evil.example")).toBe("/api/auth/passkey/start?return=%2F");
  });
});
