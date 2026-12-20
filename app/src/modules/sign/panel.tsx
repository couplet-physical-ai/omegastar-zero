// The editor's side panel: recipients, the field palette and the selected field's properties.
import { useId, useState } from "react";

import { Button, Checkbox, Icon, IconButton, Input, Select, Textarea, cx } from "../../ui";
import { type DraftField, type DraftRecipient, type Problem, reorder } from "./draft";
import { PALETTE_DRAG } from "./fields";
import { FIELD_LABEL, FIELD_TYPES, ROLES, ROLE_LABEL, colorClass, fillsFields, hasOptions } from "./format";
import { RecipientMark } from "./parts";
import type { FieldType, Role, SigningOrder } from "./types";

function errorFor(problems: readonly Problem[], at: string): string | undefined {
  return problems.find((problem) => problem.at === at)?.message;
}

interface RecipientRowProps {
  person: DraftRecipient;
  index: number;
  count: number;
  sequential: boolean;
  problems: readonly Problem[];
  onChange: (person: DraftRecipient) => void;
  onMove: (step: -1 | 1) => void;
  onRemove: () => void;
}

function RecipientRow({ person, index, count, sequential, problems, onChange, onMove, onRemove }: RecipientRowProps) {
  const nameId = useId();
  const emailId = useId();
  const roleId = useId();
  const nameError = errorFor(problems, `recipient:${person.key}:name`);
  const emailError = errorFor(problems, `recipient:${person.key}:email`);
  const who = person.name.trim() || `recipient ${index + 1}`;
  return (
    <li className="sign-rrow">
      <fieldset className="sign-rrow__set">
        <legend className="sign-rrow__legend">
          <RecipientMark name={person.name || "?"} index={index} />
          {sequential ? <span className="sign-rrow__order">{index + 1}.</span> : null}
          <span className="sign-wrap">{person.name.trim() || `Recipient ${index + 1}`}</span>
        </legend>
        <div className="sign-rrow__grid">
          <div className="ui-field">
            <label className="ui-field__label" htmlFor={nameId}>
              Name
            </label>
            <Input id={nameId} value={person.name} aria-invalid={nameError ? true : undefined} onChange={(event) => onChange({ ...person, name: event.target.value })} />
            {nameError ? <span className="ui-field__error">{nameError}</span> : null}
          </div>
          <div className="ui-field">
            <label className="ui-field__label" htmlFor={emailId}>
              Email
            </label>
            <Input id={emailId} type="email" value={person.email} aria-invalid={emailError ? true : undefined} onChange={(event) => onChange({ ...person, email: event.target.value })} />
            {emailError ? <span className="ui-field__error">{emailError}</span> : null}
          </div>
          <div className="ui-field">
            <label className="ui-field__label" htmlFor={roleId}>
              Role
            </label>
            <Select id={roleId} value={person.role} onChange={(role) => onChange({ ...person, role: role as Role })} options={ROLES.map((role) => ({ value: role, label: ROLE_LABEL[role] }))} />
          </div>
        </div>
        <div className="sign-rrow__tools">
          {sequential ? (
            <>
              <IconButton icon="arrowUp" size="sm" label={`Move ${who} earlier`} disabled={index === 0} onClick={() => onMove(-1)} />
              <IconButton icon="arrowDown" size="sm" label={`Move ${who} later`} disabled={index === count - 1} onClick={() => onMove(1)} />
            </>
          ) : null}
          <IconButton icon="trash" size="sm" label={`Remove ${who}`} onClick={onRemove} />
        </div>
      </fieldset>
    </li>
  );
}

export interface RecipientsPanelProps {
  recipients: readonly DraftRecipient[];
  order: SigningOrder;
  problems: readonly Problem[];
  onRecipients: (next: DraftRecipient[]) => void;
  onOrder: (order: SigningOrder) => void;
  onAdd: () => void;
}

