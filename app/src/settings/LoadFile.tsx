import { type ChangeEvent, useRef } from "react";

import { Button } from "../ui";

/**
 * A button that reads a text file (a PEM chain, a .p8 key) into a field, since pasting one on a phone is awkward.
 * The file input stays hidden. It only fills the field beside it and is no field of the form itself.
 */
export function LoadFile({ label, field, accept, onText, className, size = "sm" }: {
  label: string;
  /** The field it fills, as words inside a sentence ("private key"), for the button's accessible name. */
  field: string;
  accept: string;
  onText: (text: string) => void;
  className?: string;
  size?: "sm" | "md";
}) {
  const input = useRef<HTMLInputElement>(null);
  const read = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) void file.text().then(onText);
    event.target.value = "";
  };
  return (
    <>
      <input ref={input} type="file" hidden accept={accept} tabIndex={-1} onChange={read} />
      <Button size={size} variant={size === "sm" ? "ghost" : "default"} className={className} aria-label={`${label} for the ${field}`} onClick={() => input.current?.click()}>
        {label}
      </Button>
    </>
  );
}
