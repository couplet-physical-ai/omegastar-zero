// The inline feature's commands (impl/features/commands.ts). Without an argument each opens its picker or types
// its trigger; with one it inserts directly. All refuse inside code and are side-effect free under `can()`.
import { Extension, type CommandProps } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import type { FeatureCtx } from "../types";
import type { StatusTone } from "../../../../schema/types";
import { openPop } from "./state";
import { isIso, todayIso } from "./dates";
import { prime } from "../../../views/cache";

/** A person uuid in any case (the schema's pattern; stored lower-case); not schema/check here: that
 * import split the entry build's shared check chunk in two (+0.26 KB). */
const PERSON_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** A mention is a person id and a label (API.md §8): an address is never stored; without an id, the label alone
 * (an unresolved mention, notifying nobody). */
export function mentionAttrs(id: unknown, label: unknown): Record<string, unknown> {
  return { id: typeof id === "string" && PERSON_ID.test(id) ? id.toLowerCase() : null, email: null, label };
}

export interface MentionInput {
  id?: string | null;
  email?: string | null;
  label?: string | null;
}
export interface EntityInput {
  kind: string;
  id: string;
  label?: string | null;
}
export interface StatusInput {
  text?: string;
  tone?: StatusTone;
}
export interface EmojiInput {
  char: string;
  name?: string | null;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    osInline: {
      /** Inserts a mention, or types `@` (plus the selected text) to open the people menu. */
      osInsertMention: (person?: MentionInput) => ReturnType;
      /** Inserts a page link, or types `[[` (plus the selected text) to open the page menu. */
      osInsertPageLink: (pageId?: string, targetBlockId?: string | null) => ReturnType;
      /** Inserts a record link, or opens the record picker (false when the host has no `searchEntities`). */
      osInsertEntityLink: (entity?: EntityInput) => ReturnType;
      /** Inserts a date (default today); without one the date picker opens on it. */
      osInsertDate: (date?: string) => ReturnType;
      /** Inserts a status lozenge; without text the status editor opens on it. */
      osInsertStatus: (status?: StatusInput) => ReturnType;
      /** Inserts an emoji, or opens the emoji picker. */
      osInsertEmoji: (emoji?: EmojiInput) => ReturnType;
      /** Inserts inline math (the argument, else the selected text); empty math opens the LaTeX editor. */
      osInsertInlineMath: (latex?: string) => ReturnType;
    };
  }
}

type Props = CommandProps;

const inCode = (tr: Transaction) => {
  const { $from } = tr.selection;
  return !!$from.parent.type.spec.code || $from.marks().some((m) => !!m.type.spec.code);
};

const PREFIX_OK = /[\s(\u00a0]$/;

/** Inserts `node` over the selection (plus a space after it when asked); returns the node's position. */
export function insertNode(tr: Transaction, name: string, attrs: Record<string, unknown>, space = false): number {
  const node = tr.doc.type.schema.nodes[name]!.create(attrs);
  tr.replaceSelectionWith(node, false);
  const { $from } = tr.selection;
  const pos = $from.nodeBefore === node ? $from.pos - node.nodeSize : tr.mapping.map(tr.selection.from, -1);
  const next = $from.nodeAfter;
  if (space && !(next?.isText && /^\s/.test(next.text ?? ""))) tr.insertText(" ", $from.pos);
  return pos;
}

/** Types a trigger (`@`, `[[`) at the caret, with the selected words as its query, so the suggestion menu opens. */
function typeTrigger({ tr, dispatch }: Props, trigger: string): boolean {
  if (inCode(tr)) return false;
  const { from, to, $from } = tr.selection;
  const picked = tr.doc.textBetween(from, to, " ").trim().slice(0, 60);
  const before = $from.nodeBefore;
  const lead = before?.isText && !PREFIX_OK.test(before.text ?? "") ? " " : "";
  if (dispatch) tr.insertText(`${lead}${trigger}${picked}`, from, to).scrollIntoView();
  return true;
}

function insertAtom(p: Props, name: string, attrs: Record<string, unknown>, space: boolean): boolean {
  if (inCode(p.tr)) return false;
  if (p.dispatch) insertNode(p.tr, name, attrs, space);
  return true;
}

function insertDate(p: Props, date?: string): boolean {
  if (inCode(p.tr)) return false;
  if (!p.dispatch) return true;
  const pos = insertNode(p.tr, "date", { date: isIso(date) ? date : todayIso() });
  if (!date) openPop(p.tr, { kind: "date", passive: true, isNew: true }, pos);
  return true;
}

function insertEditable(p: Props, name: "status" | "math", attrs: Record<string, unknown>, open: boolean): boolean {
  if (inCode(p.tr)) return false;
  if (!p.dispatch) return true;
  const pos = insertNode(p.tr, name, attrs);
  if (open) openPop(p.tr, { kind: name, isNew: true }, pos);
  return true;
}

function openPicker(p: Props, kind: "emoji" | "entity"): boolean {
  if (inCode(p.tr)) return false;
  if (p.dispatch) openPop(p.tr, { kind });
  return true;
}

function insertMath(p: Props, latex?: string): boolean {
  const { from, to } = p.tr.selection;
  const tex = (latex ?? p.tr.doc.textBetween(from, to, " ")).slice(0, 4000);
  return insertEditable(p, "math", { latex: tex }, !tex.trim());
}

function insertEntity(p: Props, ctx: FeatureCtx, e?: EntityInput): boolean {
  if (!e) return ctx.services.searchEntities ? openPicker(p, "entity") : false;
  if (p.dispatch && e.label) prime(`entity:${e.kind}:${e.id}`, async () => ({ title: e.label! }));
  return insertAtom(p, "entityLink", { kind: e.kind, id: e.id, label: e.label ?? null }, true);
}

export function inlineCommands(ctx: FeatureCtx) {
  return Extension.create({
    name: "osInlineCommands",
    addCommands() {
      return {
        osInsertMention: (person?: MentionInput) => (p: Props) =>
          person ? insertAtom(p, "mention", mentionAttrs(person.id, person.label), true) : typeTrigger(p, "@"),
        osInsertPageLink: (pageId?: string, targetBlockId?: string | null) => (p: Props) =>
          pageId ? insertAtom(p, "pageLink", { pageId, targetBlockId: targetBlockId ?? null }, true) : typeTrigger(p, "[["),
        osInsertEntityLink: (entity?: EntityInput) => (p: Props) => insertEntity(p, ctx, entity),
        osInsertDate: (date?: string) => (p: Props) => insertDate(p, date),
        osInsertStatus: (s?: StatusInput) => (p: Props) => insertEditable(p, "status", { text: s?.text ?? "", tone: s?.tone ?? "neutral" }, !s?.text),
        osInsertEmoji: (e?: EmojiInput) => (p: Props) => (e ? insertAtom(p, "emoji", { char: e.char, name: e.name ?? null }, false) : openPicker(p, "emoji")),
        osInsertInlineMath: (latex?: string) => (p: Props) => insertMath(p, latex),
      };
    },
  });
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
