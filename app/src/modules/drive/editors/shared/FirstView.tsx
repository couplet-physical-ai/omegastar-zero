// What an office file shows at once while its editor opens.
// The editor's code, the file's content and the room all load at the same time.
// Meanwhile it shows Drive's picture of the file if it has one, else its name over a plain page.
// One quiet line says it is opening. The editor takes its place when it is ready.
// When it cannot open (the room is refused or shut), the line says why instead.
import { type ReactNode, useEffect } from "react";

import { Skeleton, Spinner } from "../../../../ui";
import { FileIcon } from "../../parts";
import { ImagePreview } from "../../Preview";
import type { DriveItem } from "../../types";
import { markOpen } from "./timing";

function Blank({ item }: { item: DriveItem }) {
  return (
    <div className="dfr-first__blank">
      <div className="dfr-first__head">
        <FileIcon item={item} size={28} />
        <p className="dfr-first__name">{item.name}</p>
      </div>
      <Skeleton height={14} width="70%" />
      <Skeleton height={14} width="90%" />
      <Skeleton height={14} width="60%" />
      <Skeleton height={240} />
    </div>
  );
}

/** Why the file is not opening yet: `busy` while it still tries. */
export interface Stalled {
  /** Refused at this address, refused for a reason the page cannot see, or shut. */
  why: "address" | "refused" | "shut";
  words: ReactNode;
  busy: boolean;
}

export function FirstView({ item, label, stalled = null }: { item: DriveItem; label: string; stalled?: Stalled | null }) {
  useEffect(() => markOpen("first-view", item.id), [item.id]);
  return (
    <div className="dfr-first" aria-busy={stalled ? stalled.busy : true} data-first-view="true">
      {stalled ? (
        <p className="dfr-first__status dfr-first__status--stalled" role="status" data-stalled={stalled.why}>
          {stalled.busy ? <Spinner size={14} label={label} /> : null}
          <span>{stalled.words}</span>
        </p>
      ) : (
        <p className="dfr-first__status">
          <Spinner size={14} label={label} />
          <span>Opening…</span>
        </p>
      )}
      <div className="dfr-first__page">{item.has_preview ? <ImagePreview item={item} fallback={<Blank item={item} />} /> : <Blank item={item} />}</div>
    </div>
  );
}
