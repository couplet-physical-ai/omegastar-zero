import { useRef } from "react";

import { Button } from "../../ui";

/**
 * A kit Button that opens the file picker. The native file input stays in the page, visually hidden, so phones still
 * offer the camera and the files app, but nobody sees the browser's raw "Choose Files" control.
 */
export function FilePick({
  label,
  accept,
  multiple = false,
  disabled = false,
  busy = false,
  onFiles,
}: {
  label: string;
  accept: string;
  multiple?: boolean;
  disabled?: boolean;
  /** While the picked files upload: the button shows it is working and takes no new pick. */
  busy?: boolean;
  onFiles: (files: File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        className="ui-visually-hidden"
        type="file"
        tabIndex={-1}
        aria-hidden="true"
        accept={accept}
        multiple={multiple}
        disabled={disabled}
        onChange={(e) => {
          onFiles([...(e.target.files ?? [])]);
          e.target.value = "";
        }}
      />
      <Button disabled={disabled} busy={busy} onClick={() => input.current?.click()}>
        {label}
      </Button>
    </>
  );
}
