import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { Root } from "./App";
import { installTransport } from "./host";
import { followDynamicType } from "./mobile/dynamicType";
import { applyTheme, storedTheme } from "./shell/theme";
import "./ui";
import "./styles.css";

installTransport();
applyTheme(storedTheme());
followDynamicType();

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <Root />
    </StrictMode>,
  );
}
