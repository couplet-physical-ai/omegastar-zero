// Feature "rich" (M2): panels, expand, columns, toc, child pages, include, math blocks, mermaid diagrams, code
// blocks (language picker, lazy highlighting, line numbers) and decisions. Owner: the rich worker.
import type { Feature } from "../types";
import { RichCommands } from "./commands";
import { CodeHighlight } from "./codeHighlight";
import { richKeys } from "./keys";
import { RichOverlay } from "./Overlay";
import "./rich.css";

export const feature: Feature = {
  name: "rich",
  extensions: (ctx) => [RichCommands, richKeys(ctx.readOnly), CodeHighlight],
  Overlay: RichOverlay,
};
