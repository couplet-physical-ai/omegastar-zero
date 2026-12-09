import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { Root } from "./App";
import { installTransport } from "./host";
import { applyTheme, storedTheme } from "./shell/theme";
import "./ui";
import "./styles.css";

installTransport();
applyTheme(storedTheme());

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <Root />
    </StrictMode>,
  );
}
