// A titled group in the Docs column (Starred, Recent, Pages): its header folds it away, and the column remembers
// which ones you folded (across restarts).

import { useId, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";

const KEY = "omega-star.docs.sidebar.folded.v1";

function readFolded(): Record<string, boolean> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as unknown;
    return raw && typeof raw === "object" ? (raw as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function writeFolded(id: string, folded: boolean) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...readFolded(), [id]: folded }));
  } catch {
    /* memory only */
  }
}

export function useFolded(id: string): [boolean, () => void] {
  const [folded, set] = useState(() => !!readFolded()[id]);
  const toggle = () =>
    set((f) => {
      writeFolded(id, !f);
      return !f;
    });
  return [folded, toggle];
}

export function Section({ id, title, action, children }: { id: string; title: string; action?: ReactNode; children: ReactNode }) {
  const [folded, toggle] = useFolded(id);
  const body = useId();
  return (
    <div role="group" className={`docs-sec${folded ? " folded" : ""}`} aria-label={title}>
      <div className="docs-sec-head">
        <button type="button" className="side-label docs-sec-toggle" aria-expanded={!folded} aria-controls={folded ? undefined : body} onClick={toggle}>
          <span>{title}</span>
          <ChevronRight size={12} className="docs-sec-chev" aria-hidden />
        </button>
        {action}
      </div>
      {!folded && (
        <div id={body} className="docs-sec-body">
          {children}
        </div>
      )}
    </div>
  );
}

/** One quiet line where a section has nothing yet. */
export const SectionNote = ({ children }: { children: ReactNode }) => <p className="docs-sec-note">{children}</p>;
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
