import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";

import { Icon, Kbd } from "../ui";
import { type Command, rank } from "./commands";

export interface PaletteProps {
  open: boolean;
  initialQuery: string;
  commands: readonly Command[];
  onClose: () => void;
}

export function Palette({ open, initialQuery, commands, onClose }: PaletteProps) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="palette"
      aria-label="Command palette"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      {open ? <PaletteBody initialQuery={initialQuery} commands={commands} onClose={onClose} /> : null}
    </dialog>
  );
}

function groupInOrder(commands: Command[]): Command[] {
  const groups = [...new Set(commands.map((command) => command.group))];
  return groups.flatMap((group) => commands.filter((command) => command.group === group));
}

function PaletteBody({ initialQuery, commands, onClose }: Omit<PaletteProps, "open">) {
  const [query, setQuery] = useState(initialQuery);
  const [active, setActive] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();
  const results = useMemo(() => groupInOrder(rank(query, commands)), [query, commands]);
  const current = Math.min(active, Math.max(results.length - 1, 0));
  useEffect(() => {
    list.current?.querySelector(`[data-index="${current}"]`)?.scrollIntoView({ block: "nearest" });
  }, [current]);
  const run = (command: Command | undefined) => {
    if (!command) return;
    onClose();
    command.run();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((current + step + results.length) % Math.max(results.length, 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      run(results[current]);
    }
  };
  return (
    <div className="palette__body">
      <div className="palette__input">
        <Icon name="search" />
        <input
          autoFocus
          value={query}
          placeholder="Go to a module or run an action"
          role="combobox"
          aria-expanded="true"
          aria-controls={id}
          aria-activedescendant={results.length ? `${id}-${current}` : undefined}
          aria-label="Command"
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
        />
        <Kbd>Esc</Kbd>
      </div>
      <ul className="palette__list" role="listbox" id={id} ref={list} aria-label="Commands">
        {results.length === 0 ? <li className="palette__empty">No matches</li> : null}
        {results.map((command, index) => {
          const header = command.group !== results[index - 1]?.group ? command.group : null;
          return (
            <li key={command.id} role="presentation">
              {header ? <div className="palette__group">{header}</div> : null}
              <div
                id={`${id}-${index}`}
                data-index={index}
                role="option"
                aria-selected={index === current}
                className="palette__item"
                onMouseMove={() => setActive(index)}
                onClick={() => run(command)}
              >
                <Icon name={command.icon} />
                <span>{command.title}</span>
                <span className="palette__hint" aria-hidden="true">
                  <Kbd>↵</Kbd>
                </span>
              </div>
            </li>
          );
        })}
      </ul>
      <div className="palette__foot" aria-hidden="true">
        <span>
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd>
          to move
        </span>
        <span>
          <Kbd>↵</Kbd>
          to open
        </span>
        <span>
          <Kbd>Esc</Kbd>
          to close
        </span>
      </div>
    </div>
  );
}