export function RecipientsPanel({ recipients, order, problems, onRecipients, onOrder, onAdd }: RecipientsPanelProps) {
  const orderName = useId();
  const sequential = order === "sequential";
  return (
    <section className="sign-panel__block" aria-labelledby="sign-panel-recipients">
      <h2 className="sign-panel__title" id="sign-panel-recipients">
        Recipients
      </h2>
      <fieldset className="sign-segment">
        <legend className="sign-sr">Signing order</legend>
        <label className={cx("sign-segment__option", !sequential && "sign-segment__option--on")}>
          <input type="radio" name={orderName} checked={!sequential} onChange={() => onOrder("parallel")} />
          Everyone at once
        </label>
        <label className={cx("sign-segment__option", sequential && "sign-segment__option--on")}>
          <input type="radio" name={orderName} checked={sequential} onChange={() => onOrder("sequential")} />
          In order
        </label>
      </fieldset>
      {recipients.length ? (
        <ol className="sign-rlist">
          {recipients.map((person, index) => (
            <RecipientRow
              key={person.key}
              person={person}
              index={index}
              count={recipients.length}
              sequential={sequential}
              problems={problems}
              onChange={(next) => onRecipients(recipients.map((entry) => (entry.key === next.key ? next : entry)))}
              onMove={(step) => onRecipients(reorder(recipients, index, step))}
              onRemove={() => onRecipients(recipients.filter((entry) => entry.key !== person.key))}
            />
          ))}
        </ol>
      ) : (
        <p className="sign-muted">Add the people who sign, approve, view or get a copy.</p>
      )}
      <Button size="sm" icon="plus" onClick={onAdd}>
        Add recipient
      </Button>
    </section>
  );
}

export interface PaletteProps {
  recipients: readonly DraftRecipient[];
  owner: string | null;
  armed: FieldType | null;
  onOwner: (key: string) => void;
  onArm: (type: FieldType | null) => void;
  /** A palette item pressed from the keyboard: the field goes straight onto the page, to be moved with the arrows. */
  onAdd: (type: FieldType) => void;
}

export function Palette({ recipients, owner, armed, onOwner, onArm, onAdd }: PaletteProps) {
  const ownerId = useId();
  const hintId = useId();
  const fillers = recipients.map((person, index) => ({ person, index })).filter(({ person }) => fillsFields(person.role));
  const current = fillers.find(({ person }) => person.key === owner);
  return (
    <section className="sign-panel__block" aria-labelledby="sign-panel-fields">
      <h2 className="sign-panel__title" id="sign-panel-fields">
        Add fields
      </h2>
      {fillers.length ? (
        <>
          <div className="ui-field">
            <label className="ui-field__label" htmlFor={ownerId}>
              Fields for
            </label>
            <div className="sign-owner">
              {current ? <RecipientMark name={current.person.name || "?"} index={current.index} /> : null}
              <Select
                id={ownerId}
                value={current?.person.key ?? ""}
                onChange={onOwner}
                options={fillers.map(({ person, index }) => ({ value: person.key, label: person.name.trim() || `Recipient ${index + 1}` }))}
              />
            </div>
          </div>
          <p className="sign-muted sign-small" id={hintId}>
            {armed ? (
              <>
                Choose the spot on the page for the {FIELD_LABEL[armed].toLowerCase()}. Pick it again to stop.
                <span className="sign-keyhint"> Escape also stops.</span>
              </>
            ) : (
              <>
                Pick a field, then choose the spot on the page, or drag it onto a page.
                <span className="sign-keyhint"> From the keyboard, Enter adds it to the page and the arrow keys move it.</span>
              </>
            )}
          </p>
          <div className={cx("sign-palette", current && colorClass(current.index))} role="group" aria-label="Field types" aria-describedby={hintId}>
            {FIELD_TYPES.map((type) => (
              <button
                key={type}
                type="button"
                className="sign-palette__item"
                aria-pressed={armed === type}
                draggable
                onDragStart={(event) => {
                  event.dataTransfer.setData(PALETTE_DRAG, type);
                  event.dataTransfer.effectAllowed = "copy";
                }}
                onClick={(event) => (event.detail === 0 ? onAdd(type) : onArm(armed === type ? null : type))}
              >
                {FIELD_LABEL[type]}
              </button>
            ))}
          </div>
        </>
      ) : (
        <p className="sign-muted">Add a signer or approver first: fields belong to the person who fills them in.</p>
      )}
    </section>
  );
}

export interface PropertiesProps {
  field: DraftField;
  recipients: readonly DraftRecipient[];
  pageCount: number;
  /** Docked over the pages (one column): the settings start folded under the title, and Done puts them away. */
  onDone?: () => void;
  onChange: (field: DraftField) => void;
  onDelete: () => void;
}

