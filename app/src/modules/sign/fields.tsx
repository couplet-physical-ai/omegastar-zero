// The editor's page layer: placed fields as focusable buttons you drag, resize and nudge with the keyboard.
import { type DragEvent, type KeyboardEvent, type PointerEvent, useRef } from "react";

import { cx, initials } from "../../ui";
import { type DraftField, type DraftRecipient, clamp, fit, moveBy, resizeBy } from "./draft";
import { FIELD_LABEL, FIELD_TYPES, colorClass } from "./format";
import type { FieldType } from "./types";

/** MIME type of a palette item dragged onto a page. */
export const PALETTE_DRAG = "application/x-sign-field";

export const fieldName = (field: DraftField, owner: DraftRecipient | undefined): string =>
  `${FIELD_LABEL[field.type]} for ${owner?.name.trim() || "nobody"}, page ${field.page}`;

interface Gesture {
  mode: "move" | "resize";
  key: string;
  startX: number;
  startY: number;
  origin: DraftField;
  rect: DOMRect;
  moved: boolean;
}

export interface PageLayerProps {
  page: number;
  fields: readonly DraftField[];
  recipients: readonly DraftRecipient[];
  selected: string | null;
  /** The palette item waiting for a click on the page. */
  armed: FieldType | null;
  instructionsId: string;
  onSelect: (key: string | null) => void;
  onChange: (field: DraftField, how: "move" | "resize" | "key") => void;
  onDelete: (key: string) => void;
  onPlace: (type: FieldType, page: number, cx: number, cy: number) => void;
}

const isFieldType = (value: string): value is FieldType => (FIELD_TYPES as readonly string[]).includes(value);

export function PageLayer({ page, fields, recipients, selected, armed, instructionsId, onSelect, onChange, onDelete, onPlace }: PageLayerProps) {
  const layer = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);

  const point = (clientX: number, clientY: number) => {
    const rect = layer.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    return { x: clamp(((clientX - rect.left) / rect.width) * 100, 0, 100), y: clamp(((clientY - rect.top) / rect.height) * 100, 0, 100) };
  };

  const start = (event: PointerEvent<HTMLElement>, field: DraftField, mode: Gesture["mode"]) => {
    if (event.button !== 0) return;
    const rect = layer.current?.getBoundingClientRect();
    if (!rect) return;
    event.stopPropagation();
    onSelect(field.key);
    gesture.current = { mode, key: field.key, startX: event.clientX, startY: event.clientY, origin: field, rect, moved: false };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const move = (event: PointerEvent<HTMLElement>) => {
    const now = gesture.current;
    if (!now || now.rect.width <= 0) return;
    const dx = ((event.clientX - now.startX) / now.rect.width) * 100;
    const dy = ((event.clientY - now.startY) / now.rect.height) * 100;
    if (!now.moved && Math.abs(dx) + Math.abs(dy) < 0.3) return;
    now.moved = true;
    const next = now.mode === "move" ? moveBy(now.origin, dx, dy) : fit({ ...now.origin, width: now.origin.width + dx, height: now.origin.height + dy });
    onChange(next, now.mode);
  };

  const end = () => {
    gesture.current = null;
  };

  const key = (event: KeyboardEvent<HTMLButtonElement>, field: DraftField) => {
    const step = event.altKey ? 0.25 : 1;
    const arrows: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const arrow = arrows[event.key];
    if (arrow) {
      event.preventDefault();
      onChange(event.shiftKey ? resizeBy(field, arrow[0], arrow[1]) : moveBy(field, arrow[0], arrow[1]), "key");
    } else if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      onDelete(field.key);
    } else if (event.key === "Escape") {
      event.preventDefault();
      onSelect(null);
    }
  };

  const drop = (event: DragEvent<HTMLDivElement>) => {
    const type = event.dataTransfer.getData(PALETTE_DRAG);
    const at = point(event.clientX, event.clientY);
    if (!type || !isFieldType(type) || !at) return;
    event.preventDefault();
    onPlace(type, page, at.x, at.y);
  };

  return (
    <div
      ref={layer}
      className={cx("sign-layer", armed && "sign-layer--armed")}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const at = point(event.clientX, event.clientY);
        if (armed && at) onPlace(armed, page, at.x, at.y);
        else onSelect(null);
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes(PALETTE_DRAG)) event.preventDefault();
      }}
      onDrop={drop}
    >
      {fields.map((field) => {
        const index = recipients.findIndex((person) => person.key === field.recipient);
        const owner = recipients[index];
        const active = field.key === selected;
        return (
          <button
            key={field.key}
            type="button"
            data-field={field.key}
            className={cx("sign-field", colorClass(Math.max(0, index)), active && "sign-field--selected", index < 0 && "sign-field--orphan")}
            style={{ left: `${field.x}%`, top: `${field.y}%`, width: `${field.width}%`, height: `${field.height}%` }}
            aria-describedby={instructionsId}
            aria-pressed={active}
            onFocus={() => onSelect(field.key)}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => key(event, field)}
            onPointerDown={(event) => start(event, field, "move")}
            onPointerMove={move}
            onPointerUp={end}
            onPointerCancel={end}
          >
            <span className="ui-visually-hidden">{fieldName(field, owner)}</span>
            <span className="sign-field__who" aria-hidden="true">
              {initials(owner?.name || "?")}
            </span>
            <span className="sign-field__type" aria-hidden="true">
              {field.label.trim() || FIELD_LABEL[field.type]}
              {field.required ? " *" : ""}
            </span>
            {active ? (
              <span
                className="sign-field__handle"
                aria-hidden="true"
                onPointerDown={(event) => start(event, field, "resize")}
                onPointerMove={move}
                onPointerUp={end}
                onPointerCancel={end}
              />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
