// A page's icon: a small grid of common emoji under the icon (arrow keys move, Enter picks, Escape closes) and
// Remove when the page has one. Opened from the header with edit access.

import { useEffect, useRef, type KeyboardEvent } from "react";

export const EMOJI: readonly [string, string][] = [
  ["📄", "Page"], ["📝", "Memo"], ["📌", "Pin"], ["📎", "Paperclip"], ["📚", "Books"], ["📖", "Open book"], ["🗂️", "Dividers"], ["📁", "Folder"],
  ["📊", "Bar chart"], ["📈", "Chart going up"], ["🧭", "Compass"], ["🗺️", "Map"], ["🎯", "Target"], ["🚀", "Rocket"], ["💡", "Light bulb"], ["🔧", "Wrench"],
  ["🛠️", "Tools"], ["⚙️", "Gear"], ["🔬", "Microscope"], ["🧪", "Test tube"], ["🧰", "Toolbox"], ["🔩", "Nut and bolt"], ["⚡", "Lightning"], ["🔋", "Battery"],
  ["☀️", "Sun"], ["🔥", "Fire"], ["🌡️", "Thermometer"], ["💧", "Droplet"], ["🏭", "Factory"], ["🏗️", "Construction"], ["🚚", "Truck"], ["📦", "Package"],
  ["🤖", "Robot"], ["💻", "Laptop"], ["🖥️", "Desktop computer"], ["🔒", "Lock"], ["🔑", "Key"], ["🛡️", "Shield"], ["✅", "Check mark"], ["⚠️", "Warning"],
  ["❓", "Question"], ["📣", "Megaphone"], ["📅", "Calendar"], ["⏱️", "Stopwatch"], ["👥", "People"], ["🤝", "Handshake"], ["🎉", "Party"], ["⭐", "Star"],
];
const COLS = 8;

export interface IconPickerProps {
  value: string | null;
  onPick(icon: string): void;
  onRemove(): void;
  onClose(): void;
}

export function IconPicker({ value, onPick, onRemove, onClose }: IconPickerProps) {
  const start = Math.max(0, EMOJI.findIndex(([e]) => e === value));
  const box = useRef<HTMLDivElement | null>(null);
  const close = useRef(onClose);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  close.current = onClose;
  useEffect(() => {
    box.current?.querySelectorAll<HTMLButtonElement>(".dx-emoji-btn")[start]?.focus();
    // The button that opened it toggles it itself, so a press there isn't "outside".
    const down = (e: PointerEvent) => !box.current?.parentElement?.contains(e.target as Node) && close.current();
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const key = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return onClose();
    }
    const btns = [...(box.current?.querySelectorAll<HTMLButtonElement>(".dx-emoji-btn") ?? [])];
    const i = btns.indexOf(document.activeElement as HTMLButtonElement);
    const to: Record<string, number> = { ArrowRight: i + 1, ArrowLeft: i - 1, ArrowDown: i + COLS, ArrowUp: i - COLS, Home: 0, End: btns.length - 1 };
    if (i < 0 || !(e.key in to)) return;
    e.preventDefault();
    btns[Math.max(0, Math.min(btns.length - 1, to[e.key] ?? 0))]?.focus();
  };
  return (
    <div ref={box} className="dx-icon-pick" data-os-popover="" role="dialog" aria-label="Choose an icon" onKeyDown={key}>
      <div className="dx-emoji-grid" role="group" aria-label="Icons">
        {EMOJI.map(([e, name], i) => (
          <button key={e} type="button" className="dx-emoji-btn" aria-label={name} aria-pressed={e === value} title={name} tabIndex={i === start ? 0 : -1} onClick={() => onPick(e)}>
            {e}
          </button>
        ))}
      </div>
      {value && (
        <button type="button" className="btn ghost dx-icon-remove" onClick={onRemove}>Remove icon</button>
      )}
    </div>
  );
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