export function Properties({ field, recipients, pageCount, onChange, onDelete, onDone }: PropertiesProps) {
  const ownerId = useId();
  const pageId = useId();
  const labelId = useId();
  const placeholderId = useId();
  const optionsId = useId();
  const optionsHint = useId();
  const fillers = recipients.filter((person) => fillsFields(person.role));
  const owners = fillers.some((person) => person.key === field.recipient) ? fillers : [...fillers, { key: field.recipient, name: "Nobody (removed)" } as DraftRecipient];
  const docked = Boolean(onDone);
  const [unfolded, setUnfolded] = useState(false);
  const settingsId = useId();
  const open = !docked || unfolded;
  return (
    <section className="sign-panel__block" aria-labelledby="sign-panel-props">
      <div className="sign-panel__head">
        <h2 className="sign-panel__title" id="sign-panel-props">
          {docked ? (
            <button type="button" className="sign-fold" aria-expanded={open} aria-controls={settingsId} onClick={() => setUnfolded(!unfolded)}>
              {FIELD_LABEL[field.type]} field
              <Icon name={open ? "chevronDown" : "chevronRight"} size={14} />
            </button>
          ) : (
            <>{FIELD_LABEL[field.type]} field</>
          )}
        </h2>
        <div className="sign-panel__head-actions">
          {docked ? (
            <IconButton icon="trash" size="sm" label="Delete field" onClick={onDelete} />
          ) : (
            <Button size="sm" variant="ghost" icon="trash" onClick={onDelete}>
              Delete field
            </Button>
          )}
          {onDone ? (
            <Button size="sm" onClick={onDone}>
              Done
            </Button>
          ) : null}
        </div>
      </div>
      <div className="sign-props" id={settingsId} hidden={!open}>
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={ownerId}>
            Filled in by
          </label>
          <Select id={ownerId} value={field.recipient} onChange={(key) => onChange({ ...field, recipient: key })} options={owners.map((person) => ({ value: person.key, label: person.name.trim() || "Unnamed recipient" }))} />
        </div>
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={pageId}>
            Page
          </label>
          <Select
            id={pageId}
            value={String(field.page)}
            onChange={(page) => onChange({ ...field, page: Number(page) })}
            options={Array.from({ length: Math.max(pageCount, field.page) }, (_, index) => ({ value: String(index + 1), label: `Page ${index + 1}` }))}
          />
        </div>
        <Checkbox label="Required" checked={field.required} onChange={(required) => onChange({ ...field, required })} />
        <div className="ui-field">
          <label className="ui-field__label" htmlFor={labelId}>
            Label
          </label>
          <Input id={labelId} value={field.label} onChange={(event) => onChange({ ...field, label: event.target.value })} placeholder={FIELD_LABEL[field.type]} />
        </div>
        {field.type !== "signature" && field.type !== "initials" && field.type !== "checkbox" && field.type !== "radio" ? (
          <div className="ui-field">
            <label className="ui-field__label" htmlFor={placeholderId}>
              Placeholder
            </label>
            <Input id={placeholderId} value={field.placeholder} onChange={(event) => onChange({ ...field, placeholder: event.target.value })} />
          </div>
        ) : null}
        {hasOptions(field.type) ? (
          <div className="ui-field">
            <label className="ui-field__label" htmlFor={optionsId}>
              {field.type === "checkbox" ? "Boxes" : "Choices"}
            </label>
            <Textarea
              id={optionsId}
              rows={4}
              aria-describedby={optionsHint}
              value={field.options.join("\n")}
              onChange={(event) => onChange({ ...field, options: event.target.value.split("\n") })}
            />
            <span className="ui-field__hint" id={optionsHint}>
              One per line{field.type === "checkbox" ? ": each line is a box with that label." : "."}
            </span>
          </div>
        ) : null}
        <p className="sign-muted sign-small">
          At {Math.round(field.x)}%, {Math.round(field.y)}% · {Math.round(field.width)} × {Math.round(field.height)}%.
          <span className="sign-keyhint"> Arrow keys move it, Shift with an arrow resizes it, Alt makes the steps finer.</span>
        </p>
      </div>
    </section>
  );
}
