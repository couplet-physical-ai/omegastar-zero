// The open suggestion menu (lazy: the list, the popover and floating-ui stay out of the editor's first load).
import { useEffect, useSyncExternalStore } from "react";
import { MenuList } from "../../ui/MenuList";
import { Popover } from "../../ui/Popover";
import { LIST_ID, suggestStore, type SuggestItem, type SuggestState } from "./index";

const ARIA = ["aria-controls", "aria-activedescendant", "aria-autocomplete"];

/** Autocomplete ARIA on the editor root (role textbox: no aria-expanded) while a menu is open, so screen readers
 * follow the active option. */
function useComboboxAria(s: SuggestState | null, open: boolean): void {
  const dom = s?.dom ?? null;
  const active = s && s.items[s.active] ? `${LIST_ID}-${s.active}` : null;
  useEffect(() => {
    if (!dom || !open) return;
    dom.setAttribute("aria-controls", LIST_ID);
    dom.setAttribute("aria-autocomplete", "list");
    return () => ARIA.forEach((a) => dom.removeAttribute(a));
  }, [dom, open]);
  useEffect(() => {
    if (!dom || !open) return;
    if (active) dom.setAttribute("aria-activedescendant", active);
    else dom.removeAttribute("aria-activedescendant");
  }, [dom, open, active]);
}

/** Renders the open suggestion menu, if any. */
export default function SuggestMenu() {
  const s = useSyncExternalStore(suggestStore.subscribe, suggestStore.get);
  const open = !!s && (s.items.length > 0 || !!s.empty || s.loading);
  useComboboxAria(s, open);
  return (
    <Popover open={open} anchor={s?.rect ?? null} placement="bottom-start" className={`os-suggest${s?.className ? ` ${s.className}` : ""}`} fitHeight>
      {s ? (
        <>
          <MenuList
            id={LIST_ID}
            items={s.items}
            active={s.active}
            label={s.label}
            onActive={(i) => suggestStore.setActive(i)}
            onPick={(it) => s.pick(it as SuggestItem)}
            empty={s.loading ? "Searching…" : s.empty}
          />
          {s.footer ? <div className="os-suggest-foot">{s.footer}</div> : null}
        </>
      ) : null}
    </Popover>
  );
}
