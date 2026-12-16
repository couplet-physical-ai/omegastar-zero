// A comment's body drawn as text: paragraphs, lists, quotes and code, the usual marks, @mentions in ink at
// weight 600, page links by their current title (per viewer, never stored). Nothing from the body runs as HTML.

import { memo, useContext, type MouseEvent, type ReactNode } from "react";
import { paths } from "../../../data/client";
import { useDocsQuery } from "../../../data/hooks";
import { cache } from "../../../data/store";
import type { Page, PersonById } from "../../../data/types";
import { mentionIdOf, NO_LONGER, NOT_CONFIRMED, NOT_LINKED } from "../../../data/people";
import { urlAllowed } from "../../../schema/url";
import { docsHref, docsRef, isPlainClick } from "../../../shell/nav";
import { PageGlyph } from "../../../shell/ui";
import type { PMNode } from "./body";
import { CommentsCtx } from "./ctx";

const LINK_SCHEMES = ["http", "https", "mailto", "tel"];

function marked(text: string, marks: PMNode["marks"]): ReactNode {
  let out: ReactNode = text;
  for (const m of marks ?? []) {
    if (m.type === "bold") out = <strong>{out}</strong>;
    else if (m.type === "italic") out = <em>{out}</em>;
    else if (m.type === "underline") out = <u>{out}</u>;
    else if (m.type === "strike") out = <s>{out}</s>;
    else if (m.type === "code") out = <code>{out}</code>;
    else if (m.type === "link") out = linkTo(String(m.attrs?.href ?? ""), out);
  }
  return out;
}

function linkTo(href: string, children: ReactNode): ReactNode {
  if (!urlAllowed(href, LINK_SCHEMES)) return children;
  return <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>;
}

/** A mention by id: the name of the person the id resolves to, never the stored label (anyone writing the body can
 *  set any label). The label stands in only while the lookup runs, or, marked, when this reader can't resolve it. */
function MentionName({ id, label }: { id: string; label: string }) {
  const q = useDocsQuery<PersonById>(paths.personById(id), undefined, { maxAgeMs: 300_000 });
  const p = q.data && q.data.id.toLowerCase() === id ? q.data : null;
  if (p && !p.active) return <Unverified name={p.name || label} why={NO_LONGER} />;
  // Never an address (a mention stores none; a nameless person reads as the editor's chip does).
  if (p) return <span className="cm-mention" data-person={id}>@{p.name || label}</span>;
  if (q.error) return <Unverified name={label} why={NOT_CONFIRMED} />;
  return <span className="cm-mention" aria-busy>@{label}</span>;
}

/** A mention that names nobody this reader can verify: quiet ink, the reason on hover and read out after the name. */
function Unverified({ name, why }: { name: string; why: string }) {
  return (
    <span className="cm-mention-none" title={why}>
      {`@${name}`}
      <span className="sr-only">{`, ${why.toLowerCase()}`}</span>
    </span>
  );
}

function PageLink({ id }: { id: string }) {
  const ctx = useContext(CommentsCtx);
  const q = useDocsQuery<Page>(`${paths.page(id)}?format=none&visit=false`, undefined, { maxAgeMs: 60_000 });
  const title = q.data ? q.data.title || "Untitled" : q.error ? "A page you can't open" : "Page";
  const open = (e: MouseEvent) => {
    if (!ctx?.openPage || !isPlainClick(e)) return;
    e.preventDefault();
    ctx.openPage(id);
  };
  return (
    <a className="cm-pagelink" href={docsHref(docsRef.page(q.data?.space_key ?? "_", id))} data-own-click={ctx?.openPage ? "" : undefined} onClick={open}>
      <PageGlyph icon={q.data?.icon} size={13} />
      {title}
    </a>
  );
}

function Inline({ n }: { n: PMNode }): ReactNode {
  switch (n.type) {
    case "text":
      return marked(n.text ?? "", n.marks);
    case "mention":
      // A mention without a person id names nobody (API.md §8): plain quiet text, never drawn as a live mention.
      return mentionIdOf(n.attrs?.id) ? (
        <MentionName id={mentionIdOf(n.attrs?.id)} label={String(n.attrs?.label || "someone")} />
      ) : (
        <Unverified name={String(n.attrs?.label || "someone")} why={NOT_LINKED} />
      );
    case "hardBreak":
      return <br />;
    case "emoji":
      return String(n.attrs?.char ?? "");
    case "pageLink":
      return typeof n.attrs?.pageId === "string" ? <PageLink id={n.attrs.pageId} /> : null;
    default:
      return <Inlines n={n} />;
  }
}

function Inlines({ n }: { n: PMNode }) {
  return <>{(n.content ?? []).map((c, i) => <Inline key={i} n={c} />)}</>;
}

const Blocks = ({ n }: { n: PMNode }) => <>{(n.content ?? []).map((c, i) => <Block key={i} n={c} />)}</>;

function Block({ n }: { n: PMNode }): ReactNode {
  switch (n.type) {
    case "bulletList":
      return <ul><Blocks n={n} /></ul>;
    case "orderedList":
      return <ol><Blocks n={n} /></ol>;
    case "listItem":
      return <li><Blocks n={n} /></li>;
    case "blockquote":
      return <blockquote><Blocks n={n} /></blockquote>;
    case "codeBlock":
      return <pre><code>{(n.content ?? []).map((c) => c.text ?? "").join("")}</code></pre>;
    default:
      return <p><Inlines n={n} /></p>;
  }
}

/** The body as stored (ProseMirror JSON); its plain text when there is no JSON. */
export const CommentBody = memo(function CommentBody({ body, text, id }: { body: unknown; text: string; id?: string }) {
  const doc = body as PMNode | null;
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.content)) return <div className="cm-body" id={id}><p>{text}</p></div>;
  return <div className="cm-body" id={id}>{doc.content.map((n, i) => <Block key={i} n={n} />)}</div>;
});

/** A mention id's name as this reader last resolved it (the edit box writes it in place of the stored label). */
export const resolvedName = (id: string) => cache.peek<PersonById>(paths.personById(id))?.name || undefined;
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
