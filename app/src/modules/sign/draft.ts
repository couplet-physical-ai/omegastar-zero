// The editor's working copy of recipients and fields, and the pure steps that change it.
import { FIELD_SIZE, fillsFields, hasOptions } from "./format";
import type { Field, FieldInput, FieldType, RecipientInput, Role, SigningOrder } from "./types";

export interface DraftRecipient {
  /** Stable key in the editor: the server id, or `new-<n>` until saved. */
  key: string;
  id: string | null;
  name: string;
  email: string;
  role: Role;
}

export interface DraftField {
  key: string;
  id: string | null;
  recipient: string;
  type: FieldType;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  required: boolean;
  label: string;
  placeholder: string;
  options: string[];
}

export interface Draft {
  recipients: DraftRecipient[];
  fields: DraftField[];
  order: SigningOrder;
}

let counter = 0;
export const newKey = (prefix = "new"): string => `${prefix}-${++counter}`;

export interface SourceRecipient {
  id: string;
  name: string;
  email: string;
  role: Role;
  order: number | null;
}

/** The working copy of what the server has; sequential recipients sort by their order. */
export function toDraft(recipients: readonly SourceRecipient[], fields: readonly Field[], order: SigningOrder): Draft {
  const sorted = order === "sequential" ? recipients.toSorted((a, b) => (a.order ?? 0) - (b.order ?? 0)) : [...recipients];
  return {
    order,
    recipients: sorted.map((person) => ({ key: person.id, id: person.id, name: person.name, email: person.email, role: person.role })),
    fields: fields.map((field) => ({
      key: field.id,
      id: field.id,
      recipient: field.recipient_id,
      type: field.type,
      page: field.page,
      x: field.x,
      y: field.y,
      width: field.width,
      height: field.height,
      required: field.required,
      label: field.label ?? "",
      placeholder: field.placeholder ?? "",
      options: field.options,
    })),
  };
}

const round = (value: number): number => Math.round(value * 100) / 100;
export const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** Keeps a field inside its page, at least 1% in each dimension. */
export function fit(field: DraftField): DraftField {
  const width = clamp(round(field.width), 1, 100);
  const height = clamp(round(field.height), 1, 100);
  return { ...field, width, height, x: clamp(round(field.x), 0, 100 - width), y: clamp(round(field.y), 0, 100 - height) };
}

/** A new field of `type` for `recipient`, centred on the point (percent of the page). */
export function placeField(type: FieldType, recipient: string, page: number, cx: number, cy: number): DraftField {
  const size = FIELD_SIZE[type];
  return fit({
    key: newKey("field"),
    id: null,
    recipient,
    type,
    page,
    x: cx - size.width / 2,
    y: cy - size.height / 2,
    width: size.width,
    height: size.height,
    required: type !== "checkbox",
    label: "",
    placeholder: "",
    options: hasOptions(type) ? (type === "checkbox" ? ["Yes"] : ["Option 1", "Option 2"]) : [],
  });
}

export const moveBy = (field: DraftField, dx: number, dy: number): DraftField => fit({ ...field, x: field.x + dx, y: field.y + dy });
export const resizeBy = (field: DraftField, dw: number, dh: number): DraftField =>
  fit({ ...field, width: clamp(field.width + dw, 1, 100 - field.x), height: clamp(field.height + dh, 1, 100 - field.y) });

/** Moves a recipient one place up (-1) or down (+1). */
export function reorder<T>(list: readonly T[], index: number, step: -1 | 1): T[] {
  const target = index + step;
  if (target < 0 || target >= list.length) return [...list];
  const next = [...list];
  const [item] = next.splice(index, 1);
  if (item !== undefined) next.splice(target, 0, item);
  return next;
}

export const recipientInputs = (draft: Draft): RecipientInput[] =>
  draft.recipients.map((person, index) => ({
    ...(person.id ? { id: person.id } : {}),
    name: person.name.trim(),
    email: person.email.trim(),
    role: person.role,
    ...(draft.order === "sequential" ? { order: index + 1 } : {}),
  }));

/** The fields to save; `ids` maps editor keys to the server's recipient ids after recipients were saved. */
export function fieldInputs(draft: Draft, ids: ReadonlyMap<string, string>): FieldInput[] {
  return draft.fields.map((field) => {
    const owner = draft.recipients.find((person) => person.key === field.recipient);
    const id = ids.get(field.recipient);
    const input: FieldInput = {
      ...(field.id ? { id: field.id } : {}),
      ...(id ? { recipient_id: id } : { recipient_email: owner?.email.trim() ?? "" }),
      type: field.type,
      page: field.page,
      x: field.x,
      y: field.y,
      width: field.width,
      height: field.height,
      required: field.required,
    };
    if (field.label.trim()) input.label = field.label.trim();
    if (field.placeholder.trim()) input.placeholder = field.placeholder.trim();
    if (hasOptions(field.type)) input.options = field.options.map((option) => option.trim()).filter(Boolean);
    return input;
  });
}

/** Matches saved recipients to editor keys: same server id, else the same position. */
export function savedIds(draft: Draft, saved: readonly SourceRecipient[], order: SigningOrder): Map<string, string> {
  const ids = new Map<string, string>();
  const sorted = order === "sequential" ? saved.toSorted((a, b) => (a.order ?? 0) - (b.order ?? 0)) : saved;
  draft.recipients.forEach((person, index) => {
    const same = (person.id && sorted.find((entry) => entry.id === person.id)) || sorted.find((entry) => entry.email === person.email.trim()) || sorted[index];
    if (same) ids.set(person.key, same.id);
  });
  return ids;
}

export interface Problem {
  /** `recipient:<key>:name|email`, or `fields`. */
  at: string;
  message: string;
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** What stops a save, for the panel to show beside the inputs. */
export function problems(draft: Draft): Problem[] {
  const found: Problem[] = [];
  for (const person of draft.recipients) {
    if (!person.name.trim()) found.push({ at: `recipient:${person.key}:name`, message: "Add a name." });
    if (!EMAIL.test(person.email.trim())) found.push({ at: `recipient:${person.key}:email`, message: "Add an email address." });
  }
  const owners = new Set(draft.recipients.filter((person) => fillsFields(person.role)).map((person) => person.key));
  if (draft.fields.some((field) => !owners.has(field.recipient))) {
    found.push({ at: "fields", message: "Some fields belong to someone who no longer signs or approves. Reassign or delete them." });
  }
  return found;
}
