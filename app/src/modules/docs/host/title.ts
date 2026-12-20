// The browser tab's title while Docs is open. Leaving Docs puts back the title the tab had before.

import { useCallback, useEffect } from "react";

/** The title Docs shows for `t`: "<t> · Docs", or "Docs" alone. */
export function docsTitle(t: string): string {
  return t && t !== "Docs" ? `${t} · Docs` : "Docs";
}

/** Without the restore, the tab kept the last page's name after leaving Docs. */
export function useDocsTitle(): (t: string) => void {
  useEffect(() => {
    const before = document.title;
    return () => {
      document.title = before;
    };
  }, []);
  return useCallback((t: string) => {
    document.title = docsTitle(t);
  }, []);
}
