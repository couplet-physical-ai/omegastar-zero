// A page in the trash, shown the way a page that went is (GonePage): its title, the reason, and what to do next.
// People who can edit it get Restore, which brings the page back in place. Everyone gets the way to its space.

import { useState, type MouseEvent } from "react";
import { Trash2 } from "lucide-react";
import type { PageProps } from "../../host/omega";
import { asConnectError } from "../../host/connect";
import { showLinkToast } from "../../host/shell";
import { restorePage } from "../../data/actions";
import { atLeast, type Page } from "../../data/types";
import { docsHref, docsRef, isPlainClick } from "../../shell/nav";
import { liveLayer } from "./liveLayer";

const TRASHED = "This page was moved to the trash.";
const ASK = "Someone with edit access can restore it from the trash.";

export function TrashedPage({ page, open }: { page: Page; open: PageProps["open"] }) {
  const [restoring, setRestoring] = useState(false);
  const canRestore = atLeast(page.my_level, "edit");
  const title = page.title || "Untitled";
  const back = docsRef.space(page.space_key);
  const go = (e: MouseEvent<HTMLAnchorElement>) => void (isPlainClick(e) && (e.preventDefault(), open(back)));
  // The restore marks the page's read stale: the view reads it again and the page comes back here. The room closed
  // when the page went to the trash, so its live doc goes first and the page opens a new one.
  const restore = () => {
    setRestoring(true);
    liveLayer()?.dropLiveDoc(page.id);
    restorePage(page.space_key, page.id)
      .catch((e: unknown) => showLinkToast(`Couldn't restore “${title}”`, asConnectError(e).hint || "Try again."))
      .finally(() => setRestoring(false));
  };
  return (
    <div className="page dx-view dx-page">
      <div className="dx-page-main">
        <header className="dx-head">
          <h1 className="dx-title">{title}</h1>
        </header>
        <p className="dx-notice dx-gone" role="status">
          <Trash2 size={14} aria-hidden />
          <span>{canRestore ? TRASHED : `${TRASHED} ${ASK}`}</span>
        </p>
        <div className="dx-gone-actions">
          {canRestore && (
            <button type="button" className="btn" disabled={restoring} onClick={restore}>
              Restore
            </button>
          )}
          <a className="btn ghost" href={docsHref(back)} data-own-click onClick={go}>
            {`Go to ${page.space.name}`}
          </a>
        </div>
      </div>
    </div>
  );
}
