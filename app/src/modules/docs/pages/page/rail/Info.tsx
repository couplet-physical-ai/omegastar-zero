// The Info tab: labels, attachments, the pages that link here, who can see it (one sentence and the way to change
// it), and who made it. Raw ids wait behind "More details".

import { memo, type MouseEvent, type ReactNode } from "react";
import { CopyButton, MoreDetails } from "../../../host/human";
import type { PageRef } from "../../../host/omega";
import { routeMissing, useDocsQuery, useSpaces } from "../../../data/hooks";
import { paths } from "../../../data/client";
import type { Attachment, ListOut, Page, PageAccess, PageSummary } from "../../../data/types";
import { docsHref, docsRef, isPlainClick } from "../../../shell/nav";
import { Ago, PageGlyph, personLabel, Skeleton, writerLabel } from "../../../shell/ui";
import { accessSentence } from "./access";
import { Attachments } from "./Attachments";
import { Labels } from "./Labels";
import { RailError } from "./words";

export interface InfoProps {
  page: Page;
  onShare?(): void;
  open?(ref: PageRef): void;
}

// A page you can see never 404s its own lists, so a 404 there means this server has no such route yet: no section.
export function Info({ page, onShare, open }: InfoProps) {
  const files = useDocsQuery<ListOut<Attachment>>(paths.attachments(page.id));
  const links = useDocsQuery<ListOut<PageSummary>>(paths.backlinks(page.id));
  return (
    <div className="dx-info">
      <Section title="Labels"><Labels page={page} /></Section>
      {!routeMissing(files) && <Section title="Attachments"><Attachments page={page} /></Section>}
      {!routeMissing(links) && <Section title="Linked from"><Backlinks page={page} open={open} /></Section>}
      <Section title="Access"><Access page={page} onShare={onShare} /></Section>
      <Section title="Details"><Details page={page} /></Section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="dx-info-sec" aria-label={title}>
      <h3 className="dx-info-h">{title}</h3>
      {children}
    </section>
  );
}

function Backlinks({ page, open }: { page: Page; open?(ref: PageRef): void }) {
  const q = useDocsQuery<ListOut<PageSummary>>(paths.backlinks(page.id));
  if (q.loading) return <Skeleton rows={2} />;
  if (!q.data) return q.error ? <RailError what="the links" retry={() => void q.refresh()} /> : null;
  if (!q.data.items.length) return <p className="dx-rail-empty">No pages link here yet.</p>;
  return (
    <ul className="dx-links">
      {q.data.items.map((p) => <LinkRow key={p.id} p={p} here={page.space_key} open={open} />)}
    </ul>
  );
}

const LinkRow = memo(function LinkRow({ p, here, open }: { p: PageSummary; here: string; open?(ref: PageRef): void }) {
  const ref = docsRef.page(p.space_key, p.id);
  const click = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!open || !isPlainClick(e)) return;
    e.preventDefault();
    open(ref);
  };
  return (
    <li>
      <a className="dx-link-row" href={docsHref(ref)} data-own-click={open ? "" : undefined} onClick={click}>
        <PageGlyph icon={p.icon} size={14} />
        <span className="dx-link-title">{p.title || "Untitled"}</span>
        {p.space_key !== here && <SpaceName page={p} />}
      </a>
    </li>
  );
});

/** The other space's name (the server's summaries carry only its key); nothing rather than a raw key. */
function SpaceName({ page }: { page: PageSummary }) {
  const name = useSpaces().data?.items.find((s) => s.key === page.space_key)?.name ?? page.space_name;
  return name ? <span className="dx-link-space">{name}</span> : null;
}

function Access({ page, onShare }: { page: Page; onShare?(): void }) {
  const q = useDocsQuery<PageAccess>(paths.pageAccess(page.id));
  return (
    <div className="dx-access">
      {q.loading && <Skeleton rows={1} />}
      {!q.data && q.error && <RailError what="who can see this" retry={() => void q.refresh()} />}
      {q.data && <p className="dx-access-line">{accessSentence(q.data)}</p>}
      {onShare && (
        <button type="button" className="dx-linkish" onClick={onShare}>
          {q.data?.can_manage ? "Manage access" : "See who has access"}
        </button>
      )}
    </div>
  );
}

function Details({ page }: { page: Page }) {
  const maker = writerLabel(page.created_by, page.created_by_agent);
  const editor = page.updated_by || page.updated_by_agent ? ` by ${writerLabel(page.updated_by, page.updated_by_agent)}` : "";
  return (
    <>
      <dl className="dx-details">
        <div><dt>Created</dt><dd>{maker}, <Ago ts={page.created_at} /></dd></div>
        {page.owner && <div><dt>Owner</dt><dd>{personLabel(page.owner)}</dd></div>}
        <div><dt>Last edited</dt><dd><Ago ts={page.edited_at} />{editor}</dd></div>
        {page.view_count > 0 && <div><dt>Views</dt><dd>{viewWords(page)}</dd></div>}
      </dl>
      <MoreDetails className="dx-more-details">
        <div className="dx-id-row">
          <span>Page ID</span>
          <code className="mono">{page.id}</code>
          <CopyButton value={page.id} icon label="Copy page ID" />
        </div>
        <div className="dx-id-row">
          <span>Space key</span>
          <code className="mono">{page.space_key}</code>
        </div>
      </MoreDetails>
    </>
  );
}

const viewWords = (p: Page) => `${p.view_count.toLocaleString("en-US")} by ${p.viewer_count === 1 ? "1 person" : `${p.viewer_count.toLocaleString("en-US")} people`}`;
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
