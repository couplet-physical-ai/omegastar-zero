// What every thread in one panel shares (stable per panel, so memoized threads re-render only when they change).

import { createContext, useContext } from "react";
import type { Level, PersonRef } from "../../../data/types";

export interface CommentsCtxValue {
  pageId: string;
  me: PersonRef | null;
  level: Level;
  canComment: boolean;
  isAdmin: boolean;
  /** A thread was clicked or picked (null: none): tell the editor. */
  activate(threadId: string | null): void;
  /** Each thread's element, for scrolling it into view when the editor picks it. */
  register(threadId: string, el: HTMLElement | null): void;
  openPage?(pageId: string): void;
}

export const CommentsCtx = createContext<CommentsCtxValue | null>(null);

export function useCommentsCtx(): CommentsCtxValue {
  const v = useContext(CommentsCtx);
  if (!v) throw new Error("comment threads render inside CommentsPanel");
  return v;
}

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
