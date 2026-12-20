// The contract between the editor frame (editors/shared, which loads the file, joins its live room and saves)
// and each in-app office editor (editors/<type>). Frozen for v0.3.0: change it only together with every editor.
// Additions are optional, so every editor keeps working without them.
import type { Awareness } from "y-protocols/awareness";
import type * as Y from "yjs";

import type { IconName } from "../../../../ui/Icon";
import type { DriveItem } from "../../types";

/** One button or menu in the OMZ toolbar the frame draws above an editor. The editor drives its library from `run`. */
export interface ToolbarAction {
  id: string;
  /** Plain words, shown as the tooltip and to screen readers; also the text when there is no icon. */
  label: string;
  icon?: IconName;
  /** Pressed state (bold on, a tool selected). */
  active?: boolean;
  disabled?: boolean;
  /** Actions with the same group sit together, separated from the next group. */
  group?: string;
  /** On a phone, actions marked `secondary` move into the toolbar's More menu. */
  secondary?: boolean;
  /** A menu of choices instead of one action (font size, zoom, sheet). */
  menu?: readonly ToolbarAction[];
  run?: () => void;
  /**
   * Optional (added in v0.3.0, compatible with every editor). `"comments"`: the file keeps its own comments (a .docx
   * does), and this action shows or hides them. The frame then draws it as its Comments button (label, count
   * and pressed state from here) instead of in the editor's tools; the file comments stay in the File menu.
   */
  role?: "comments";
}

/** What an editor hands the frame once it is ready. */
export interface OfficeEditorApi {
  /** The file as it is now, in the file's own format (.docx, .xlsx, .pptx, .pdf with annotations), for Save. */
  exportFile(): Promise<Blob>;
}

/** Props the frame gives every editor component (the default export of editors/<type>/index.tsx). */
export interface OfficeEditorProps {
  /** The file as it was opened. */
  item: DriveItem;
  /** The file's bytes at that version. */
  bytes: Uint8Array;
  /**
   * The shared state of the file's live room, synced with the relay when the editor mounts.
   * An editor registered with `opensEarly` (editors.ts) mounts sooner, once its code and `bytes` are in.
   * It starts its parse at once and joins the room when `synced` turns true.
   */
  doc: Y.Doc;
  /**
   * Optional (added in v0.3.0). False while the room is still syncing, for an editor that opens early.
   * `seeder` is known only once it is true. Undefined means synced.
   */
  synced?: boolean;
  /** Who else is in the room; the frame has set the local person's `user` field: `{ id, name, color }`. */
  awareness: Awareness;
  /**
   * True for exactly one client when the room is empty: that client fills `doc` from `bytes` once, then calls
   * `seeded()`. Every client gets `bytes`. The others may load it as the base under the room's state, for parts the room
   * does not carry, such as a theme, masters or layouts. The room's state wins for everything it holds.
   */
  seeder: boolean;
  seeded(): void;
  /**
   * Optional (added in v0.3.0). The editor calls it once it shows the file and takes input (a viewer: shows it).
   * The frame marks the open's drive:usable then.
   * For an editor that never calls it, its first toolbar after the room synced counts.
   */
  usable?(): void;
  /** The person may only view (Drive's Can view, or the file is locked). */
  readOnly: boolean;
  /** Phone width (390 px class): fit the page or sheet to the width, no horizontal page scroll. */
  compact: boolean;
  setApi(api: OfficeEditorApi | null): void;
  /** The editor's own actions for the OMZ toolbar; call again whenever their state changes. */
  setToolbar(actions: readonly ToolbarAction[]): void;
  /** Something changed that Save would store. */
  onChange(): void;
}
