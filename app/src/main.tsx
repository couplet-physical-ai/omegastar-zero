import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { Root } from "./App";
import { inTauri } from "./api/tauri";
import { installTransport } from "./host";
import { followDynamicType } from "./mobile/dynamicType";
import { registerServiceWorker } from "./mobile/serviceWorker";
import { followVisualViewport } from "./mobile/viewport";
import { watchServerVersion } from "./shell/serverVersion";
import { applyTheme, storedTheme } from "./shell/theme";
import "./ui";
import "./styles.css";

installTransport();
// A web tab follows its server from the first screen; the desktop app starts once it is signed in (shell/UpdateNotices).
if (!inTauri()) watchServerVersion();
applyTheme(storedTheme());
followDynamicType();
followVisualViewport();
window.addEventListener("load", () => {
  void registerServiceWorker({
    tauri: inTauri(),
    dev: import.meta.env.DEV,
    secure: window.isSecureContext,
    container: "serviceWorker" in navigator ? navigator.serviceWorker : undefined,
  });
});

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <Root />
    </StrictMode>,
  );
}
