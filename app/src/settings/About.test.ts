import { describe, expect, it } from "vitest";

import { appLine } from "./About";

describe("the App line in Settings, About", () => {
  it("names the iPhone app and its version, like the desktop app", () => {
    expect(appLine(false, true, "0.3.0")).toBe("iPhone app 0.3.0");
    expect(appLine(true, false, "0.3.0")).toBe("Desktop app 0.3.0");
    expect(appLine(false, true, null)).toBe("iPhone app");
    expect(appLine(false, false, "0.3.0")).toBe("Web app, served by the server");
  });
});
